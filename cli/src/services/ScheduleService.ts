import { Context, Effect, Either, Layer, Schema } from "effect"
import { parse as parseYaml } from "yaml"
import { Git } from "../adapters/Git.ts"
import { BuildService } from "./BuildService.ts"
import { ConfigService } from "./ConfigService.ts"
import { Compute } from "./backend/Compute.ts"
import {
  ScheduleStore,
  type CancelResult,
  type StoredEntry,
} from "./backend/ScheduleStore.ts"
import { SecretStore } from "./backend/SecretStore.ts"
import { ScheduleFile, type StoredEnv } from "../schema/Schedule.ts"
import { firstDueAt, parseTrigger, validateEntries } from "./Triggers.ts"
import { resolveScheduleEnv } from "./ScheduleEnv.ts"
import { lintCompose } from "./Compose.ts"
import { readHookToPin } from "./PreRunHook.ts"
import {
  AwsError,
  CloudflareError,
  ConfigError,
  DockerError,
  GcpError,
  AzureError,
  GitError,
  UserError,
} from "../infra/Errors.ts"
import {
  COMPOSE_FILE,
  DEFAULT_MAIN_SERVICE,
  DEFAULT_REGION,
  DEFAULT_TIMEOUT_HOURS,
  ENV_FILE,
} from "../constants.ts"

export interface SubmitReport {
  readonly scheduleId: string
  readonly image: string
  readonly imageSkipped: boolean
  /**
   * What every Entry was pinned with — identical across them, so it is
   * reported once. References by name; no value is ever carried here.
   */
  readonly env: StoredEnv
  /** Whether an `afk.compose.yml` was pinned; the file itself is not echoed. */
  readonly composePinned: boolean
  /** The pre-run hook pinned on every Entry, by path; undefined when none. */
  readonly preRunHookPinned: string | undefined
  readonly entries: ReadonlyArray<StoredEntry>
  /** Entries left as they stood because their Run was already in flight. */
  readonly preserved: ReadonlyArray<string>
  readonly removed: number
}

type SubmitError =
  | UserError
  | AwsError
  | CloudflareError
  | GcpError
  | AzureError
  | AzureError
  | DockerError
  | GitError
  | ConfigError

/**
 * The developer's side of a [[Schedule]]: submitting one, reading it back,
 * withdrawing it. The tick is the other side and lives in `Scheduler`.
 *
 * Submit is where every refusal belongs. It runs five gates cheapest-first so
 * a typo never costs a ten-minute build, and so an expired session — or a
 * Schedule id that is already a colleague's — is found before any row is
 * written.
 */
export class ScheduleService extends Context.Tag("ScheduleService")<
  ScheduleService,
  {
    readonly submit: (input: {
      readonly content: string
      readonly source: string
    }) => Effect.Effect<SubmitReport, SubmitError>
    readonly list: (
      scheduleId?: string,
    ) => Effect.Effect<ReadonlyArray<StoredEntry>, SubmitError>
    readonly cancel: (
      scheduleId: string,
    ) => Effect.Effect<CancelResult, SubmitError>
  }
>() {}

export const ScheduleServiceLive = Layer.effect(
  ScheduleService,
  Effect.gen(function* () {
    const git = yield* Git
    const build = yield* BuildService
    const cfg = yield* ConfigService
    const compute = yield* Compute
    const store = yield* ScheduleStore
    const secrets = yield* SecretStore

    return ScheduleService.of({
      submit: ({ content, source }) =>
        Effect.gen(function* () {
          // Read the clock once and inject it: every gate and every Entry's
          // first occurrence is resolved against the same instant.
          const submittedAt = new Date()

          // (a) Schema + graph. Nothing is built and nothing is written until
          // the whole file is sound, and every problem is reported at once.
          const raw = yield* Effect.try({
            try: () => parseYaml(content) as unknown,
            catch: (cause) =>
              new UserError({
                message: `${source} is not valid YAML: ${String(cause)}`,
              }),
          })
          const file = yield* Schema.decodeUnknown(ScheduleFile)(raw).pipe(
            Effect.mapError(
              (e) =>
                new UserError({
                  message: `${source} is not a Schedule: ${String(e)}`,
                  hint: "A Schedule is `schedule: <id>` plus `entries:`, each with id, ref, command and trigger.",
                }),
            ),
          )
          const problems = validateEntries(
            file.entries.map((e) => ({ id: e.id, trigger: e.trigger })),
            submittedAt.getTime(),
          )
          if (problems.length > 0) {
            return yield* Effect.fail(
              new UserError({
                message: `${source} is not a valid Schedule:\n  - ${problems.join("\n  - ")}`,
              }),
            )
          }

          // (b) The submitter's environment, which every Entry carries so its
          // Run authenticates as whoever scheduled it rather than as whoever
          // deployed the Scheduler. One local read plus one list, so it sits
          // ahead of the ls-remotes.
          const { config, envEntries, composeContent, projectRoot } =
            yield* cfg.load
          const stored = yield* secrets.list
          const env = resolveScheduleEnv({
            envEntries,
            storedSecretNames: stored.map((s) => s.name),
          })
          if (env.problems.length > 0) {
            return yield* Effect.fail(
              new UserError({
                message: `${ENV_FILE} cannot be scheduled:\n  - ${env.problems.join("\n  - ")}`,
                hint: "A scheduled Run dereferences its own secrets on its own VM, so a Schedule carries names and never values — a literal would be stored in clear.",
              }),
            )
          }
          // The compose file is pinned with it, so it is checked here too: a
          // broken one would otherwise be found at fire time, by every Entry.
          if (composeContent !== undefined) {
            yield* Effect.try({
              try: () =>
                lintCompose({
                  content: composeContent,
                  mainService: config.mainService ?? DEFAULT_MAIN_SERVICE,
                  backend: compute.backendName,
                }),
              catch: (e) =>
                e instanceof UserError
                  ? e
                  : new UserError({ message: `${COMPOSE_FILE}: ${String(e)}` }),
            })
          }

          // The hook travels whole, like the compose file: the Scheduler has
          // no checkout to read it from at fire time.
          const preRunHook =
            config.hooks?.preRun !== undefined
              ? yield* readHookToPin(projectRoot, config.hooks.preRun)
              : undefined

          // (c) Every ref exists on origin — at the developer's desk, not at
          // 3am. One ls-remote per distinct ref; no work tree needed.
          const refs = [...new Set(file.entries.map((e) => e.ref))]
          yield* Effect.all(
            refs.map((ref) => git.resolveRemoteRef(config.gitUrl, ref)),
            { concurrency: 4 },
          )

          // (d) Who is submitting, and whether this id is already someone
          // else's. `replace` keys only on scheduleId, so without this a name
          // collision silently overwrites a colleague's rows — `owner`
          // included, which after (b) re-points whose credentials their Runs
          // use. Ahead of the build on purpose: a collision should not cost
          // ten minutes, and an expired session still surfaces before any row
          // lands.
          const owner = yield* compute.callerPrincipal
          const foreign = [
            ...new Set((yield* store.list(file.schedule)).map((e) => e.owner)),
          ].filter((o) => o !== "" && o !== owner.id)
          if (foreign.length > 0) {
            return yield* Effect.fail(
              new UserError({
                message: `Schedule '${file.schedule}' already belongs to ${foreign.join(", ")}.`,
                hint: "Choose another `schedule:` id — submitting over someone else's Schedule would re-point their Entries at your credentials.",
              }),
            )
          }

          // (e) Build the environment once and pin it on every Entry. The
          // image is the environment, identical for all of them, so one build
          // serves the whole Schedule rather than one per branch.
          const region = config.aws?.region ?? DEFAULT_REGION
          const built = yield* build.build({ region })

          // (f) Write.
          const submittedAtIso = submittedAt.toISOString()
          const defaultTimeout =
            config.defaultTimeoutHours ?? DEFAULT_TIMEOUT_HOURS

          const entries = file.entries.map((e): StoredEntry => {
            const parsed = parseTrigger(e.trigger)
            // validateEntries already refused anything unparseable.
            const dueMs = Either.isRight(parsed)
              ? firstDueAt(parsed.right, submittedAt.getTime())
              : undefined
            return {
              scheduleId: file.schedule,
              entryId: e.id,
              state: "pending",
              trigger: e.trigger,
              ref: e.ref,
              command: e.command,
              image: built.image,
              env: env.env,
              ...(composeContent !== undefined ? { composeContent } : {}),
              ...(preRunHook !== undefined ? { preRunHook } : {}),
              owner: owner.id,
              timeoutHours: e.timeoutHours ?? defaultTimeout,
              onDemand: e.onDemand ?? false,
              ...(e.instanceType ? { instanceType: e.instanceType } : {}),
              submittedAt: submittedAtIso,
              launchAttempts: 0,
              ...(dueMs !== undefined
                ? { notBefore: new Date(dueMs).toISOString() }
                : {}),
            }
          })

          const result = yield* store.replace(file.schedule, entries)
          return {
            scheduleId: file.schedule,
            image: built.image,
            imageSkipped: built.skipped,
            env: env.env,
            composePinned: composeContent !== undefined,
            preRunHookPinned: preRunHook?.path,
            entries,
            preserved: result.preserved,
            removed: result.removed,
          }
        }),

      list: (scheduleId) => store.list(scheduleId),
      cancel: (scheduleId) =>
        store.cancel(scheduleId, new Date().toISOString()),
    })
  }),
)
