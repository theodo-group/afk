# Context

Glossary of the canonical terms used in this project. Implementation details do not belong here.

## Run

The unit of work in this system. A Run is one ephemeral execution of a developer-defined command (typically, but not necessarily, an AI agent) inside a container in the cloud.

A Run has a bounded lifetime: it starts when its entrypoint command begins and ends when that command exits. While alive, a developer may optionally attach to it to observe or intervene; attach is not required for a Run to be useful.

A Run is backed by exactly one **compute primitive** in the active [[backend]]: an EC2 instance on AWS, a Container instance on Cloudflare, etc. The Run's workload executes as one or more containers — on the VM's host Docker daemon on AWS, or inside rootless `dind` on Cloudflare. When the Run ends its compute primitive is either reclaimed immediately or, on Backends that support [[retention]], held in a retained state until resumed or reclaimed. The compute primitive is the implementation; the Run is the concept the developer interacts with through the CLI (`afk run`, `afk attach <run>`, `afk logs <run>`, `afk kill <run>`).

Not to be confused with: an EC2 instance / Container instance (provider resources), a TodoWrite task (work item inside an agent), or an agent sub-task (delegated work inside Claude).

## Interactive Run

A [[run]] launched with no developer command, for the purpose of being attached into and driven by hand rather than executing an autonomous workload. Started by `afk session` — the interactive counterpart to `afk run <command>`, which executes a developer-defined command to completion.

An Interactive Run is a Run in every structural sense: backed by exactly one compute primitive, owned by its launcher, cloning [[ref|source]] into `/workspace`, streaming logs, bounded by a timeout, reclaimed by `afk kill`. It differs only in what occupies its command slot and therefore in how it ends. An ordinary Run carries the developer's command and ends when that command exits; an Interactive Run carries an afk-supplied keep-alive in that slot, so nothing exits on its own — it stays live until the developer ends it with `afk kill` or its timeout backstop fires. `afk attach` is the entire point of an Interactive Run, not the optional observation it is for an ordinary Run.

Because it is just a Run, an Interactive Run inherits the [[spot|capacity]] and end-of-life story of its [[backend]] — with one default flipped: a Spot reclaim would kill a session mid-keystroke, so an Interactive Run defaults to On-Demand (see [[spot]]).

Not to be confused with a [[retention|retained]] Run (post-mortem inspection of a Run that has already ended) — an Interactive Run is *live* the whole time it is attachable; its command never ran to completion because there was no command to run.

## Run Plan

The fully-resolved description of a [[run]] before any compute primitive is launched: the resolved image, [[ref]], command, timeout, environment, secret references, and (if present) the linted [[compose-contract]] graph. A Run Plan is the output of resolving a developer's request against `afk.config.json` and the built image — deterministic and side-effect-free to compute.

It is the thing `afk run --dry-run` prints: the developer sees exactly what would launch without anything being launched. The [[backend]] is split so this resolution (`prepare`) is separable from the irreversible launch step, and the backend-neutral core of the plan (env, secrets, timeout, compose) is assembled identically regardless of [[backend]]; only the launch-vehicle specifics (instance type/tier, boot script, registry coordinates) are filled in per-Backend.

Not to be confused with the launch itself: a Run Plan describes intent; launching it creates the compute primitive that makes it a live Run.

## Retention

After a [[run]] ends, a [[backend]] may **retain** its compute primitive instead of reclaiming it: the primitive is stopped but preserved, holding the finished workload's state. A **retained** Run does no work — its command has already exited — but can be **resumed**: `afk attach` on a retained Run brings the compute primitive back up and drops the developer into it to inspect the post-mortem state. Resume lasts only for the duration of that attach session — when the developer detaches, the primitive returns to the retained state, so a finished Run's one resting state is always retained. Retention exists so a fast Run can still be inspected after the fact instead of vanishing the instant its command exits.

Resuming revives only the compute primitive, never the workload — the Run has already ended, so resume re-animates the host so attach has something to enter; it does not re-run the developer's command. A retained Run is reclaimed explicitly by `afk kill`, or automatically once it is older than the configured **retention period** (default 7 days) — so retained is a bounded grace window, not permanent storage.

Realized automatically on the [[backend|Local Backend]], where every Run is retained — Local runs on no capacity-pricing model, so retaining a finished container is free. On **AWS, GCP and Azure** retention is available but **opt-in and On-Demand-only**: `afk run --retain` stops (on Azure, deallocates) the instance instead of terminating it when the Run ends, preserving its disk for later `afk attach`. It requires [[spot|On-Demand]] capacity because Spot cannot be stopped without losing its disk — so `--retain` implies On-Demand, and a [[spot|Spot]] Run can never be retained. Because a stopped instance still bills for its disk, retention is off by default and bounded by the retention period. **Cloudflare cannot retain at all** — its Container instances are ephemeral, so a restarted one is a clean slate rather than preserved post-mortem state, the opposite of what retention promises.

Post-mortem inspection of a finished cloud Run is therefore available only when it was launched with `--retain` (AWS/GCP/Azure); otherwise, and always on Cloudflare, `afk attach` enters only a Run that is still **live** (its command has not yet exited). To carry state past a non-retained cloud Run's end, declare a [[session-artifact]].

Not to be confused with a suspended or paused Run (there is no such state — a Run that has ended has ended) or with `afk kill` (which reclaims, the opposite of retain).

## Spot

The capacity model a cloud [[run]] launches under. **Spot** is interruptible, heavily discounted capacity the provider may reclaim at any time (an AWS Spot instance, a GCP `SPOT` VM, an Azure Spot VM); **On-Demand** is full-price capacity the provider does not reclaim. A cloud Run defaults to Spot — the common case is cheap and disposable — and `--on-demand` opts up to On-Demand.

The choice changes two things: **interruption risk** and **retention eligibility**. Interruption risk: a Spot reclaim kills a live Run mid-flight, so a long or fragile Run pays for On-Demand to avoid that. Retention eligibility: only On-Demand capacity can be stopped without losing its disk, so [[retention]] (post-mortem `afk attach` via `--retain`) is available only on an On-Demand Run — a Spot Run can never be retained and always self-terminates on exit. By default neither is retained; On-Demand additionally *permits* `--retain`. Spot is a cloud-only concept; the Local Backend has no capacity model.

Not to be confused with [[retention]] itself: capacity is what makes retention *possible*, but a plain On-Demand Run without `--retain` still self-terminates on exit. Orthogonal to the [[golden-image]] (the boot artifact, independent of how the instance is purchased).

## Backend

A provider-specific implementation of the operations a Run depends on: launching a container, attaching an interactive shell, streaming logs, terminating. The CLI is written against a Backend interface so the user-facing surface (`afk run`, `afk attach`, …) stays identical across providers.

The persisted Backend in `afk.config.json` (set by `afk init --provider <name>`) is the default for every command. The Local Backend is special among Backends in being reachable through two channels: it can be the persisted Backend (`afk init --provider local`) like any other, _and_ a per-command `--local` flag selects it for that invocation only regardless of the persisted Backend.

Backends:

- **AWS EC2** — shipped. Each Run is one EC2 instance booted from the project's [[golden-image]], configured via `user_data`, and self-terminated on exit — or, when launched with `--retain`, self-stopped into the [[retention|retained]] state. Defaults to [[spot|Spot]] capacity; `--on-demand` selects On-Demand for interruption-resistance and is the prerequisite for `--retain`. Full Compose Contract supported (host Docker daemon, real bridge networking, privileged-capable). A sweeper Lambda backstops the timeout for instances that overran it (the crash backstop — AWS has no native max-run-duration; a retained overrun is stopped, the rest terminated), reaps retained instances older than the retention period, and reconciles orphaned history rows.
- **Cloudflare Containers** — shipped. Each Run is one Cloudflare Container instance bound to a Durable Object inside a customer-deployed launcher Worker. Runs `dockerd` rootless inside the Container to host the workload. Compose Contract honored under additional per-backend rules (rootless-only images, `network_mode: host`, no privileged).
- **GCP (Compute Engine)** — shipped, AWS-shaped. Each Run is one Compute Engine instance booted from the project's [[golden-image]] (a custom image), configured via the startup-script, and self-deleted on exit — or, when launched with `--retain`, self-stopped into the [[retention|retained]] state (the instance's service account is scoped to delete/stop only afk-managed VMs) — with GCE's native `max_run_duration` as the timeout backstop. Defaults to [[spot|Spot]] capacity (`provisioningModel: SPOT`, not legacy preemptible); `--on-demand` selects `STANDARD` and is the prerequisite for `--retain`. Full Compose Contract supported (host Docker daemon). [[owner|Owner]] is the authenticated gcloud account; attach rides Identity-Aware Proxy TCP tunnelling + OS Login so instances need no inbound SSH. A minimal Cloud Function (on Cloud Scheduler) reaps retained instances older than the retention period and reconciles orphaned history rows.
- **Azure (Virtual Machines)** — shipped, AWS-shaped. Each Run is one Azure VM booted from the project's [[golden-image]] (a generalized managed image), configured via custom data that cloud-init runs once, and self-deleted on exit — or, when launched with `--retain`, self-deallocated into the [[retention|retained]] state. Defaults to [[spot|Spot]] capacity (`--priority Spot`, evicted by deletion); `--on-demand` selects Regular and is the prerequisite for `--retain`. Full Compose Contract supported (host Docker daemon). [[owner|Owner]] is the signed-in `az` principal; attach rides Azure Bastion with Microsoft Entra ID sign-in so VMs need no public IP. Azure has no native max-run-duration, so each VM arms its own backstop timer, and a timer-triggered Azure Function backstops the timeout for VMs that overran it, reaps retained VMs older than the retention period, and reconciles orphaned history rows.
- **Local** — a peer Backend that mirrors the Cloudflare shape with the Cloudflare Container instance swapped for a Docker container on the developer's own machine. Each Run is one outer container running rootless `dockerd`, booted from a local [[golden-image]], hosting the `docker compose` stack inside it — so it honors the same Compose addenda and rootless constraints as Cloudflare. Fully self-contained: it makes no cloud API calls and needs no cloud credentials (secrets, history, and the Run index all live on the developer's machine). Selectable both as the persisted Backend (`afk init --provider local`) and per-command via `--local`.

## Owner

The principal that launched a Run — a developer for a Run started by hand, the [[scheduler|Scheduler]] for one it launched. The form of the principal is [[backend]]-specific — on AWS the whole `sts:GetCallerIdentity` `UserId`, which for an assumed role is `<principal-id>:<session-name>`; a Cloudflare Access service-token client-id on Cloudflare; the authenticated gcloud account (user or service-account email) on GCP; the signed-in `az` principal (a user's UPN or a service principal's appId) on Azure — but the role is the same: it scopes what the developer can see, attach to, or terminate. The Owner is recorded on the underlying compute primitive (an `afk:owner` EC2 tag on AWS, a metadata field on the launcher Worker's [[run-registry]] on Cloudflare, an `afk-owner` label on the Compute Engine instance on GCP, an `afk-owner` tag on the VM on Azure). A developer is normally only permitted to act on Runs whose Owner matches their own principal; team-wide views (`afk ls --all`) are a separate, broader permission.

**The Owner is who made the call, not who the Run is for.** The launch permission only lets a principal record its *own* identity as Owner, which is what stops anyone launching a Run in someone else's name; so a Scheduler-launched Run is owned by the Scheduler, never by the developer who scheduled it. That developer is the Run's [[submitter|Submitter]], recorded beside the Owner. The two keep separate jobs: the Owner governs access — and selection, so `afk ls` and `afk history` without `--all` list Runs by Owner — while the Submitter is what those tables display. Where the two differ, the developer's own Runs therefore do not include the ones they scheduled.

On AWS the session name is the only half that differs between two developers sharing one role, so it is what makes them distinct Owners. A session nobody named — the aws CLI's `botocore-session-<epoch>`, minted afresh on every credential refresh — cannot be tagged, since the Run would drop out of its own `afk ls` within the hour; such a caller falls back to the role itself as Owner, sees every Run the role launched as if it were theirs, and is warned.

## Submitter

The developer a Run was launched *for*, as opposed to its [[owner|Owner]], the principal that launched it. For a Run a developer starts by hand the two are the same person. They part only for a [[scheduler|Scheduler]]-launched Run: the Scheduler is the Owner — it made the call, and the launch permission only lets a principal tag a Run with its own identity — while the Submitter is whoever submitted the [[schedule|Schedule]], read off the Entry.

The Owner keeps everything it governs: who may see, attach to or terminate a Run. The Submitter is for people — it is what `afk ls` and `afk history` show — because "the Scheduler" answers nobody's question about whose Run this is. Recorded beside the Owner (an `afk:submitted-by` EC2 tag and a `submitted_by` history field on AWS; an `afk-submitted-by` VM tag and a `submitted_by` history field on Azure); where a Backend does not record it, or on a Run older than it, the Owner stands in.

## Dockerfile Contract

The set of rules a developer's `afk.Dockerfile` must follow for their image to be usable as a Run. The file lives at the repo root and is named `afk.Dockerfile` to namespace it away from any other Dockerfile the project uses for its own deployment. It installs the toolchain and dependencies needed by the Run's command, but does **not** copy the source code (the source is cloned at Run start by the entrypoint). The entrypoint script is owned by the CLI and injected at build time — the developer's `afk.Dockerfile` does not declare it.

## Compose Contract

The (optional) rules a developer's `afk.compose.yml` must follow when a Run needs sidecar services (e.g. a Postgres, a Redis the agent talks to). The compose file lives at the repo root and declares a graph of services; one of them — the "main service," named in `afk.config.json` (default: `agent`) — is the agent itself, and its image is the one built from `afk.Dockerfile`. The Run's lifetime is the main service's lifetime: when it exits the Run ends and its sidecars stop with it. Their containers and volumes are reclaimed with the compute primitive — immediately, or, where [[retention]] applies, preserved until the retained primitive is reclaimed so the whole stack can be inspected post-mortem. The compose file is optional: a Run with no sidecars omits it entirely and the agent's image runs directly.

The compose file is portable across [[backend]]s without dev changes. Some Backends impose structural addenda that the CLI applies automatically at submit time — e.g. on the Cloudflare Backend, every service is augmented with `network_mode: host` and `extra_hosts` cross-mappings so service-name DNS keeps working under rootless `dind`. The only Compose Contract rule that the CLI cannot auto-fix is port collision between sidecars of the same Run, which remains a hard error.

## Golden Image

The per-account, per-[[backend]] **boot artifact** used by every Run. Its sole purpose is to pre-cache the Docker engine plus a developer-specified list of sidecar images (e.g. `postgres:16`, `redis:7`), so per-Run cold-starts don't re-pull them.

The concrete artifact type is Backend-specific:

- On **AWS EC2**, the Golden Image is an **AMI** (a VM disk image) containing Amazon Linux + Docker + the pre-pulled images in `/var/lib/docker`.
- On **Cloudflare Containers**, the Golden Image is a **Container image** (pushed to CF managed registry) containing rootless `dockerd` + the pre-pulled images baked into `/var/afk/cache/`.
- On **Local**, the Golden Image is a **Container image** of the same shape as Cloudflare's (rootless `dockerd` + pre-pulled cache), built into the developer's own Docker daemon rather than pushed to a registry. It is the boot artifact for the outer dind container that backs each local Run.
- On **Azure (Virtual Machines)**, the Golden Image is a **generalized managed image** containing Ubuntu + Docker + the Azure CLI + the pre-pulled images, captured from a short-lived builder VM after it pre-pulls the list.
- On **GCP (Compute Engine)**, the Golden Image is a **custom image** (a VM disk image, the AMI analog) containing the OS + Docker + the pre-pulled images, built by snapshotting a short-lived builder instance's disk after it pre-pulls the list.

Despite the artifact difference, the role is identical: it's the layer below the dev's per-build agent image, providing the runtime engine + sidecar cache. Run-time behavior (cloning source, running the workload, shipping logs, self-terminating) is injected fresh per Run, not baked into the Golden Image.

Golden Images are built explicitly by `afk golden build`, which reads the pre-pull list from the active backend's section of `afk.config.json`. A Run refuses to start if no Golden Image exists for the active Backend; there is no implicit on-demand build.

## Ref

The git reference a Run executes against — a branch name, tag, or commit sha. Resolved against the project's configured `AFK_GIT_URL` at Run start. Passed via `afk run --ref <ref>`; defaults to the developer's current local branch name. A Run refuses to start if the resolved ref isn't reachable on origin.

## Session Artifact

A developer-declared file (or glob of files) produced _inside the [[run]]'s main service container_ that afk collects when the Run ends and persists for later review — the motivating case being an AI agent's structured session transcript (e.g. Claude Code's `~/.claude/projects/**/*.jsonl`), so a developer can reconstruct what the agent did after the fact.

afk is agent-agnostic and therefore knows nothing about the artifact's shape or meaning: the developer names the path(s) in `afk.config.json`, and afk treats the contents as an opaque blob. Collection is scoped to the **main service** only — never sidecars — which is what distinguishes a Session Artifact from general file exfiltration out of an arbitrary container.

Distinct from **logs**: logs are the per-service stdout/stderr stream tailed live by `afk logs`; a Session Artifact is a file collected once, at Run end, from the agent's own on-disk state. A Run with no declared Session Artifacts collects nothing — the feature is opt-in.

The single collection point — the Run command's graceful exit — also bounds what is captured, on every [[backend]]: a Session Artifact is the artifact of *the Run's own execution*, not of any later [[attach]] session. Running a fresh agent inside an `afk attach` shell and then exiting happens outside that one collection moment, so it is never captured. Attach is for observing and intervening on a Run; reconstructing an attach session is outside the Session Artifact's scope.

## Pre-run Hook

A project's own executable that afk runs once per [[run]], just before it launches the Run's compute primitive, so the project can set up something the Run needs and afk knows nothing about — the motivating case being a second VM the agent talks to — and hand the Run its coordinates. Declared as `hooks.preRun` in `afk.config.json`; opt-in, and skipped for one Run with `--no-pre-run-hook`.

It runs on the machine that launches the Run — the developer's laptop for `afk run` and `afk session`, the [[scheduler|Scheduler]] for a scheduled Run — never on the Run's compute primitive, and with that machine's credentials: on the Scheduler that is the Scheduler's own role, to which the project grants whatever its hook needs. It runs after afk has resolved the [[run-plan|Run Plan]], so a Run afk would refuse never runs it, and under the id the Run will carry. It is told the Run's id, repo, ref and timeout, and on a Backend that can say so in advance, where the Run will land — on AWS, its subnet, which the Run is then held to. What it prints as `KEY=value` on stdout joins the Run's environment. A scheduled Run runs the copy pinned on its [[entry|Entry]] at submit, for the same reason the Entry pins the compose file: the Scheduler has no checkout.

**afk does not track what a hook creates.** It never lists, prices or deletes it: `afk ls` does not show it, `afk kill` does not reach it, and the cost is the project's. A failed hook launches nothing; a launch that fails after the hook succeeded is reported, and afk still deletes nothing. Cleaning up is the project's job, keyed on the Run's compute primitive — its tags and its end-of-life events, which afk keeps as a fixed contract (see the Backend docs).

**There is no post-run hook**, deliberately. The end of a Run has no reliable place to run project code: the laptop that launched it may be closed by then, the Run's own VM must not hold rights to delete cloud resources (the agent shares its host, Docker socket included), and afk's own infrastructure does not run project code. A Run's end is observable from outside instead, and that is where a project's clean-up belongs.

Not to be confused with what runs inside a Run — the CLI-owned entrypoint, the developer's command: a Pre-run Hook runs before the Run exists, and outside it.

## Schedule

A developer-authored declaration of [[run|Runs]] to launch unattended, and of what each one waits for. A Schedule is a YAML file, named by its `schedule:` id, holding a list of [[entry|Entries]]. It is submitted with `afk schedule submit`, which validates it, builds the environment once, and persists it; from then on it is the [[scheduler|Scheduler]]'s standing instruction, revisable only by re-submitting.

**Submitting is what makes it real; the file is only how it was written.** Nothing reads the file again after submit — the submitted copy is the one the tick obeys, and `afk schedule ls` is what tells you what is actually scheduled. So a Schedule file kept beside the code is a convenience for re-submitting and reviewing, never a record of what is running: edit it without re-submitting and it says one thing while the Scheduler does another. Where the file lives is the developer's business, with one practical constraint — `submit` builds from the current checkout and refuses a dirty tree, so a Schedule file sitting untracked inside that repo will fail its own submit. Keep it outside the repo, or ignored by it, or committed; all three work — as does piping it straight into `afk schedule submit` and never writing it down at all.

A Schedule exists because the alternative is a developer staying awake. Before it, the only way to defer a Run was an in-VM `sleep` burned into the command at launch: unrevisable once fired, invisible to every other Run, and with no way to say "C once A succeeds". A Schedule makes both the clock and the dependency edge first-class and inspectable (`afk schedule ls`).

**A Schedule is not the [[scheduler|Scheduler]]'s cadence.** The Scheduler wakes on a fixed interval — *the tick* — and on each wake reads every live Schedule and launches whatever is due. The tick is afk's own infrastructure, identical for every project and invisible to the developer; the Schedule is the developer's document.

Not to be confused with a [[run-plan|Run Plan]] (the fully-resolved description of *one* Run, computed at launch) or with the [[backend]]'s own reclamation timers (the sweeper's retention and timeout backstops, which no Schedule governs).

## Entry

One [[run|Run]]-to-be inside a [[schedule|Schedule]]: a `ref`, a command, a [[trigger|Trigger]], and the per-Run knobs `afk run` already exposes (timeout, on-demand). Each Entry carries an `id` unique within its Schedule, which is how another Entry's Trigger names it.

An Entry is a Run the system has not launched yet, so it has a lifecycle of its own that a Run does not: `pending` until its Trigger is satisfied, `launched` once a Run exists for it, then `done` or `failed` once that Run has ended, or `cancelled` if the Schedule was withdrawn first. A `cron` Entry goes round that loop once per occurrence: when its Run settles it returns to `pending` for the next match after *now* — a slot missed while a Run was still going is skipped, not caught up, and an Entry never has two Runs at once. **Cancelling stops the loop even mid-occurrence**: the Run in flight is left to finish, since the Scheduler never kills, but its Entry is marked so it settles and stays settled rather than re-arming. An Entry's terminal state is read off its Run's history row — a Run that exited 0 settles its Entry `done`, anything else `failed` — so `failed` means *this Entry did not succeed*, never *afk malfunctioned*.

**The environment is pinned to an Entry; the code is not.** `submit` builds the agent image once and pins it on every Entry, together with the project's `afk.compose.yml`, so a scheduled night runs the environment that was tested — the stack included. Both have to travel on the Entry: the [[scheduler|Scheduler]] has no checkout, and a Run launched from one would otherwise get whatever stack the launching machine held, which on the deployed Scheduler is none. The `ref` is resolved to a sha only when the Entry actually fires, so an Entry that runs after another sees the commits that one pushed. This asymmetry is what makes a chain of Entries on a shared branch work at all.

**An Entry carries its submitter's environment, as references.** `submit` reads the submitter's `.afk.env` and pins what it finds on every Entry, so a scheduled [[run|Run]] authenticates as whoever scheduled it rather than as whoever deployed the [[scheduler|Scheduler]] — without which one person's tokens would push every developer's commits and spend their agent quota. What is pinned is *names*: `secret:` references the Run's own VM dereferences with its own instance role. The sole literal a Schedule may hold is `AFK_SKIP_SETUP`; every other plain value is refused at submit, by name, because the alternative is a credential stored in clear next to the command that uses it.

The *values* behind those names stay late-bound, which is the second asymmetry with the image: `afk secrets put` rotates a credential for every future scheduled Run without re-submitting anything. The cost is that a reference can be deleted after submit, so the Scheduler checks again at fire time and refuses the launch rather than starting a Run with an empty credential.

Not to be confused with the Run it launches: an Entry is the intent and outlives the Run; the Run is one execution and is recorded in the ordinary Run history, indistinguishable from a hand-launched one except by its [[owner|Owner]].

## Trigger

The condition that must hold before an [[entry|Entry]]'s [[run|Run]] is launched. Evaluated on every tick against the clock and the Run history; the first tick on which it holds is the one that launches.

Three kinds, and deliberately only three:

- **Clock** — `at: <iso-8601>` (an instant), `after: <duration>` (relative to submit), or `cron: <expr>`. Every Schedule needs at least one, since a graph of nothing but dependency edges can never start.
- **Finished** — `after: <entry-id>`: that Entry's Run has ended, whatever its outcome.
- **Succeeded** — `after: <entry-id>, require: success`: that Entry's Run ended with exit code 0.

"Ended" is read as `status != running` on the history row, and success strictly as `exit_code == 0`. **An absent exit code is a failure, never "keep waiting"** — a reclaimed or crashed VM may never record one, and treating that as pending would block its dependents forever.

A Trigger's dependency edges are checked at submit time, not at fire time: every `after:` must name an Entry in the same Schedule, the graph must be acyclic, and every Entry must be reachable from a clock Trigger. A Schedule that fails any of those is refused whole, before anything is built or written.

Not to be confused with the tick (afk's fixed wake interval, which is what *evaluates* Triggers — see [[schedule]]), nor with a Run's own exit code, which is the evidence a Trigger reads rather than the Trigger itself.

## Scheduler

The component that reads submitted [[schedule|Schedules]] and launches the [[entry|Entries]] whose [[trigger|Triggers]] are satisfied. One Scheduler serves a whole [[backend]]: it is afk's own infrastructure, not something a developer deploys per project.

It wakes on a fixed interval — **the tick** — and each tick is one complete, self-contained pass: read every live Entry, read the Run history, settle the Entries whose Runs have ended, then launch what is now due. Nothing carries over between ticks, so a tick that dies half-way leaves the Entries it already moved in their new state and reconsiders the rest next time. A developer can run exactly one such pass by hand with `afk schedule tick`; the deployed Scheduler is that same command on a timer, not a second implementation of the same rules.

**A refused launch is retried; a Run that started is not.** The two sit on
opposite sides of one line: a launch the provider refused created nothing, so
trying again costs nothing — and on Spot capacity, a refusal at 23:00 is
ordinary rather than exceptional. A Run that began and then died is the
opposite: it may already have pushed commits, commented on a ticket or spent
an agent's quota, so it settles on its history row and is never re-run.
Retries are bounded, so an Entry that can never launch still reports instead
of retrying on every tick forever.

Deliberately narrow. The Scheduler **never builds** — `afk schedule submit` builds on the developer's machine and pins the image on every Entry, which is what lets the Scheduler run somewhere with no Docker and no checkout. It **never kills** — `afk kill` and the Backend's own reclamation cover that. It **holds no project credentials** — each Entry brings its submitter's, and the Scheduler's own git token is read-only and attributes nothing. And it decides nothing on its own authority: an Entry's fate is read off its Run's history row, never inferred.

Not to be confused with the tick (the Scheduler's interval, which Terraform is forced to call `schedule_expression` — the one place the two words collide), nor with the **Run orchestrator**, which is what `RunService` has always been called: that one resolves and launches a single Run on demand, and the Scheduler is one of its callers.
