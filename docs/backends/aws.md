# AWS Backend

Each Run is one EC2 instance booted from the project's Golden AMI, configured via `user_data`, and self-terminated on exit. Full Compose Contract supported (host Docker daemon, real bridge networking, privileged-capable).

See the [quickstart](https://theodo-group.github.io/afk/getting-started/quickstart/#on-aws) for the setup commands. This document covers what the backend provisions and how its attach / lifecycle / cost specifics work.

## End-to-end flow

1. `afk init --provider aws --region <region>` creates the Terraform state S3 bucket (`afk-tf-state-<account>-<region>`), copies the Terraform module into `terraform/afk/`, renders `backend.tf`, scaffolds `.afk.env` and `afk.config.json`, and gitignores `.afk.env`.
2. `afk provision` (or `terraform apply` from `terraform/afk/`) creates the VPC, security groups, IAM roles, the sweeper Lambda, and the developer IAM role.
3. `afk golden build` launches a short-lived builder EC2 instance, installs Docker, pre-pulls `aws.cachedImages`, snapshots an AMI tagged `afk:golden=true`, and terminates the builder.
4. `afk run` builds + pushes the agent image to ECR (`afk/<source-repo>`, lazy 7-day-lifecycle repo), reads/lints `afk.compose.yml`, then calls `ec2:RunInstances` against the Golden AMI with a templated `user_data` script — Spot by default (`--on-demand` opts into pricier on-demand capacity that AWS won't preempt mid-Run; both terminate on exit unless `--retain` is set — see Run lifecycle), tagged `afk:owner`/`afk:run-id`/`afk:branch`/`afk:sha`/`afk:managed`.
5. The VM boots: `user_data` authenticates to ECR, pulls the agent image, resolves `secret:<name>` vars from SSM, writes `/etc/afk/compose.yml`, and runs `timeout <N>h docker compose up --exit-code-from <main> --abort-on-container-exit` (or `docker run`). The CLI-injected entrypoint clones the repo at the ref into `/workspace` and execs the command.
6. On exit, compose tears down sidecars and `user_data` runs `shutdown -h now`; the instance was launched with `InstanceInitiatedShutdownBehavior=terminate`, so AWS terminates it.

## What Terraform provisions

Run once per AWS account/team.

### Networking

- A dedicated VPC across 2 AZs, public subnets only (no NAT), an Internet Gateway.
- A Security Group for Runs: **all inbound denied**, all outbound allowed. Run VMs get a public IP; inbound is unreachable, outbound goes direct.

### Compute

- No long-running compute. The CLI launches one EC2 instance per Run on demand against the Golden AMI.
- A **sweeper Lambda** (TypeScript, bundled at `terraform apply` time) on a 15-minute EventBridge schedule terminates AFK-managed instances older than their declared timeout — a backstop against crashed agents — and reaps retained (`afk:retain` + stopped) instances older than the retention period.

### Identity

- An `afk-vm-instance-role` attached to every Run VM. Grants: ECR pull on `afk/*`; `ssm:GetParameter(s)` on `/afk/*`; `logs:CreateLogStream` + `logs:PutLogEvents` on `/afk/*`; `s3:PutObject` on the Session Artifacts bucket; `dynamodb:UpdateItem` on the `afk-runs` table, so the VM can record its own exit code before shutting down (see Run lifecycle). Nothing else — no `ec2:*`, no `iam:*`. The VM shuts itself down at the OS level; AWS terminates it.
- An `afk-sweeper-role` for the sweeper Lambda: `ec2:DescribeInstances`, `ec2:TerminateInstances` scoped to `tag:afk:managed=true` (covers both the timeout backstop and the retention reaper).
- An `afk-developer` role + policy granting:
  - `ec2:RunInstances` heavily conditioned: AMI must be `afk:golden=true` and owned by this account; subnet/VPC/SG must be the AFK ones; instance type must be in the whitelist; `aws:RequestTag/afk:owner` must equal `${aws:userid}`; `afk:run-id` must be present.
  - `iam:PassRole` scoped to **only** `afk-vm-instance-role`, with `iam:PassedToService=ec2.amazonaws.com`. The critical lockdown — without it a developer could attach an arbitrary role to a Run VM and escalate.
  - `ec2:CreateTags` at launch; `ec2:DescribeInstances` (read-only); `ec2:TerminateInstances` and `ssm:StartSession`/`TerminateSession` conditioned on `ec2:ResourceTag/afk:owner = ${aws:userid}`.
  - `ecr:*` on `afk/*`; `ssm:{Put,Get,Delete}Parameter` on `/afk/*`; `logs:{CreateLogGroup,PutRetentionPolicy,GetLogEvents}` on `/afk/*`.
- An admin attaches `afk-developer` to whichever IAM users/roles get access.
- **Name your role session.** Both conditions above compare a tag to `${aws:userid}` with `StringEquals`, and for an assumed role that expands to `<principal-id>:<session-name>` — so they only hold when the session name is stable across credential refreshes. Set it once per profile: `aws configure set role_session_name firstname.lastname --profile <profile>`. Leave it unset and the aws CLI mints `botocore-session-<epoch>` afresh each refresh, which no tag can keep equalling: `RunInstances` is denied at launch, and `TerminateInstances` / `StartSession` an hour later. It is also what makes an Owner a person — on a role several developers assume, the session name is the only half that differs between them, so without it `afk ls` shows each of them the whole team's Runs. `afk run` warns when it sees one.

### Storage / state

- Terraform state lives in the S3 bucket created by `afk init` (not by Terraform — chicken-and-egg). S3 native state locking (`use_lockfile = true`).
- A DynamoDB `afk-runs` table holds Run history (used by `afk history`). The CLI writes the row at launch, the Run VM completes it with the exit code as it shuts down, and the sweeper reconciles the rows of VMs that never got that far.
- A **Session Artifacts** S3 bucket (`afk-artifacts-<account>-<region>`, Terraform-managed, `force_destroy`, AES256, public access blocked). If `sessionArtifacts` is declared in `afk.config.json`, the Run VM `docker cp`s the declared base dirs out of the main service at graceful exit, drops files over the ~25 MB cap, and uploads the rest to `s3://<bucket>/<repo>/<runId>/session-artifacts/` before self-terminating (the VM role has `s3:PutObject` only). `afk session-artifact <run-id>` syncs that prefix down, applies the precise globs + cap, and writes the survivors to `--out`. Best-effort: a killed or hard-timed-out Run never reaches the upload. A lifecycle rule expires objects after 30 days, matching the log-retention window.

### Not created by Terraform

- **The Golden AMI** — built by `afk golden build`.
- **ECR repositories** — created lazily by the CLI on first `afk build`, with a 7-day untagged-image lifecycle.
- **CloudWatch log groups** (`/afk/<source-repo>`) — created lazily with 30-day retention.

## Root volume

The Golden AMI is snapshotted from Amazon Linux, so it inherits that AMI's **8 GiB**
root. A Run's workload lands on that same volume — the agent image, the cloned
workspace, its installed dependencies, and any sidecar's data (a database's
datadir included) — which fills 8 GiB quickly; the failure mode is a mid-Run
`ENOSPC` that surfaces as a crashing sidecar rather than as a disk error.

Set `aws.rootVolumeSizeGb` in `afk.config.json` to launch Runs (and the
golden-image builder) with a larger gp3 root. Amazon Linux grows the filesystem
to the volume on boot, so an existing Golden AMI needs no rebuild — the override
applies at launch. Absent ⇒ the AMI's own size (historical behavior). The value
can only grow the AMI's size; AWS rejects a shrink.

```json
{ "aws": { "rootVolumeSizeGb": 100 } }
```

The volume is deleted with the instance, so it only bills for the Run's
lifetime — except on a `--retain`ed Run, whose stopped instance keeps its EBS
root until the retention period reclaims it.

## Boot payload (user-data)

The whole Run recipe travels in the instance's `user_data`: docker daemon
config, ECR login, the agent-image pull, the SSM secret fetches, **the
developer's compose file**, the command, and the shutdown path. EC2 caps that at
16 KB (counted base64-encoded), which a compose file with a few sidecars can
reach on its own.

afk therefore **gzips** the script before base64-encoding it — cloud-init
decompresses gzipped user-data itself, so nothing on the VM changes, and the
typical ratio on these scripts is 4-5x. If even the compressed payload would
exceed the ceiling, the CLI refuses before AWS does, with a message that names
the compose file and the command as the things to shorten (AWS's own error names
nothing).

## Secrets

Stored in **SSM Parameter Store SecureString** under `/afk/secrets/<name>`. The `user_data` script resolves references at boot via the VM's instance profile and exports them into the compose stack. Values never appear in `DescribeInstances`, CloudTrail (beyond the parameter name), or instance tags.

## Attach

`afk attach <run-id>` wraps `aws ssm start-session` against the EC2 instance, then `docker exec`s into the main service's container.

- AWS Systems Manager Session Manager — no inbound networking, no SSH keys. The Amazon Linux 2023 Golden Image ships the SSM agent.
- Gated by IAM (`ssm:StartSession`) with a tag condition restricting it to Runs the developer owns.
- `--service <name>` exec's into a sidecar; `--host` drops to the VM's host shell (exposes the Docker socket — use deliberately).
- Sessions are loggable to CloudWatch / S3 (Terraform variable, off by default).
- **Post-mortem (retained Runs).** Attaching a finished Run launched with `--retain` resumes it: the CLI starts the stopped instance, waits for the SSM agent to re-register, then — because the container has exited — **commits its final filesystem and drops you into a shell from that image** (the agent's `/workspace`, its scratch files). `--host` gives the host shell instead. On detach the instance is stopped again (back to retained); the sweeper reclaims it at the retention period. See `--retain` under Run lifecycle.

## Run lifecycle

- A Run's lifetime equals its main service container's lifetime. On exit the `user_data` script captures the code, **records it on the Run's own history row** (`status`, `stopped_at`, `exit_code`), and runs `shutdown -h now`; the instance (launched with `InstanceInitiatedShutdownBehavior=terminate`) is terminated by AWS. No `ec2:TerminateInstances` permission is granted to the VM.
- The VM is the only witness of its own exit status — the CLI returned at launch and does not stay resident — so that write is where the exit code becomes durable. It is best-effort and carries a `status = running` condition, making it first-writer-wins against the sweeper: whichever runs first keeps the row. A Run whose VM never reached the write (`afk kill`, a Spot reclaim, a crash) therefore has no `exit_code`, and the sweeper reconciles it instead.
- A wall-clock timeout (default 4h) wraps compose with `timeout(1)`.
- The sweeper Lambda terminates instances whose agent crashed before reaching `shutdown` (older than the declared timeout, with a grace window).
- **`--retain` (post-mortem inspection).** A Run launched with `--retain` is tagged `afk:retain=true` and launched with `InstanceInitiatedShutdownBehavior=stop`, so on exit it **stops instead of terminating** — preserving the EBS root (and the exited containers) for later `afk attach` (see Attach). `--retain` implies On-Demand: Spot capacity cannot be stopped without losing its disk, so `--retain --spot` is a hard error. A retained instance is reclaimed by `afk kill` or by the sweeper once it is older than the retention period (`retention_days`, default 7); the sweeper's reaper query terminates `afk:retain` + stopped instances past that window. Opt-in because a stopped instance still bills for its EBS disk.
- The CLI does not stay resident after `afk run`; a dead laptop doesn't affect the Run.

## Run state and querying

- `afk ls` → `ec2:DescribeInstances` filtered by tags + instance-state. EC2 retains terminated instances for ~1 hour, so recent Runs stay visible.
- The owner filter matches the `afk:owner` tag **exactly** — no wildcard — so two developers on one shared role see different Runs, provided each has named their session (see Identity). A caller who has not sees only Runs tagged with the bare role.
- Runs launched before named sessions are tagged with the role rather than a person, so they no longer match a named caller's `afk ls`. They are still reachable with `afk ls --all` and `afk kill <run-id>`, and the sweeper still reaps them; the gap closes as they expire.
- `afk ls --all` drops the owner filter (requires broader IAM).
- `afk history` reads the DynamoDB `afk-runs` table for older Runs.

## Pre-run hook

A project's `hooks.preRun` ([configuration](https://theodo-group.github.io/afk/reference/configuration/#pre-run-hook)) runs on the launching machine just before `ec2:RunInstances`. On AWS it gets, besides the generic variables:

| Variable | Value |
|---|---|
| `AFK_AWS_REGION` | The Run's region (`aws.region`). |
| `AFK_AWS_ACCOUNT_ID` | The account, from `sts:GetCallerIdentity`. |
| `AFK_AWS_SUBNET_ID` | The subnet the Run VM will launch into. afk picks it — at random among the Run subnets, as it always does — *before* the hook runs, then launches into that subnet only. |
| `AFK_AWS_SECURITY_GROUP_ID` | The Run VM's security group. |

A project that places its own resources beside the Run (same subnet, so same AZ and no cross-subnet firewall rules) reads `AFK_AWS_SUBNET_ID`; nothing ever moves a Run off the subnet its hook was given.

### What a project can rely on, to clean up

afk never deletes what a hook creates. A project reclaims it by watching the Run's instance, which afk keeps to a fixed contract:

- **One instance per Run**, tagged `afk:run-id`, `afk:repo`, `afk:managed=true`, `afk:started-at` (ISO 8601) and `afk:timeout-hours`. These keys are literal — `aws.resourcePrefix` renames resources, never tag keys.
- **Its end is an EC2 state change.** However a Run ends — its command exits, it fails, `afk kill`, its timeout, a Spot reclaim — the instance leaves `running`: `shutting-down` then `terminated`, or `stopping` then `stopped` for a `--retain` Run. EC2 publishes an "EC2 Instance State-change Notification" to EventBridge for each.
- **A bounded lifetime.** The sweeper terminates a Run's instance at most `afk:timeout-hours` + 30 minutes after `afk:started-at`, plus up to 15 minutes until its next tick.
- **A launch that failed has no instance at all** — including one that failed after its hook succeeded (afk prints a warning naming the Run id).

Never put `afk:*` tags on a hook's own resources: `afk:managed=true` puts a resource in the sweeper's reach.

### Recipe: cleaning up after a Run

1. **Tag** what the hook creates with the Run id and an expiry, under the project's own prefix — e.g. `myproject:run-id=$AFK_RUN_ID` and `myproject:expires-at=<now + AFK_TIMEOUT_HOURS + 1h>`, which is past the sweeper's own deadline for the Run.
2. **React to the Run's end.** An EventBridge rule on the Run instances' state changes, targeting a small Lambda:

   ```json
   {
     "source": ["aws.ec2"],
     "detail-type": ["EC2 Instance State-change Notification"],
     "detail": { "state": ["shutting-down", "stopping", "stopped", "terminated"] }
   }
   ```

   The event carries only the instance id and state, so the Lambda describes the instance (a terminated one stays describable, tags included, for about an hour), ignores it unless `afk:repo` is the project's, and deletes whatever carries that `afk:run-id`. Running twice on one event must be harmless.
3. **Reconcile periodically** (every few minutes): delete anything past its expiry, and anything older than a few minutes whose Run has no `pending` or `running` instance tagged `afk:run-id` = its own. This covers what no event will: a launch that failed after the hook, a CLI that died between the hook and the launch, a missed event.
4. **Undo partial work in the hook itself** — a `trap` that deletes what it created when it fails — since a failed hook launches nothing and nothing else knows what it started.

### On the Scheduler

A scheduled Run's hook runs in the Scheduler Lambda, as the copy `afk schedule submit` pinned on the Entry, with the **Scheduler's role** (`<project_name>-scheduler-role`) as its credentials. afk's module grants that role nothing for hooks: attach the project's own policy to it — the same one its developers need for the hook — e.g.

```hcl
resource "aws_iam_role_policy_attachment" "scheduler_hook" {
  role       = "afk-scheduler-role"
  policy_arn = aws_iam_policy.my_hook.arn
}
```

The Lambda image has bash, the AWS CLI v2, git, tar, gzip, unzip and findutils — no `jq`, so a hook uses the CLI's own `--query`/`--output text`. The hook's stderr lands in the tick's log. A tick launches up to four Entries at once within the Lambda's 300-second timeout, so keep hooks well inside their 120 seconds. A hook that fails is retried on the next tick like a refused launch, and so is a launch refused after its hook succeeded (Spot capacity, typically). Each attempt runs the hook again under a new Run id, so one Entry can run its hook up to three times; what the earlier attempts created is what step 3 of the recipe reconciles. A hook that cannot run, or prints output the contract refuses, settles its Entry at once, as does a Run afk would refuse anyway — that is checked before the hook runs. Editing the hook changes nothing for a submitted Schedule until it is re-submitted.

## Costs

- VPC + IGW, no NAT/endpoints, sweeper Lambda + EventBridge, DynamoDB on-demand: ~$0 baseline.
- Per-Run: EC2 Spot compute (~70% off On-Demand), gp3 EBS root (~$0.08/GB-month, billed only while the instance exists), CloudWatch ingest, ECR storage (cycled at 7 days), data egress.
- Spot by default (cheaper, but interruptible — a Spot interruption kills the Run); `--on-demand` opts into pricier capacity AWS won't preempt. By default a Run terminates on exit, so `afk attach` only enters a *live* Run (declare a Session Artifact to capture post-Run state). `--retain` (On-Demand only) instead stops the instance for post-mortem inspection — its **EBS root keeps billing while stopped** until reclaimed at the retention period, which is why retention is opt-in.

## Teardown

```sh
afk destroy            # dry-run: prints what would be deleted
afk destroy --yes      # terraform destroy + golden AMI, ECR repo, SSM secrets,
                       # and the Terraform state bucket
```
