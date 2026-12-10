export const AFK_VPC_NAME = "afk-vpc"
export const AFK_SUBNET_NAME = "afk-subnet"
// GCE network tag stamped on every afk-managed VM (golden builder + Runs). The
// IAP-SSH allow rule and deny-ingress rule both target this tag — a VM created
// without it is invisible to IAP and cannot be `afk attach`-ed into.
export const AFK_RUN_NETWORK_TAG = "afk-run"
export const AFK_SECURITY_GROUP = "afk-runs-sg"
export const AFK_VM_INSTANCE_ROLE = "afk-vm-instance-role"
export const AFK_VM_INSTANCE_PROFILE = "afk-vm-instance-profile"
export const AFK_DEVELOPER_ROLE = "afk-developer"
export const AFK_DEVELOPER_POLICY = "afk-developer"
export const AFK_ADMIN_POLICY = "afk-admin"
export const AFK_SWEEPER_ROLE = "afk-sweeper-role"
export const AFK_STATE_BUCKET_PREFIX = "afk-tf-state"
// Per-account/region S3 bucket Session Artifacts are shipped to on the AWS
// Backend (Terraform-managed; see terraform/aws/s3.tf). Name derived the same
// way as the state bucket: `<prefix>-<accountId>-<region>`.
export const AFK_ARTIFACTS_BUCKET_PREFIX = "afk-artifacts"

export const SSM_SECRET_PREFIX = "/afk/secrets"
export const SSM_RUNTIME_PREFIX = "/afk/runs"

export const ECR_REPO_PREFIX = "afk"
export const ECR_LIFECYCLE_DAYS = 7

// Root block device of the Amazon Linux AMIs the Golden Image is built from.
// Named explicitly because overriding the root volume's size at launch requires
// naming the device the AMI maps its root to.
export const ROOT_DEVICE_NAME = "/dev/xvda"

export const LOG_GROUP_PREFIX = "/afk"
export const LOG_RETENTION_DAYS = 30

// ---------- Configurable resource prefix ----------
//
// Every AWS resource NAME afk builds/looks-up is prefixed with `afk` by default
// (the `AFK_*`/`*_PREFIX` literals above). A project may override that literal
// via `aws.resourcePrefix` in afk.config.json — e.g. to run inside a CDA account
// whose resources follow a different naming scheme. The builders below turn a
// resolved prefix into the concrete name; called with no argument they reproduce
// the historical `afk-*` names byte-for-byte, so absent-config behavior is
// unchanged. NOTE: this governs resource *names* only — the `afk:*` tag KEYS
// (TAG_OWNER, TAG_MANAGED, …) are a fixed contract and stay literal.
export const DEFAULT_RESOURCE_PREFIX = "afk"

/** EC2 instance profile the Run/golden-builder VMs assume (`<prefix>-vm-instance-profile`). */
export const vmInstanceProfileName = (
  prefix: string = DEFAULT_RESOURCE_PREFIX,
): string => `${prefix}-vm-instance-profile`

/** DynamoDB table holding the Run index (`<prefix>-runs`). */
export const runsTableName = (
  prefix: string = DEFAULT_RESOURCE_PREFIX,
): string => `${prefix}-runs`

/** DynamoDB table holding submitted Schedules (`<prefix>-schedule`). */
export const scheduleTableName = (
  prefix: string = DEFAULT_RESOURCE_PREFIX,
): string => `${prefix}-schedule`

/** S3 Session-Artifacts bucket prefix (`<prefix>-artifacts`, suffixed `-<account>-<region>`). */
export const artifactsBucketPrefix = (
  prefix: string = DEFAULT_RESOURCE_PREFIX,
): string => `${prefix}-artifacts`

/** SSM Parameter Store path prefix for secrets (`/<prefix>/secrets`). */
export const ssmSecretPrefix = (
  prefix: string = DEFAULT_RESOURCE_PREFIX,
): string => `/${prefix}/secrets`

/** CloudWatch log-group path prefix (`/<prefix>`, suffixed `/<repo>`). */
export const logGroupPrefix = (
  prefix: string = DEFAULT_RESOURCE_PREFIX,
): string => `/${prefix}`

/** ECR repository namespace (`<prefix>`, suffixed `/<repo>`). */
export const ecrRepoPrefix = (
  prefix: string = DEFAULT_RESOURCE_PREFIX,
): string => prefix

/** IAM developer role/policy name (`<prefix>-developer`). */
export const developerRoleName = (
  prefix: string = DEFAULT_RESOURCE_PREFIX,
): string => `${prefix}-developer`

// ---------- Session Artifacts ----------
//
// A matched file larger than this is skipped with a warning rather than
// truncated — partial JSONL is worse than none (see CONTEXT.md "Session
// Artifact"). Generous default; collection is opt-in regardless.
export const SESSION_ARTIFACT_MAX_BYTES = 25 * 1024 * 1024

// Subdir/prefix the collected files land under: on Local the per-Run scratch
// dir (`~/.afk/runs/<id>/<dir>`), on the cloud Backends the per-Run storage
// prefix. Kept identical across Backends so the retrieval seam is uniform.
export const SESSION_ARTIFACT_DIR = "session-artifacts"

// Tags applied to every Run's EC2 instance.
export const TAG_OWNER = "afk:owner"
/** The [[submitter]] — equal to the Owner except on a Scheduler-launched Run. */
export const TAG_SUBMITTED_BY = "afk:submitted-by"
export const TAG_RUN_ID = "afk:run-id"
export const TAG_BRANCH = "afk:branch"
export const TAG_SHA = "afk:sha"
export const TAG_MANAGED = "afk:managed"
export const TAG_TIMEOUT_HOURS = "afk:timeout-hours"
export const TAG_STARTED_AT = "afk:started-at"
export const TAG_REPO = "afk:repo"
// Marks a Run launched with `--retain`: its instance stops (not terminates) on
// exit and is resumable via `afk attach` until the sweeper reaps it. Its
// presence is what tells `findByRunId`/the sweeper a STOPPED instance is a
// retained Run rather than a crashed one.
export const TAG_RETAIN = "afk:retain"

export const TAG_GOLDEN = "afk:golden"
export const TAG_GOLDEN_VERSION = "afk:golden-version"
export const TAG_GOLDEN_BUILT_AT = "afk:built-at"
export const TAG_GOLDEN_CACHED_IMAGES = "afk:cached-images"

export const DEFAULT_INSTANCE_TYPE = "t3.medium"
export const DEFAULT_ALLOWED_INSTANCE_TYPES = [
  "t3.medium",
  "t3.large",
  "t3.xlarge",
  "m6a.large",
  "m6a.xlarge",
  "m6a.2xlarge",
  "m6a.4xlarge",
] as const
export const DEFAULT_TIMEOUT_HOURS = 4
/** Wall-clock cap for an Interactive Run (`afk session`) when `--timeout` is
 * omitted. Longer than a Run's default because a session is driven by hand and
 * has no command-exit to end it; still bounded so a forgotten box cannot bill
 * indefinitely (see CONTEXT.md "Interactive Run"). */
export const DEFAULT_SESSION_TIMEOUT_HOURS = 24
/** The afk-supplied keep-alive that occupies an Interactive Run's command slot,
 * parking the main service so `afk attach` has a live container to enter. Same
 * idiom the Golden bootstraps use; portable across the dev's base images. */
export const SESSION_KEEPALIVE_COMMAND = ["tail", "-f", "/dev/null"] as const
export const DEFAULT_MAIN_SERVICE = "agent"

/** `afk logs` window when neither `--since` nor the Run's start is known. */
export const DEFAULT_LOG_SINCE = "30d"
/** Days a finished Run's compute primitive is retained before reclamation.
 * Always honoured by the Local Backend; on AWS/GCP it applies to Runs launched
 * with `--retain` (the sweeper reaps retained instances past this window). */
export const DEFAULT_RETENTION_DAYS = 7
export const DEFAULT_REGION = "us-east-1"

// Golden image staleness threshold for `afk doctor`.
export const GOLDEN_IMAGE_STALE_DAYS = 30

// Sweeper grace window past the declared timeout.
export const SWEEPER_GRACE_MINUTES = 30

// ---------- Scheduler ----------
//
// How long a launched Entry may go without a Run-history row before the tick
// declares it failed. `recordStart` is best-effort, so a Run can exist with no
// row at all; generous enough to outlast a slow write, short enough that a
// dependent is not blocked for an hour.
export const SCHEDULER_STALE_MINUTES = 10
// Slack past an Entry's declared timeout before its still-`running` row is
// read as hung. Matches the sweeper's own grace so the two agree on when a Run
// has overrun.
export const SCHEDULER_GRACE_MINUTES = SWEEPER_GRACE_MINUTES
// How many times the Scheduler tries to launch one Entry before giving up. A
// refused launch created no Run, so retrying costs nothing and a Spot capacity
// blip must not kill an overnight Schedule; the budget is what stops a
// genuinely unlaunchable Entry retrying on every tick forever.
export const SCHEDULER_LAUNCH_ATTEMPTS = 3
// Window of Run history the tick loads to resolve launched Entries. Must
// comfortably exceed the longest Entry timeout.
export const SCHEDULER_HISTORY_WINDOW = "30d"

// ---------- Pre-run Hook ----------
//
// The hook runs on the launching machine, in line with the launch, so its
// budget is the developer's wait and, on the Scheduler, a share of the Lambda's
// own timeout. Long enough to start a VM, too short to wait for one to boot —
// which is the line the contract draws (see CONTEXT.md "Pre-run Hook").
export const PRE_RUN_HOOK_TIMEOUT_SECONDS = 120
// Between SIGTERM and SIGKILL when a hook has to be stopped: a chance for its
// own trap to undo what it half-did.
export const PRE_RUN_HOOK_KILL_GRACE_SECONDS = 5
// What a hook may print on stdout. Its outputs land in the Run VM's boot
// script, which EC2 caps at 16 KiB with everything else afk puts there.
export const PRE_RUN_HOOK_MAX_OUTPUT_BYTES = 4 * 1024
// A hook pinned on an Entry travels in its DynamoDB row, beside the compose
// file, under the item's 400 KB cap.
export const PRE_RUN_HOOK_MAX_PINNED_BYTES = 64 * 1024
// How much of a failed hook's stderr its error repeats.
export const PRE_RUN_HOOK_STDERR_TAIL_LINES = 20

export const CONFIG_FILE = "afk.config.json"
export const ENV_FILE = ".afk.env"
export const COMPOSE_FILE = "afk.compose.yml"
export const DOCKERFILE = "afk.Dockerfile"

// Substitution token the dev places in afk.compose.yml for the main-service image.
export const AFK_IMAGE_PLACEHOLDER = "${AFK_IMAGE}"

// User_data conventions on the VM.
export const VM_AFK_DIR = "/etc/afk"
export const VM_COMPOSE_PATH = "/etc/afk/compose.yml"

// A Run reaches RUNNING when its compute primitive does, which on a cold image
// pull is minutes before the workload's container exists; `afk attach` waits
// this long for it rather than reporting a missing service.
export const ATTACH_CONTAINER_WAIT_TRIES = 40
export const ATTACH_CONTAINER_WAIT_SECONDS = 3
/** Polls (at ATTACH_CONTAINER_WAIT_SECONDS) for the main service's clone to land: 10 min. */
export const ATTACH_WORKSPACE_WAIT_TRIES = 200
/** Silent probes for a fresh VM's sshd before the interactive attach: ~3 min. */
export const SSHD_WAIT_TRIES = 36
export const SSHD_WAIT_SECONDS = 5

// ---------- Local Backend ----------
//
// Docker container labels are the Local Backend's truth source — the analogue
// of the `afk:*` EC2 tags. Label keys can't contain ':' the way tags do, so we
// use the dotted `afk.*` convention Docker recommends.
export const LABEL_OWNER = "afk.owner"
export const LABEL_RUN_ID = "afk.run-id"
export const LABEL_BRANCH = "afk.branch"
export const LABEL_SHA = "afk.sha"
export const LABEL_MANAGED = "afk.managed"
export const LABEL_REPO = "afk.repo"
export const LABEL_TIMEOUT_HOURS = "afk.timeout-hours"
export const LABEL_STARTED_AT = "afk.started-at"
export const LABEL_IMAGE = "afk.image"
export const LABEL_MAIN_SERVICE = "afk.main-service"

// The single principal every local Run is owned by (single-machine backend —
// see CONTEXT.md "Owner"). Ownership scoping is a no-op locally.
export const LOCAL_OWNER_ID = "local"

// Local Golden Image repository (an image in the developer's own daemon, never
// pushed to a registry). Tagged `<repo>:<version>` like the cloud artifacts.
export const LOCAL_GOLDEN_REPO = "afk-golden-local"

// Inside the outer dind container the bootstrap writes here; this path is the
// bind-mounted per-Run scratch dir (host side: ~/.afk/runs/<runId>).
export const LOCAL_RUN_MOUNT = "/var/afk/run"

// Socket the inner rootless dockerd listens on (XDG_RUNTIME_DIR/docker.sock for
// the `rootless` user). A `docker exec` shell into the outer container does not
// inherit the bootstrap's exported DOCKER_HOST, so `afk attach` must set it to
// talk to the inner daemon.
export const LOCAL_INNER_DOCKER_HOST =
  "unix:///home/rootless/.docker/run/docker.sock"

// ---------- GCP Backend ----------
//
// GCE instance labels are the GCP Backend's truth source — the analogue of the
// `afk:*` EC2 tags. GCE label keys can't contain ':' and must be lowercase
// [a-z0-9_-], so we use the dash convention CONTEXT.md records (`afk-owner`).
export const GCP_LABEL_OWNER = "afk-owner"
export const GCP_LABEL_RUN_ID = "afk-run-id"
export const GCP_LABEL_BRANCH = "afk-branch"
export const GCP_LABEL_SHA = "afk-sha"
export const GCP_LABEL_MANAGED = "afk-managed"
export const GCP_LABEL_REPO = "afk-repo"
export const GCP_LABEL_TIMEOUT_HOURS = "afk-timeout-hours"
export const GCP_LABEL_STARTED_AT = "afk-started-at"
// Marks a Run launched with `--retain`: its instance stops (not deletes) on
// exit and is resumable via `afk attach` until the reconcile Function reaps it.
export const GCP_LABEL_RETAIN = "afk-retain"
export const GCP_LABEL_GOLDEN = "afk-golden"
export const GCP_LABEL_GOLDEN_VERSION = "afk-golden-version"

// Label values share the same [a-z0-9_-]{0,63} restriction and cannot hold an
// email's `@`/`.` or a git ref's `/`. Values are sanitized to this charset on
// write; the raw value is preserved in the Firestore history row for display.
export const GCP_LABEL_VALUE_MAX = 63

export const GCP_DEFAULT_REGION = "us-central1"
export const GCP_DEFAULT_ZONE = "us-central1-a"
export const GCP_DEFAULT_MACHINE_TYPE = "e2-standard-4"
export const GCP_DEFAULT_ALLOWED_MACHINE_TYPES = [
  "e2-standard-2",
  "e2-standard-4",
  "e2-standard-8",
  "n2-standard-4",
  "n2-standard-8",
] as const

// Artifact Registry Docker repo holding the per-build agent images and the
// Golden custom image is keyed by family below. The custom image family lets
// `findLatest` resolve the newest image without listing+sorting by hand.
export const GCP_ARTIFACT_REPO = "afk"
export const GCP_GOLDEN_IMAGE_FAMILY = "afk-golden"

// Secret Manager secret names are flat (no '/'), so the SSM `/afk/secrets/<n>`
// path collapses to `afk-secret-<n>`.
export const GCP_SECRET_PREFIX = "afk-secret"

// Firestore collection holding the run index (the DynamoDB `afk-runs` analogue).
export const GCP_RUNS_COLLECTION = "afk-runs"

// GCS bucket prefixes (suffixed with the project id): Session Artifacts + the
// terraform remote-state bucket.
export const GCP_ARTIFACTS_BUCKET_PREFIX = "afk-artifacts"
export const GCP_STATE_BUCKET_PREFIX = "afk-tf-state"

// The afk-developer custom role and the per-Run instance service account.
// The role id must track terraform's `${replace(project_name, "-", "_")}_developer`
// (project_name defaults to "afk"), same assumption GCP_VM_SERVICE_ACCOUNT makes.
export const GCP_DEVELOPER_ROLE = "afk_developer"
export const GCP_VM_SERVICE_ACCOUNT = "afk-vm"

// IAP brokers the SSH tunnel; this is the env var the startup-script exports so
// the CLI-owned entrypoint can self-delete the instance on exit.
export const GCP_BACKEND_ENV = "AFK_BACKEND"

// ---------- Azure Backend ----------
//
// Azure VM tags are the Azure Backend's truth source — the analogue of the
// `afk:*` EC2 tags. Tag *names* may not contain `<>%&\?/`, so the dash
// convention of GCP is kept; tag *values* hold up to 256 arbitrary chars, so
// unlike GCE labels the Owner and the ref are stored verbatim.
export const AZURE_TAG_OWNER = "afk-owner"
export const AZURE_TAG_SUBMITTED_BY = "afk-submitted-by"
export const AZURE_TAG_RUN_ID = "afk-run-id"
export const AZURE_TAG_BRANCH = "afk-branch"
export const AZURE_TAG_SHA = "afk-sha"
export const AZURE_TAG_MANAGED = "afk-managed"
export const AZURE_TAG_REPO = "afk-repo"
export const AZURE_TAG_TIMEOUT_HOURS = "afk-timeout-hours"
export const AZURE_TAG_STARTED_AT = "afk-started-at"
// Marks a Run launched with `--retain`: its VM deallocates (not deletes) on
// exit and is resumable via `afk attach` until the sweeper Function reaps it.
export const AZURE_TAG_RETAIN = "afk-retain"
// Azure records no "last stopped" time on a VM, so a retained Run's VM stamps
// it on itself just before it deallocates; the retention window runs from it.
export const AZURE_TAG_STOPPED_AT = "afk-stopped-at"
export const AZURE_TAG_GOLDEN = "afk-golden"
export const AZURE_TAG_GOLDEN_VERSION = "afk-golden-version"
// A managed image records no creation time of its own, so the build stamps one.
export const AZURE_TAG_BUILT_AT = "afk-built-at"
// Azure tags hold strings ≤256 chars, enough for the pre-pulled image list as
// JSON — the analogue of the AWS `afk:cached-images` tag.
export const AZURE_TAG_CACHED_IMAGES = "afk-cached-images"
export const AZURE_TAG_VALUE_MAX = 256

export const AZURE_DEFAULT_LOCATION = "westeurope"
export const AZURE_DEFAULT_RESOURCE_GROUP = "afk"
export const AZURE_DEFAULT_VM_SIZE = "Standard_D4s_v5"
export const AZURE_DEFAULT_ALLOWED_VM_SIZES = [
  "Standard_D2s_v5",
  "Standard_D4s_v5",
  "Standard_D8s_v5",
  "Standard_D16s_v5",
  "Standard_E4s_v5",
] as const

// Names the Terraform module gives by convention inside the resource group, so
// the CLI derives them rather than reading Terraform outputs.
export const AZURE_VNET_NAME = "afk-vnet"
export const AZURE_RUN_IDENTITY = "afk-vm"
export const AZURE_BASTION_NAME = "afk-bastion"
// The admin account baked into every VM. Nobody logs in as it — attach goes
// through Microsoft Entra ID — but Azure refuses a Linux VM without one.
export const AZURE_ADMIN_USERNAME = "afk"

// Storage account / ACR / Key Vault names are global across Azure, so each is
// `afk` + a hash of (subscription, resource group): deterministic, so every
// developer of the project derives the same names without a Terraform read.
export const AZURE_NAME_SUFFIX_LENGTH = 12

// Key Vault secret names allow only [0-9a-zA-Z-], so the SSM
// `/afk/secrets/<n>` path collapses to `afk-secret-<n>`, as on GCP.
export const AZURE_SECRET_PREFIX = "afk-secret"
// Table Storage table holding the run index (the DynamoDB `afk-runs` analogue).
export const AZURE_RUNS_TABLE = "afkruns"
// Blob containers: Session Artifacts, and the per-service log objects a Run
// ships while it is alive (Azure has no Docker log driver of its own).
export const AZURE_ARTIFACTS_CONTAINER = "afk-artifacts"
export const AZURE_LOGS_CONTAINER = "afk-logs"
export const AZURE_STATE_CONTAINER = "tfstate"
// Seconds between two uploads of a live Run's log files.
export const AZURE_LOG_SHIP_INTERVAL_SECONDS = 5
// Grace past the Run timeout before the VM's own backstop timer reclaims it,
// so the workload's `timeout` fires first and its exit code is recorded.
export const AZURE_BACKSTOP_GRACE_SECONDS = 600
