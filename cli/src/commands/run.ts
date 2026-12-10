import { Args, Command, Options } from "@effect/cli"
import { Effect } from "effect"
import { RunService } from "../services/RunService.ts"
import { ConfigService } from "../services/ConfigService.ts"
import { Output } from "../infra/Output.ts"
import { resolveRetainFlags, retainOptions } from "./retainOptions.ts"
import { noPreRunHook, preRunHookLine } from "./preRunHookOptions.ts"

const ref = Options.text("ref").pipe(Options.optional)
const image = Options.text("image").pipe(
  Options.optional,
  Options.withDescription(
    "launch against an image already in the registry instead of building one; you vouch that it matches the environment the ref expects",
  ),
)
const instanceType = Options.text("instance-type").pipe(Options.optional)
const onDemand = Options.boolean("on-demand").pipe(
  Options.withDescription(
    "use on-demand capacity (pricier, but not preemptible mid-Run; Spot by default)",
  ),
)
const timeout = Options.integer("timeout").pipe(
  Options.optional,
  Options.withDescription("wall-clock cap in hours"),
)
const follow = Options.boolean("follow", { aliases: ["f"] }).pipe(
  Options.withDescription(
    "stream logs until the Run terminates; without this flag, afk run returns immediately after launch",
  ),
)
const dryRun = Options.boolean("dry-run").pipe(
  Options.withDescription(
    "print the resolved launch plan (instance type/tier, image, env, compose, …) and exit without launching",
  ),
)
const { retain, noRetain } = retainOptions(
  "keep the instance (stopped, not terminated) after the Run ends so `afk attach` can resume it for post-mortem inspection. Implies --on-demand (Spot cannot be retained); reclaimed after the retention period. Defaults to `retain` in afk.config.json",
)

const command = Args.text({ name: "command" }).pipe(Args.repeated)

const formatBackendDetails = (d: Record<string, string>): string => {
  const keys = Object.keys(d).sort()
  return keys.map((k) => `${k}=${d[k]}`).join(", ")
}

export const run = Command.make(
  "run",
  {
    ref,
    image,
    instanceType,
    onDemand,
    timeout,
    follow,
    dryRun,
    retain,
    noRetain,
    noPreRunHook,
    command,
  },
  ({
    ref,
    image,
    instanceType,
    onDemand,
    timeout,
    follow,
    dryRun,
    retain,
    noRetain,
    noPreRunHook,
    command,
  }) =>
    Effect.gen(function* () {
      const runs = yield* RunService
      const cfg = yield* ConfigService
      const out = yield* Output

      const backendOverrides: Record<string, string | boolean> = {}
      if (instanceType._tag === "Some")
        backendOverrides.instanceType = instanceType.value
      if (onDemand) backendOverrides.onDemand = true

      const planInput = {
        command,
        ref: ref._tag === "Some" ? ref.value : undefined,
        image: image._tag === "Some" ? image.value : undefined,
        timeoutHours: timeout._tag === "Some" ? timeout.value : undefined,
        retain: yield* resolveRetainFlags({ retain, noRetain }),
        backendOverrides,
        skipPreRunHook: noPreRunHook,
      }

      if (dryRun) {
        // Ahead of the build: a hook that cannot run is a cheap refusal.
        const hook = yield* runs.preRunHookFor(planInput)
        const plan = yield* runs.prepare(planInput)
        yield* out.emit({
          data:
            hook !== undefined ? { ...plan, preRunHook: { path: hook } } : plan,
          human: () =>
            out.print(
              [
                `Dry-run plan (no resources launched):`,
                `  run id            ${plan.runId}`,
                `  backend           ${runs.backendName}`,
                `  image             ${plan.image}`,
                `  branch            ${plan.branch}`,
                `  sha               ${plan.sha}`,
                `  compose           ${plan.composeUsed ? `yes (main: ${plan.mainService})` : "no"}`,
                `  timeout           ${plan.timeoutHours}h (${plan.timeoutSeconds}s)`,
                `  env (plain)       ${plan.env.map((e) => e.name).join(", ") || "(none)"}`,
                `  secrets           ${plan.secrets.map((s) => `${s.name}→${s.secretName}`).join(", ") || "(none)"}`,
                `  log channel       ${plan.logChannel}`,
                ...(hook !== undefined
                  ? [
                      `  pre-run hook      ${hook} (not run in --dry-run; its outputs are added to the environment at launch)`,
                    ]
                  : []),
                `  backend plan      ${JSON.stringify(plan.backendPlan, null, 2)}`,
                ``,
                `Remove --dry-run to launch.`,
              ].join("\n"),
            ),
        })
        return
      }

      const started = yield* runs.start(planInput)

      yield* out.emit({
        data: started,
        human: () =>
          out.print(
            [
              `Run started: ${started.runId}`,
              `  backend      ${runs.backendName}`,
              `  resource     ${started.resourceId} (${formatBackendDetails(started.backendDetails)})`,
              `  image        ${started.image}`,
              `  branch       ${started.branch}`,
              `  sha          ${started.sha}`,
              `  compose      ${started.composeUsed ? "yes" : "no"}`,
              `  logs         ${started.logChannel}`,
              preRunHookLine(started.preRunHook),
              ``,
              follow
                ? `Streaming logs (Ctrl-C to stop following, the Run keeps going)…`
                : `Follow with: afk logs --follow ${started.runId}`,
              follow ? `` : `Attach with: afk attach ${started.runId}`,
            ]
              .filter(Boolean)
              .join("\n"),
          ),
      })

      if (follow) {
        const { sourceRepoName } = yield* cfg.load
        yield* runs.streamUntilTerminated(started.runId, sourceRepoName)
      }
    }),
)
