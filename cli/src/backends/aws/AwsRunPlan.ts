import { Either } from "effect"
import type { Tag as Ec2Tag } from "../../adapters/aws/Ec2.ts"
import type { AfkConfig, EnvEntry } from "../../schema/Config.ts"
import type { Run, RunStatus } from "../../schema/Run.ts"
import type {
  PreparedRun,
  PreRunContext,
  RunStarted,
  StartInput,
} from "../../services/backend/Compute.ts"
import { UserError } from "../../infra/Errors.ts"
import { assembleRunPlan } from "../../services/RunPlan.ts"
import { buildUserData, userDataOverLimit } from "../../services/UserData.ts"
import { collectionBases } from "../../services/SessionArtifact.ts"
import { retainedUntilIso } from "../../services/retention.ts"
import { anonymousOwnerWarning, resolveOwner } from "./OwnerId.ts"
import {
  artifactsBucketPrefix,
  DEFAULT_INSTANCE_TYPE,
  DEFAULT_MAIN_SERVICE,
  DEFAULT_REGION,
  logGroupPrefix,
  runsTableName,
  ssmSecretPrefix,
  SESSION_ARTIFACT_MAX_BYTES,
  TAG_BRANCH,
  TAG_MANAGED,
  TAG_OWNER,
  TAG_SUBMITTED_BY,
  TAG_REPO,
  TAG_RETAIN,
  TAG_RUN_ID,
  TAG_SHA,
  TAG_STARTED_AT,
  TAG_TIMEOUT_HOURS,
} from "../../constants.ts"

// ---------------------------------------------------------------------------
// Functional core for the AWS Backend: pure, no I/O, no clock, no randomness.
// The shell (`AwsCompute`) gathers effectful inputs (config, STS identity,
// Golden Image, compose file, network placement), injects the non-deterministic
// seeds (`runId`, `startedAt`), and translates the returned data — `Either` for
// validation failures, `warnings` for non-fatal findings — into the Effect
// channel. Everything here is testable with plain assertions, no Layer.
// ---------------------------------------------------------------------------

const mapEc2State = (s: string): RunStatus => {
  switch (s) {
    case "pending":
      return "PROVISIONING"
    case "running":
      return "RUNNING"
    case "shutting-down":
    case "stopping":
      return "STOPPING"
    case "stopped":
    case "terminated":
    default:
      return "STOPPED"
  }
}

const tagsToMap = (tags: ReadonlyArray<Ec2Tag>): Record<string, string> =>
  Object.fromEntries(tags.map((t) => [t.key, t.value]))

/**
 * The only timestamp DescribeInstances gives for *when* an instance stopped is
 * the parenthesised time in its StateTransitionReason
 * (`"User initiated (2026-06-28 14:00:00 GMT)"`). Parse it best-effort; an
 * unparseable or absent reason just yields no retention window (display-only —
 * the sweeper Lambda is the authoritative reaper).
 */
const parseStopTimeIso = (reason: string | undefined): string | undefined => {
  const m = reason?.match(/\(([^)]+)\)/)
  if (!m) return undefined
  const t = Date.parse(m[1]!)
  return Number.isNaN(t) ? undefined : new Date(t).toISOString()
}

export const ec2InstanceToRun = (
  i: {
    instanceId: string
    state: string
    instanceType: string
    launchTime?: string
    imageId: string
    spotInstanceRequestId?: string
    stateReason?: string
    stateTransitionReason?: string
    tags: ReadonlyArray<Ec2Tag>
  },
  retentionDays: number,
): Run | null => {
  const m = tagsToMap(i.tags)
  const runId = m[TAG_RUN_ID]
  const owner = m[TAG_OWNER]
  if (!runId || !owner) return null
  const submittedBy = m[TAG_SUBMITTED_BY]
  const spot = Boolean(i.spotInstanceRequestId)
  const startedAt = m[TAG_STARTED_AT] ?? i.launchTime

  // A genuinely *stopped* (not terminated) instance tagged afk:retain is a
  // retained Run: resumable via `afk attach` until its window closes. Both
  // stopped and terminated map to STOPPED status, so the tag + native state
  // are what distinguish a retained Run from a reclaimed one.
  const isRetained = i.state === "stopped" && m[TAG_RETAIN] === "true"
  const stoppedAt = isRetained
    ? parseStopTimeIso(i.stateTransitionReason)
    : undefined
  const retainedUntil =
    isRetained && stoppedAt
      ? retainedUntilIso(stoppedAt, retentionDays)
      : undefined

  return {
    runId: runId as Run["runId"],
    resourceId: i.instanceId,
    status: mapEc2State(i.state),
    backend: "aws",
    owner,
    ...(submittedBy !== undefined ? { submittedBy } : {}),
    branch: m[TAG_BRANCH] ?? "",
    sha: m[TAG_SHA] ?? "",
    image: i.imageId,
    backendDetails: {
      instanceType: i.instanceType,
      spot: String(spot),
    },
    startedAt,
    stoppedAt,
    stopReason: i.stateReason,
    ...(retainedUntil ? { retainedUntil } : {}),
  }
}

/**
 * Provider-specific launch description, carried opaquely in
 * `PreparedRun.backendPlan` (a `Record<string, unknown>`). Declared as a closed
 * `type` rather than an `interface` so it is assignable to that record without a
 * cast — an interface could be augmented via declaration merging, so TS refuses
 * the assignment; a type alias is closed and assigns directly.
 */
export type AwsBackendPlan = {
  readonly region: string
  readonly accountId: string
  readonly amiId: string
  readonly instanceType: string
  readonly spot: boolean
  /** Retain the instance (stop, not terminate) on exit for post-mortem attach. */
  readonly retain: boolean
  /** What the instance's `shutdown -h` does: `stop` when retained, else `terminate`. */
  readonly shutdownBehavior: "stop" | "terminate"
  /**
   * The subnets `launch` picks from. One alone when a pre-run hook was told
   * the Run's subnet: the hook may have put its own resources beside it, so
   * nothing — a capacity retry in another AZ included — may move the Run.
   */
  readonly subnetIds: ReadonlyArray<string>
  readonly securityGroupId: string
  readonly tags: ReadonlyArray<Ec2Tag>
  readonly userData: string
  readonly imageWasSkipped: boolean
  readonly startedAt: string
  /** Root EBS size (GiB) to launch with; absent ⇒ the Golden AMI's own size. */
  readonly rootVolumeSizeGb: number | undefined
}

export interface PlanAwsRunInput {
  readonly config: AfkConfig
  readonly envEntries: ReadonlyArray<EnvEntry>
  readonly sourceRepoName: string
  readonly identity: { readonly Account: string; readonly UserId: string }
  readonly latestGoldenId: string
  /** Raw `afk.compose.yml`, pre-read by the shell; absent when none. */
  readonly composeContent: string | undefined
  readonly input: StartInput
  /** Injected by the shell — keeps the core deterministic. */
  readonly runId: string
  readonly startedAt: string
}

/**
 * The Run Plan minus the bits the shell must still fetch (network placement)
 * and act on (warnings, ensuring the log group). `region` and `logChannel` are
 * surfaced so the shell can drive those effects without re-deriving them.
 */
export interface AwsRunCore {
  readonly region: string
  /** `backendOverrides.subnetId`: the subnet a pre-run hook was given. */
  readonly pinnedSubnetId: string | undefined
  readonly warnings: ReadonlyArray<string>
  readonly preparedBase: Omit<PreparedRun, "backendPlan">
  readonly backendPlanBase: Omit<
    AwsBackendPlan,
    "subnetIds" | "securityGroupId"
  >
}

/** Resolve a StartInput into the AWS Run Plan core, or a UserError describing
 *  why it cannot launch. Pure. */
export const planAwsRun = (
  i: PlanAwsRunInput,
): Either.Either<AwsRunCore, UserError> => {
  const { config, identity, input } = i
  const region = config.aws?.region ?? DEFAULT_REGION
  const prefix = config.aws?.resourcePrefix

  const instanceTypeOverride =
    typeof input.backendOverrides?.instanceType === "string"
      ? input.backendOverrides.instanceType
      : undefined
  const instanceType =
    instanceTypeOverride ??
    config.aws?.defaultInstanceType ??
    config.defaultInstanceType ??
    DEFAULT_INSTANCE_TYPE
  const whitelist =
    config.aws?.allowedInstanceTypes ?? config.allowedInstanceTypes
  if (whitelist && whitelist.length > 0 && !whitelist.includes(instanceType)) {
    return Either.left(
      new UserError({
        message: `Instance type '${instanceType}' is not in allowedInstanceTypes.`,
        hint: `Pick one of: ${whitelist.join(", ")}`,
      }),
    )
  }

  const mainService = config.mainService ?? DEFAULT_MAIN_SERVICE
  const built = input.built

  const assembled = assembleRunPlan({
    config,
    envEntries: i.envEntries,
    built,
    ref: input.ref,
    timeoutHours: input.timeoutHours,
    mainService,
    backend: "aws",
    composeContent: i.composeContent,
    runId: i.runId,
  })
  if (assembled.composeError) {
    return Either.left(new UserError({ message: assembled.composeError }))
  }
  const {
    timeoutHours,
    timeoutSeconds,
    env,
    secrets,
    composeContent,
    composeUsed,
  } = assembled

  const logGroup = `${logGroupPrefix(prefix)}/${i.sourceRepoName}`

  const userData = buildUserData({
    runId: i.runId,
    region,
    accountId: identity.Account,
    repoName: i.sourceRepoName,
    mainService,
    image: built.image,
    command: input.command,
    timeoutSeconds,
    env,
    // UserData still expects {name, ssmName} for back-compat with the AWS
    // entrypoint which dereferences via the VM's instance profile.
    secrets: secrets.map((s) => ({
      name: s.name,
      ssmName: `${ssmSecretPrefix(prefix)}/${s.secretName}`,
    })),
    compose: composeContent,
    sessionArtifactBases: collectionBases(config.sessionArtifacts ?? []),
    sessionArtifactBucket: `${artifactsBucketPrefix(prefix)}-${identity.Account}-${region}`,
    sessionArtifactMaxBytes: SESSION_ARTIFACT_MAX_BYTES,
    // Same derivation AwsRunHistory uses to read the table, so the VM that
    // writes the row and the CLI that reads it cannot drift apart.
    runsTable: runsTableName(prefix),
    logGroupPrefix: logGroupPrefix(prefix),
  })

  // Spot is the default (cheaper); on-demand is opt-in. Retention couples to
  // capacity: only On-Demand can be stopped without losing its disk, so
  // `--retain` requires On-Demand. We auto-upgrade a would-be Spot Run that asks
  // to retain, but reject an *explicit* `--spot --retain` as the documented hard
  // error (CONTEXT.md "Retention").
  const explicitSpot =
    input.backendOverrides?.spot === true ||
    input.backendOverrides?.spot === "true"
  const explicitOnDemand =
    input.backendOverrides?.onDemand === true ||
    input.backendOverrides?.onDemand === "true"
  const retain = input.retain === true
  if (retain && explicitSpot) {
    return Either.left(
      new UserError({
        message: "--retain cannot be combined with --spot.",
        hint: "Spot capacity cannot be stopped without losing its disk, so a Spot Run can never be retained. Drop --spot (it implies On-Demand).",
      }),
    )
  }
  const onDemand = explicitOnDemand || retain
  const spot = !onDemand

  const owner = resolveOwner(identity.UserId)
  const submittedBy = input.submittedBy ?? owner.id

  const tags: ReadonlyArray<Ec2Tag> = [
    { key: TAG_OWNER, value: owner.id },
    { key: TAG_SUBMITTED_BY, value: submittedBy },
    { key: TAG_RUN_ID, value: i.runId },
    { key: TAG_BRANCH, value: built.branch },
    { key: TAG_SHA, value: built.sha },
    { key: TAG_MANAGED, value: "true" },
    { key: TAG_REPO, value: i.sourceRepoName },
    { key: TAG_TIMEOUT_HOURS, value: String(timeoutHours) },
    { key: TAG_STARTED_AT, value: i.startedAt },
    ...(retain ? [{ key: TAG_RETAIN, value: "true" }] : []),
    { key: "Name", value: `afk-${i.sourceRepoName}-${i.runId.slice(0, 8)}` },
  ]

  return Either.right({
    region,
    pinnedSubnetId:
      typeof input.backendOverrides?.subnetId === "string"
        ? input.backendOverrides.subnetId
        : undefined,
    warnings: owner.anonymous
      ? [...assembled.warnings, anonymousOwnerWarning(identity.UserId)]
      : assembled.warnings,
    preparedBase: {
      runId: i.runId,
      command: input.command,
      image: built.image,
      branch: built.branch,
      sha: built.sha,
      composeUsed,
      mainService,
      timeoutHours,
      timeoutSeconds,
      owner: owner.id,
      submittedBy,
      repoName: i.sourceRepoName,
      env,
      secrets,
      logChannel: logGroup,
    },
    backendPlanBase: {
      region,
      accountId: identity.Account,
      amiId: i.latestGoldenId,
      instanceType,
      spot,
      retain,
      shutdownBehavior: retain ? "stop" : "terminate",
      tags,
      userData,
      imageWasSkipped: built.skipped,
      startedAt: i.startedAt,
      rootVolumeSizeGb: config.aws?.rootVolumeSizeGb,
    },
  })
}

/** Attach the fetched network placement to a core, producing the final
 *  PreparedRun the shell returns — or a UserError when the core is pinned to a
 *  subnet the placement does not offer, or its boot script cannot fit in
 *  user-data. A plan that cannot launch is refused here, before a pre-run hook
 *  has run, and as a UserError so the Scheduler does not retry it. Pure. */
export const finalizeAwsPlan = (
  core: AwsRunCore,
  placement: {
    readonly subnetIds: ReadonlyArray<string>
    readonly securityGroupId: string
  },
): Either.Either<PreparedRun, UserError> => {
  const pinned = core.pinnedSubnetId
  if (pinned !== undefined && !placement.subnetIds.includes(pinned)) {
    return Either.left(
      new UserError({
        message: `Subnet '${pinned}' is not one afk launches Runs into.`,
        hint: `Pick one of: ${placement.subnetIds.join(", ")}`,
      }),
    )
  }
  const tooLarge = userDataOverLimit(core.backendPlanBase.userData)
  if (tooLarge !== undefined) {
    return Either.left(
      new UserError({
        message: tooLarge,
        hint: "The Run's command, compose file and environment — a pre-run hook's outputs included — all travel in it: run a committed script instead of an inline command, or trim afk.compose.yml.",
      }),
    )
  }
  const backendPlan: AwsBackendPlan = {
    ...core.backendPlanBase,
    subnetIds: pinned !== undefined ? [pinned] : placement.subnetIds,
    securityGroupId: placement.securityGroupId,
  }
  return Either.right({ ...core.preparedBase, backendPlan })
}

/** One subnet out of a placement's, by a random draw in [0, 1) the shell
 *  supplies. Pure. */
export const pickSubnet = (
  subnetIds: ReadonlyArray<string>,
  draw: number,
): string => subnetIds[Math.floor(draw * subnetIds.length)]!

/**
 * What a pre-run hook learns on AWS: where the Run VM will go, so a project
 * can place its own resources beside it. The subnet comes back as an override
 * too, which is what makes the Run land where the hook was told. Pure.
 */
export const awsPreRunContext = (where: {
  readonly region: string
  readonly accountId: string
  readonly subnetId: string
  readonly securityGroupId: string
}): PreRunContext => ({
  env: {
    AFK_AWS_REGION: where.region,
    AFK_AWS_ACCOUNT_ID: where.accountId,
    AFK_AWS_SUBNET_ID: where.subnetId,
    AFK_AWS_SECURITY_GROUP_ID: where.securityGroupId,
  },
  backendOverrides: { subnetId: where.subnetId },
})

/** The neutral RunStarted a launched instance maps to. Pure. */
export const toRunStarted = (
  plan: PreparedRun,
  aws: AwsBackendPlan,
  instanceId: string,
): RunStarted => ({
  runId: plan.runId,
  resourceId: instanceId,
  image: plan.image,
  branch: plan.branch,
  sha: plan.sha,
  composeUsed: plan.composeUsed,
  backendDetails: {
    instanceType: aws.instanceType,
    spot: String(aws.spot),
    instanceId,
  },
  logChannel: plan.logChannel,
})
