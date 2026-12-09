import { Schema } from "effect"

/**
 * AWS-specific config block. Read only when `backend == "aws"`.
 */
export const AwsBackendConfig = Schema.Struct({
  region: Schema.optional(Schema.String),
  defaultInstanceType: Schema.optional(Schema.String),
  allowedInstanceTypes: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Images pre-pulled into the Golden AMI by `afk golden build`. AWS-only.
   * On Cloudflare, see `cloudflare.cachedImages`.
   */
  cachedImages: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Overrides the literal `afk` prefix in every AWS resource NAME afk
   * builds/looks-up (instance profile, DynamoDB table, S3 artifacts bucket, SSM
   * secret path, CloudWatch log group, ECR repo, developer role/policy). Absent
   * ⇒ "afk" (historical behavior). Lets afk run inside an account with a
   * different naming scheme (e.g. CDA). Does NOT affect the `afk:*` tag keys.
   */
  resourcePrefix: Schema.optional(Schema.String),
  /**
   * Explicit subnets a Run/golden-builder VM launches into. When set together
   * with `securityGroupId`, afk skips VPC/subnet discovery and uses these
   * verbatim — for running inside an existing (e.g. CDA-managed) private VPC.
   * Absent ⇒ discover all subnets of the `afk-vpc` tagged VPC (historical).
   */
  subnetIds: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Explicit security group for Run/golden-builder VMs. Paired with
   * `subnetIds` to bypass network discovery. Absent ⇒ look up the
   * `afk-runs-sg` security group in the discovered VPC (historical).
   */
  securityGroupId: Schema.optional(Schema.String),
  /**
   * Root EBS volume size (GiB) for Run and golden-builder VMs. The Golden AMI
   * inherits Amazon Linux's 8 GiB root, which a substantial agent image plus a
   * cloned workspace, its dependencies and a database sidecar's data fill —
   * ENOSPC mid-Run. Absent ⇒ the AMI's own size (historical behavior).
   */
  rootVolumeSizeGb: Schema.optional(Schema.Number),
})
export type AwsBackendConfig = typeof AwsBackendConfig.Type

/**
 * A custom Cloudflare Containers instance size: exact vCPU / memory / disk
 * instead of a named tier. Rendered by `afk provision` into wrangler.toml's
 * `instance_type` inline table (CF caps: 1–4 vCPU, ≤12 GiB memory, ≤20 GB
 * disk, ≥3 GiB memory per vCPU — enforced by Cloudflare at deploy time).
 */
export const CloudflareInstanceSpec = Schema.Struct({
  vcpu: Schema.Positive,
  memoryMib: Schema.Positive,
  diskMb: Schema.optional(Schema.Positive),
})
export type CloudflareInstanceSpec = typeof CloudflareInstanceSpec.Type

/** Human/one-line label for a tier value that may be a custom spec. */
export const cloudflareInstanceTierLabel = (
  tier: string | CloudflareInstanceSpec,
): string =>
  typeof tier === "string"
    ? tier
    : `custom(${tier.vcpu}vcpu/${tier.memoryMib}MiB${
        tier.diskMb !== undefined ? `/${tier.diskMb}MB` : ""
      })`

/**
 * Cloudflare-specific config block. Read only when `backend == "cloudflare"`.
 */
export const CloudflareBackendConfig = Schema.Struct({
  accountId: Schema.optional(Schema.String),
  workerName: Schema.optional(Schema.String),
  /**
   * HTTPS URL of the deployed launcher Worker (workers.dev or custom hostname).
   * Set after `wrangler deploy` — the CF Compute layer reads every operation's
   * target from here.
   */
  workerUrl: Schema.optional(Schema.String),
  /** Smart placement (auto) or a regional pin like "weur", "wnam", "enam". */
  placement: Schema.optional(Schema.String),
  /** Container instance size: a named tier (lite | basic | standard-1 …
   * standard-4) or a custom {vcpu, memoryMib, diskMb} spec. Deploy-time on CF:
   * `afk provision` writes it into wrangler.toml's `instance_type`, so changing
   * it requires a re-provision. */
  defaultInstanceTier: Schema.optional(
    Schema.Union(Schema.String, CloudflareInstanceSpec),
  ),
  /**
   * Images pre-pulled into the CF Golden Container image by `afk golden build`.
   */
  cachedImages: Schema.optional(Schema.Array(Schema.String)),
})
export type CloudflareBackendConfig = typeof CloudflareBackendConfig.Type

/**
 * Local-specific config block. Read only when `backend == "local"`.
 *
 * The Local Backend is fully self-contained — it makes no cloud calls — so the
 * only thing it needs from config is the list of sidecar images to bake into
 * the local Golden Image (the `docker:dind-rootless` boot artifact). Everything
 * else (gitUrl, mainService, timeout) comes from the Backend-neutral top level.
 */
export const LocalBackendConfig = Schema.Struct({
  /** Images pre-pulled into the local Golden Image by `afk golden build`. */
  cachedImages: Schema.optional(Schema.Array(Schema.String)),
})
export type LocalBackendConfig = typeof LocalBackendConfig.Type

/**
 * Legacy block from the very first config schema. Still parsed for backwards
 * compatibility but the value should migrate into `aws.cachedImages`.
 */
export const LegacyGoldenConfig = Schema.Struct({
  cachedImages: Schema.optional(Schema.Array(Schema.String)),
})
export type LegacyGoldenConfig = typeof LegacyGoldenConfig.Type

/**
 * GCP-specific config block. Read only when `backend == "gcp"`.
 */
export const GcpBackendConfig = Schema.Struct({
  projectId: Schema.optional(Schema.String),
  region: Schema.optional(Schema.String),
  zone: Schema.optional(Schema.String),
  defaultMachineType: Schema.optional(Schema.String),
  allowedMachineTypes: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Boot disk size (GB) for Run VMs. A Run inherits the Golden Image's disk
   * size, sized for Docker and the pre-pulled sidecars, which an agent image
   * plus a cloned workspace and its build outputs fill — ENOSPC mid-Run.
   * Absent ⇒ the image's own size (historical behavior).
   */
  bootDiskSizeGb: Schema.optional(Schema.Number),
  /** Images pre-pulled into the GCE Golden custom image by `afk golden build`. */
  cachedImages: Schema.optional(Schema.Array(Schema.String)),
})
export type GcpBackendConfig = typeof GcpBackendConfig.Type

/**
 * Azure-specific config block. Read only when `backend == "azure"`.
 */
export const AzureBackendConfig = Schema.Struct({
  /** Subscription every Azure call targets. Absent ⇒ `az account show`. */
  subscriptionId: Schema.optional(Schema.String),
  /** Location (region) of the resource group and every Run VM. */
  location: Schema.optional(Schema.String),
  /** The resource group the Terraform module creates and Runs live in. */
  resourceGroup: Schema.optional(Schema.String),
  defaultVmSize: Schema.optional(Schema.String),
  allowedVmSizes: Schema.optional(Schema.Array(Schema.String)),
  /**
   * OS disk size (GB) for Run VMs. Absent ⇒ the Golden Image's own size, which
   * an agent image plus a cloned workspace can fill (as on AWS/GCP).
   */
  osDiskSizeGb: Schema.optional(Schema.Number),
  /** Images pre-pulled into the Azure Golden managed image by `afk golden build`. */
  cachedImages: Schema.optional(Schema.Array(Schema.String)),
})
export type AzureBackendConfig = typeof AzureBackendConfig.Type

/**
 * Project code afk runs around a Run. Backend-neutral: a hook is the
 * project's, and runs on the launching machine whatever the Backend.
 */
export const HooksConfig = Schema.Struct({
  /**
   * [[pre-run-hook|Pre-run Hook]]: an executable, relative to the project
   * root, that afk runs just before it launches each Run. Its `KEY=value`
   * stdout lines join the Run's environment. Absent ⇒ no hook.
   */
  preRun: Schema.optional(Schema.String),
})
export type HooksConfig = typeof HooksConfig.Type

export const BackendName = Schema.Literal(
  "aws",
  "cloudflare",
  "local",
  "gcp",
  "azure",
)
export type BackendName = typeof BackendName.Type

export const AfkConfig = Schema.Struct({
  backend: Schema.optional(BackendName),
  gitUrl: Schema.String,
  mainService: Schema.optional(Schema.String),
  defaultTimeoutHours: Schema.optional(Schema.Number),

  /**
   * Days a finished Run's compute primitive is retained — left stopped but
   * preserved so `afk attach` can resume it for post-mortem inspection — before
   * it is reclaimed. Honoured by the Local Backend only (cloud Backends
   * self-reclaim on exit), so it lives at the neutral top level rather than in a
   * Backend block. Absent ⇒ DEFAULT_RETENTION_DAYS.
   */
  retentionDays: Schema.optional(Schema.Number),

  /**
   * Retain every Run this project launches, as if `--retain` were passed to
   * `afk run` and `afk session`; `--no-retain` opts a single Run out. A project
   * default because post-mortem inspection is a team's working habit, not a
   * per-launch whim. Cloud Backends: implies On-Demand, and fails on Cloudflare
   * (which cannot retain) just as the flag does.
   */
  retain: Schema.optional(Schema.Boolean),

  /**
   * Session Artifacts (see CONTEXT.md): container-side path globs, resolved
   * inside the main service only, that afk collects at graceful Run end and
   * stores for later `afk session-artifact <run-id>` retrieval. Backend-neutral
   * (the artifact is the agent's, and the main service is a neutral concept), so
   * it lives at the top level rather than in a Backend block. Opt-in: absent or
   * empty means nothing is collected.
   */
  sessionArtifacts: Schema.optional(Schema.Array(Schema.String)),

  hooks: Schema.optional(HooksConfig),

  /**
   * Default instance type / tier picked when the dev passes no `--instance-type`
   * override. The value space is Backend-specific (EC2 type names on AWS, CF
   * instance tier names on Cloudflare). For backwards compatibility this also
   * accepts the legacy AWS-only field that was previously at the top level.
   */
  defaultInstanceType: Schema.optional(Schema.String),
  allowedInstanceTypes: Schema.optional(Schema.Array(Schema.String)),

  golden: Schema.optional(LegacyGoldenConfig), // backwards compat — migrate to aws.cachedImages
  aws: Schema.optional(AwsBackendConfig),
  cloudflare: Schema.optional(CloudflareBackendConfig),
  local: Schema.optional(LocalBackendConfig),
  gcp: Schema.optional(GcpBackendConfig),
  azure: Schema.optional(AzureBackendConfig),
})
export type AfkConfig = typeof AfkConfig.Type

export const EnvEntry = Schema.Union(
  Schema.Struct({
    kind: Schema.Literal("plain"),
    name: Schema.String,
    value: Schema.String,
  }),
  Schema.Struct({
    /**
     * A Backend-resolved secret reference. The `.afk.env` syntax is
     * `secret:<name>` (the canonical form) or `ssm:<path>` (the legacy AWS-only
     * form, still parsed). The Backend's SecretStore implementation knows how
     * to dereference the name at Run time.
     */
    kind: Schema.Literal("secret"),
    name: Schema.String,
    /** Canonical secret name (no prefix). */
    secretName: Schema.String,
  }),
)
export type EnvEntry = typeof EnvEntry.Type
