import { Context, Effect, Fiber, Layer, Logger, LogLevel } from "effect"
import { randomUUID } from "node:crypto"
import {
  Compute,
  type AttachOptions,
  type PreparedRun,
  type PreRunContext,
  type RunStarted,
  type StartInput,
} from "./backend/Compute.ts"
import { LogStore } from "./backend/LogStore.ts"
import { BuildService, type BuildOutput } from "./BuildService.ts"
import { ConfigService, type ResolvedConfig } from "./ConfigService.ts"
import {
  PreRunHook,
  hookEnv,
  parseHookOutput,
  selectPreRunHook,
  type PinnedPreRunHook,
  type PreRunHookSource,
} from "./PreRunHook.ts"
import type { EnvEntry } from "../schema/Config.ts"
import type { Run, RunStatus } from "../schema/Run.ts"
import {
  AwsError,
  CloudflareError,
  GcpError,
  AzureError,
  ConfigError,
  DockerError,
  GitError,
  HookError,
  UserError,
} from "../infra/Errors.ts"
import { DEFAULT_REGION } from "../constants.ts"

/**
 * What `afk schedule submit` fixes on an Entry besides its image, read from the
 * submitter's checkout. The parts travel together: a Run given one without
 * the others would mix the submitter's environment with the launcher's.
 */
export interface PinnedEnvironment {
  readonly envEntries: ReadonlyArray<EnvEntry>
  /** `afk.compose.yml` as submitted; undefined when the project had none. */
  readonly composeContent: string | undefined
  /**
   * The project's pre-run hook as submitted; undefined when it had none.
   * Required, like `composeContent`, so a caller that pins has to say: the
   * launching machine's own `hooks.preRun` never stands in for it.
   */
  readonly preRunHook: PinnedPreRunHook | undefined
}

/**
 * Public input to RunService — the subset of fields a CLI command resolves
 * from flags + config. Image-build details (image URI, sha, branch) are
 * filled in by RunService itself before calling Compute.
 */
export interface RunRequest {
  readonly command: ReadonlyArray<string>
  readonly ref?: string
  /**
   * Launch against an image that already exists in the registry instead of
   * building one (`afk run --image`). The caller vouches for it; see
   * `BuildService.adoptImage` for why a cache hit is not an equivalent.
   */
  readonly image?: string
  readonly timeoutHours?: number
  /**
   * Launch with what a submitter pinned rather than what this machine holds —
   * the [[scheduler|Scheduler]] passes an Entry's, so a scheduled Run gets the
   * submitter's credentials and the stack they submitted. Absent, the
   * launching machine's own `.afk.env` and `afk.compose.yml` are used, which
   * is what `afk run` wants.
   */
  readonly pinned?: PinnedEnvironment
  /** See `StartInput.submittedBy`. */
  readonly submittedBy?: string
  /** Retain the compute primitive past Run end for post-mortem `afk attach`
   *  (cloud On-Demand only; see StartInput.retain and CONTEXT.md "Retention").
   *  Absent ⇒ the project's `retain` setting in afk.config.json. */
  readonly retain?: boolean
  readonly backendOverrides?: Record<string, string | boolean | number>
  /** Launch without the project's pre-run hook (`--no-pre-run-hook`). */
  readonly skipPreRunHook?: boolean
}

/**
 * What a pre-run hook gave a Run, for the launch report. Names only: a hook's
 * values are the project's business, and some identify its resources.
 */
export interface PreRunHookReport {
  readonly path: string
  readonly addedEnv: ReadonlyArray<string>
}

/** A launched Run, plus what its pre-run hook added when one ran. */
export type LaunchedRun = RunStarted & {
  readonly preRunHook?: PreRunHookReport
}

const NO_CONTEXT: PreRunContext = { env: {}, backendOverrides: {} }

/**
 * Run lifecycle, abstracted across Backends.
 *
 * RunService is the orchestrator: it runs the cross-Backend pieces (image
 * build via BuildService, region/config resolution) and then delegates the
 * Backend-specific compute lifecycle to the active `Compute` layer.
 *
 * It exists so the CLI commands can depend on a single tag rather than
 * knowing about the Compute interface directly. Add cross-cutting concerns
 * (audit logging, retries, etc.) here, not in the Backend impls.
 */
export class RunService extends Context.Tag("RunService")<
  RunService,
  {
    readonly prepare: (
      input: RunRequest,
    ) => Effect.Effect<
      PreparedRun,
      | AwsError
      | CloudflareError
      | GcpError
      | AzureError
      | AzureError
      | UserError
      | DockerError
      | GitError
      | ConfigError
    >
    readonly launch: (
      plan: PreparedRun,
    ) => Effect.Effect<
      RunStarted,
      | AwsError
      | CloudflareError
      | GcpError
      | AzureError
      | UserError
      | ConfigError
    >
    /**
     * Prepare and launch a Run, running the project's pre-run hook in between
     * when it has one: Backend context, a validating `prepare` (so a Run afk
     * would refuse never runs the hook), the hook, `prepare` again with its
     * outputs, launch — all under one Run id.
     */
    readonly start: (
      input: RunRequest,
    ) => Effect.Effect<
      LaunchedRun,
      | AwsError
      | CloudflareError
      | GcpError
      | AzureError
      | AzureError
      | UserError
      | HookError
      | DockerError
      | GitError
      | ConfigError
    >
    /**
     * The pre-run hook `start` would run for this request, by path, once
     * checked that it can run; undefined when none would. `prepare` never runs
     * a hook, so `--dry-run` reports it from here.
     */
    readonly preRunHookFor: (
      input: RunRequest,
    ) => Effect.Effect<string | undefined, UserError | ConfigError>
    readonly listMine: (
      ownerUserId: string,
    ) => Effect.Effect<
      ReadonlyArray<Run>,
      | AwsError
      | CloudflareError
      | GcpError
      | AzureError
      | ConfigError
      | UserError
    >
    readonly listAll: Effect.Effect<
      ReadonlyArray<Run>,
      | AwsError
      | CloudflareError
      | GcpError
      | AzureError
      | ConfigError
      | UserError
    >
    readonly findByRunId: (
      runId: string,
    ) => Effect.Effect<
      Run,
      | AwsError
      | CloudflareError
      | GcpError
      | AzureError
      | UserError
      | ConfigError
    >
    readonly kill: (
      runId: string,
    ) => Effect.Effect<
      void,
      | AwsError
      | CloudflareError
      | GcpError
      | AzureError
      | UserError
      | ConfigError
    >
    readonly attach: (
      runId: string,
      opts: AttachOptions,
    ) => Effect.Effect<
      void,
      | AwsError
      | CloudflareError
      | GcpError
      | AzureError
      | UserError
      | ConfigError
    >
    /**
     * Block until the Run leaves PROVISIONING, returning its first settled
     * status (`RUNNING`, a terminal status, or `"GONE"` if it vanished). Prints
     * boot progress to stderr; the caller prints the resolution. `afk session`
     * uses it to auto-attach once the box is live; `streamUntilTerminated` uses
     * it before tailing.
     */
    readonly waitUntilRunning: (
      runId: string,
      label?: string,
    ) => Effect.Effect<RunStatus | "GONE">
    /**
     * Follow a Run's logs to the terminal until it stops, then return. Backend-
     * neutral: it waits for the Run to reach RUNNING, tails via the `LogStore`
     * seam, and stops the tail once `findByRunId` reports a terminal state.
     * Best-effort — transient errors are tolerated and it never fails; Ctrl-C
     * interrupts it as a clean detach. This is what `afk run --follow` calls
     * instead of branching on the Backend.
     */
    readonly streamUntilTerminated: (
      runId: string,
      repoName: string,
    ) => Effect.Effect<void>
    /** Identifier of the active Backend (`"aws"`, `"cloudflare"`, `"local"`, `"gcp"`). */
    readonly backendName: "aws" | "cloudflare" | "local" | "gcp" | "azure"
  }
>() {}

export const RunServiceLive = Layer.effect(
  RunService,
  Effect.gen(function* () {
    const compute = yield* Compute
    const build = yield* BuildService
    const cfg = yield* ConfigService
    const logs = yield* LogStore
    const hooks = yield* PreRunHook

    const isTerminal = (s: RunStatus): boolean =>
      s === "STOPPING" || s === "STOPPED"

    // Probe the Run's status, collapsing the two failure modes that matter to a
    // streamer: a not-found Run (UserError) means it's GONE; any other error is
    // TRANSIENT and worth retrying.
    const probeStatus = (
      runId: string,
    ): Effect.Effect<RunStatus | "GONE" | "TRANSIENT"> =>
      compute.findByRunId(runId).pipe(
        Effect.map((r): RunStatus | "GONE" | "TRANSIENT" => r.status),
        Effect.catchTag("UserError", () => Effect.succeed("GONE" as const)),
        Effect.catchAll(() => Effect.succeed("TRANSIENT" as const)),
      )

    const waitUntilRunning = (runId: string, label = "the Run") =>
      Effect.gen(function* () {
        yield* Effect.sync(() =>
          process.stderr.write(`waiting for ${label} to boot…`),
        )
        let status = yield* probeStatus(runId)
        // biome-ignore lint/plugin/noloops: time-gated poll — each pass depends on the previous probe plus a real sleep (code-style.md exception)
        while (status === "TRANSIENT" || status === "PROVISIONING") {
          yield* Effect.sync(() => process.stderr.write("."))
          yield* Effect.sleep("3 seconds")
          status = yield* probeStatus(runId)
        }
        // The loop exits only on a settled status — TS narrows TRANSIENT and
        // PROVISIONING out, so what remains is `RunStatus | "GONE"`.
        return status
      })

    const streamUntilTerminated = (runId: string, repoName: string) =>
      Effect.gen(function* () {
        const status = yield* waitUntilRunning(runId)
        if (status === "GONE" || isTerminal(status)) {
          yield* Effect.sync(() =>
            process.stderr.write(
              ` (${status === "GONE" ? "ended" : status.toLowerCase()})\n`,
            ),
          )
          return
        }
        yield* Effect.sync(() =>
          process.stderr.write(" ready, streaming logs (Ctrl-C to detach)\n"),
        )

        // Tail in a forked fiber so we can stop it the moment the Run goes
        // terminal. The LogStore tail kills its own subprocess on interruption.
        const tail = yield* Effect.fork(
          logs
            .tail({ runId, repoName, follow: true })
            .pipe(Effect.catchAll(() => Effect.void)),
        )

        let s: RunStatus | "GONE" | "TRANSIENT" = status
        // biome-ignore lint/plugin/noloops: time-gated poll — each pass depends on the previous probe plus a real sleep (code-style.md exception)
        while (!(s === "GONE" || (s !== "TRANSIENT" && isTerminal(s)))) {
          yield* Effect.sleep("6 seconds")
          s = yield* probeStatus(runId)
        }
        yield* Fiber.interrupt(tail)
      })

    const imageFor = (input: RunRequest, resolved: ResolvedConfig) =>
      input.image !== undefined
        ? build.adoptImage({ image: input.image, ref: input.ref })
        : build.build({
            region: resolved.config.aws?.region ?? DEFAULT_REGION,
            ref: input.ref,
          })

    const startInputFor = (
      input: RunRequest,
      resolved: ResolvedConfig,
      built: BuildOutput,
      runId: string,
    ): StartInput => ({
      runId,
      command: input.command,
      ref: input.ref,
      timeoutHours: input.timeoutHours,
      // The one fallback to this machine's environment, kept here rather
      // than in each Backend: four of them would be four chances to
      // silently hand a scheduled Run the launcher's credentials, or the
      // launcher's stack.
      envEntries: input.pinned?.envEntries ?? resolved.envEntries,
      composeContent:
        input.pinned !== undefined
          ? input.pinned.composeContent
          : resolved.composeContent,
      ...(input.submittedBy !== undefined
        ? { submittedBy: input.submittedBy }
        : {}),
      retain: input.retain ?? resolved.config.retain,
      backendOverrides: input.backendOverrides,
      built,
    })

    const hookFor = (
      input: RunRequest,
      resolved: ResolvedConfig,
    ): PreRunHookSource | undefined =>
      selectPreRunHook({
        pinned: input.pinned,
        configured: resolved.config.hooks?.preRun,
        projectRoot: resolved.projectRoot,
        skip: input.skipPreRunHook === true,
      })

    const prepare = (input: RunRequest) =>
      Effect.gen(function* () {
        const resolved = yield* cfg.load
        const built = yield* imageFor(input, resolved)
        return yield* compute.prepare(
          startInputFor(input, resolved, built, randomUUID()),
        )
      })

    const startWithHook = (
      hook: PreRunHookSource,
      base: StartInput,
      scheduled: boolean,
    ) =>
      Effect.gen(function* () {
        const context = compute.preRunContext
          ? yield* compute.preRunContext({ runId: base.runId })
          : NO_CONTEXT
        const placed: StartInput = {
          ...base,
          backendOverrides: {
            ...base.backendOverrides,
            ...context.backendOverrides,
          },
        }
        // Validation only: a Run afk would refuse must not get as far as the
        // hook, which may already be spending money. Its logged warnings
        // wait for the real `prepare` below, so they print once; Cloudflare
        // prints its own through Output, so there they still show twice.
        const validated = yield* compute
          .prepare(placed)
          .pipe(Logger.withMinimumLogLevel(LogLevel.Error))

        yield* Effect.sync(() =>
          process.stderr.write(
            `running pre-run hook ${hook.path} for Run ${base.runId}…\n`,
          ),
        )
        const stdout = yield* hooks.run({
          hook,
          env: hookEnv({
            runId: base.runId,
            repo: validated.repoName,
            backend: compute.backendName,
            // what the Run checks out: with --ref, not this checkout's branch
            branch: placed.ref ?? validated.branch,
            sha: validated.sha,
            timeoutHours: validated.timeoutHours,
            scheduled,
            backendEnv: context.env,
          }),
        })

        // From here the hook has run and may have created things afk will
        // never know about, so a failure must say whose they are.
        return yield* Effect.gen(function* () {
          const outputs = yield* parseHookOutput(
            hook.path,
            stdout,
            placed.envEntries.map((e) => e.name),
          )
          const plan = yield* compute.prepare({
            ...placed,
            envEntries: [
              ...placed.envEntries,
              ...outputs.map((o) => ({ kind: "plain" as const, ...o })),
            ],
          })
          const started = yield* compute.launch(plan)
          return {
            ...started,
            preRunHook: {
              path: hook.path,
              addedEnv: outputs.map((o) => o.name),
            },
          }
        }).pipe(
          Effect.tapError(() =>
            Effect.logWarning(
              `pre-run hook ${hook.path} ran for Run ${base.runId}, but the Run did not launch. ` +
                "afk deletes nothing a hook created: the project's own clean-up has to reclaim it.",
            ),
          ),
        )
      })

    const start = (
      input: RunRequest,
    ): Effect.Effect<
      LaunchedRun,
      | AwsError
      | CloudflareError
      | GcpError
      | AzureError
      | UserError
      | HookError
      | DockerError
      | GitError
      | ConfigError
    > =>
      Effect.gen(function* () {
        const resolved = yield* cfg.load
        const hook = hookFor(input, resolved)
        // Ahead of the build: a hook that cannot run is a cheap refusal.
        if (hook !== undefined) yield* hooks.check(hook)
        const built = yield* imageFor(input, resolved)
        const base = startInputFor(input, resolved, built, randomUUID())
        if (hook === undefined) {
          const plan = yield* compute.prepare(base)
          return yield* compute.launch(plan)
        }
        // Only the Scheduler pins an environment, so a pinned Run is a
        // scheduled one.
        return yield* startWithHook(hook, base, input.pinned !== undefined)
      })

    const preRunHookFor = (input: RunRequest) =>
      Effect.gen(function* () {
        const hook = hookFor(input, yield* cfg.load)
        if (hook === undefined) return undefined
        yield* hooks.check(hook)
        return hook.path
      })

    return RunService.of({
      backendName: compute.backendName,
      prepare,
      launch: compute.launch,
      start,
      preRunHookFor,
      listMine: compute.listMine,
      listAll: compute.listAll,
      findByRunId: compute.findByRunId,
      kill: compute.kill,
      attach: compute.attach,
      waitUntilRunning,
      streamUntilTerminated,
    })
  }),
)

// Re-export types for commands that import them.
export type {
  PreparedRun,
  RunStarted,
  AttachOptions,
} from "./backend/Compute.ts"
