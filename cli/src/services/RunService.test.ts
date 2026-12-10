import { describe, expect, it } from "bun:test"
import { Effect, Either, Layer, Logger } from "effect"
import {
  Compute,
  type PreparedRun,
  type StartInput,
} from "./backend/Compute.ts"
import { LogStore } from "./backend/LogStore.ts"
import { BuildService, type BuildOutput } from "./BuildService.ts"
import { ConfigService } from "./ConfigService.ts"
import { PreRunHook, type PreRunHookSource } from "./PreRunHook.ts"
import { RunService, RunServiceLive, type RunRequest } from "./RunService.ts"
import type { AfkConfig, EnvEntry } from "../schema/Config.ts"
import { HookError, UserError } from "../infra/Errors.ts"

/**
 * The order of `start` is the contract a project's hook relies on: nothing it
 * creates should exist for a Run afk was always going to refuse, and the Run
 * must launch under the id and in the place the hook was told. So every fake
 * below writes to one log, and the tests read the order off it.
 */
type Step =
  | { readonly step: "check"; readonly hook: PreRunHookSource }
  | { readonly step: "context"; readonly runId: string }
  | { readonly step: "prepare"; readonly input: StartInput }
  | {
      readonly step: "hook"
      readonly hook: PreRunHookSource
      readonly env: Record<string, string>
    }
  | { readonly step: "launch"; readonly plan: PreparedRun }

interface Scenario {
  readonly config?: Partial<AfkConfig>
  readonly envEntries?: ReadonlyArray<EnvEntry>
  readonly withContext?: boolean
  /** Fail the Nth `prepare` (1-based) with a UserError. */
  readonly refusePrepare?: number
  readonly hookStdout?: string
  readonly hookFails?: boolean
  readonly launchFails?: boolean
}

const BUILT: BuildOutput = {
  image: "acme/widget:abc123",
  tag: "abc123",
  sha: "abc123",
  branch: "main",
  skipped: true,
}

const HOOK = "scripts/afk/pre-run.sh"

const harness = (s: Scenario = {}) => {
  const log: Array<Step> = []
  const warnings: Array<string> = []
  const prepares = () => log.filter((l) => l.step === "prepare").length

  const compute = Compute.of({
    backendName: "aws",
    ...(s.withContext === false
      ? {}
      : {
          preRunContext: ({ runId }) =>
            Effect.sync(() => {
              log.push({ step: "context", runId })
              return {
                env: { AFK_AWS_SUBNET_ID: "subnet-b" },
                backendOverrides: { subnetId: "subnet-b" },
              }
            }),
        }),
    prepare: (input) =>
      Effect.gen(function* () {
        log.push({ step: "prepare", input })
        if (s.refusePrepare === prepares()) {
          return yield* Effect.fail(
            new UserError({ message: "instance type not allowed" }),
          )
        }
        yield* Effect.logWarning("a prepare warning")
        return {
          runId: input.runId,
          command: input.command,
          image: input.built.image,
          branch: input.built.branch,
          sha: input.built.sha,
          composeUsed: false,
          mainService: "agent",
          timeoutHours: input.timeoutHours ?? 4,
          timeoutSeconds: (input.timeoutHours ?? 4) * 3600,
          owner: "AROAEXAMPLE:dev",
          submittedBy: "AROAEXAMPLE:dev",
          repoName: "widget",
          env: input.envEntries.flatMap((e) =>
            e.kind === "plain" ? [{ name: e.name, value: e.value }] : [],
          ),
          secrets: [],
          logChannel: "/afk/widget",
          backendPlan: {},
        } satisfies PreparedRun
      }),
    launch: (plan) =>
      Effect.gen(function* () {
        log.push({ step: "launch", plan })
        if (s.launchFails) {
          return yield* Effect.fail(
            new UserError({ message: "InsufficientInstanceCapacity" }),
          )
        }
        return {
          runId: plan.runId,
          resourceId: "i-0abc",
          image: plan.image,
          branch: plan.branch,
          sha: plan.sha,
          composeUsed: false,
          backendDetails: {},
          logChannel: plan.logChannel,
        }
      }),
    listMine: () => Effect.succeed([]),
    listAll: Effect.succeed([]),
    findByRunId: () => Effect.fail(new UserError({ message: "unused" })),
    kill: () => Effect.void,
    attach: () => Effect.void,
    callerPrincipal: Effect.succeed({ id: "dev", displayName: "dev" }),
  })

  const hooks = PreRunHook.of({
    check: (hook) => Effect.sync(() => log.push({ step: "check", hook })),
    run: ({ hook, env }) =>
      Effect.gen(function* () {
        log.push({ step: "hook", hook, env })
        if (s.hookFails) {
          return yield* Effect.fail(
            new HookError({
              path: hook.path,
              reason: "failed (exit 1)",
              stderrTail: "no capacity for the Windows VM",
            }),
          )
        }
        return s.hookStdout ?? "VINI_WINRM_HOST=10.0.1.7\n"
      }),
  })

  const layer = RunServiceLive.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Compute, compute),
        Layer.succeed(PreRunHook, hooks),
        Layer.succeed(
          BuildService,
          BuildService.of({
            build: () => Effect.succeed(BUILT),
            adoptImage: () => Effect.succeed(BUILT),
          }),
        ),
        Layer.succeed(
          ConfigService,
          ConfigService.of({
            load: Effect.succeed({
              config: {
                gitUrl: "https://github.com/acme/widget.git",
                ...s.config,
              } as AfkConfig,
              envEntries: s.envEntries ?? [
                { kind: "plain", name: "FROM_ENV_FILE", value: "1" },
              ],
              composeContent: undefined,
              projectRoot: "/repo",
              sourceRepoName: "widget",
            }),
          }),
        ),
        Layer.succeed(LogStore, LogStore.of({ tail: () => Effect.void })),
      ),
    ),
  )

  const run = <A, E>(f: (runs: RunService["Type"]) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      RunService.pipe(
        Effect.flatMap(f),
        Effect.either,
        Effect.provide(layer),
        Effect.provide(
          Logger.replace(
            Logger.defaultLogger,
            Logger.make(({ message }) => {
              warnings.push(
                Array.isArray(message) ? message.join(" ") : String(message),
              )
            }),
          ),
        ),
      ),
    )

  return { log, warnings, run }
}

const REQUEST: RunRequest = { command: ["claude", "go"] }
const steps = (log: ReadonlyArray<Step>) => log.map((l) => l.step)
const preparesOf = (log: ReadonlyArray<Step>) =>
  log.flatMap((l) => (l.step === "prepare" ? [l.input] : []))
const hookCallsOf = (log: ReadonlyArray<Step>) =>
  log.flatMap((l) => (l.step === "hook" ? [l] : []))
const withHook = { config: { hooks: { preRun: HOOK } } }

describe("RunService.start without a pre-run hook", () => {
  it("prepares once and launches, asking the Backend for no context", async () => {
    const h = harness()
    const r = await h.run((runs) => runs.start(REQUEST))
    expect(Either.isRight(r)).toBe(true)
    expect(steps(h.log)).toEqual(["prepare", "launch"])
    if (Either.isRight(r)) expect(r.right.preRunHook).toBeUndefined()
  })

  it("leaves the request's overrides as they were", async () => {
    const h = harness()
    await h.run((runs) =>
      runs.start({ ...REQUEST, backendOverrides: { onDemand: true } }),
    )
    expect(preparesOf(h.log)[0]?.backendOverrides).toEqual({ onDemand: true })
  })

  it("skips a configured hook when asked to", async () => {
    const h = harness(withHook)
    await h.run((runs) => runs.start({ ...REQUEST, skipPreRunHook: true }))
    expect(steps(h.log)).toEqual(["prepare", "launch"])
  })
})

describe("RunService.start with a pre-run hook", () => {
  it("runs context, a validating prepare, the hook, prepare, launch, in order", async () => {
    const h = harness(withHook)
    const r = await h.run((runs) => runs.start(REQUEST))
    expect(Either.isRight(r)).toBe(true)
    expect(steps(h.log)).toEqual([
      "check",
      "context",
      "prepare",
      "hook",
      "prepare",
      "launch",
    ])
  })

  it("keeps one Run id from the context to the launch, and tells the hook", async () => {
    const h = harness(withHook)
    await h.run((runs) => runs.start(REQUEST))
    const ids = h.log.map((l) =>
      l.step === "context"
        ? l.runId
        : l.step === "prepare"
          ? l.input.runId
          : l.step === "hook"
            ? l.env.AFK_RUN_ID
            : l.step === "launch"
              ? l.plan.runId
              : undefined,
    )
    const defined = ids.filter((i) => i !== undefined)
    expect(defined).toHaveLength(5)
    expect(new Set(defined).size).toBe(1)
  })

  it("hands the hook the plan's facts and the Backend's placement", async () => {
    const h = harness(withHook)
    await h.run((runs) => runs.start({ ...REQUEST, timeoutHours: 6 }))
    const [call] = hookCallsOf(h.log)
    expect(call?.hook).toEqual({
      kind: "file",
      path: HOOK,
      projectRoot: "/repo",
    })
    expect(call?.env).toMatchObject({
      AFK_REPO: "widget",
      AFK_BACKEND: "aws",
      AFK_BRANCH: "main",
      AFK_SHA: "abc123",
      AFK_TIMEOUT_HOURS: "6",
      AFK_AWS_SUBNET_ID: "subnet-b",
    })
    expect(call?.env.AFK_SCHEDULED).toBeUndefined()
  })

  it("names the ref the Run checks out, not the launching branch", async () => {
    const h = harness(withHook)
    await h.run((runs) => runs.start({ ...REQUEST, ref: "feature-x" }))
    const [call] = hookCallsOf(h.log)
    expect(call?.env.AFK_BRANCH).toBe("feature-x")
  })

  it("pins both prepares to the Backend's placement", async () => {
    const h = harness(withHook)
    await h.run((runs) =>
      runs.start({ ...REQUEST, backendOverrides: { onDemand: true } }),
    )
    for (const p of preparesOf(h.log)) {
      expect(p.backendOverrides).toEqual({
        onDemand: true,
        subnetId: "subnet-b",
      })
    }
  })

  it("adds the hook's outputs to the second prepare only, as plain entries", async () => {
    const h = harness({
      ...withHook,
      hookStdout: "VINI_BRIDGE_HOST=remote\nVINI_WINRM_HOST=10.0.1.7\n",
    })
    const r = await h.run((runs) => runs.start(REQUEST))
    const [validating, final] = preparesOf(h.log)
    expect(validating?.envEntries).toEqual([
      { kind: "plain", name: "FROM_ENV_FILE", value: "1" },
    ])
    expect(final?.envEntries).toEqual([
      { kind: "plain", name: "FROM_ENV_FILE", value: "1" },
      { kind: "plain", name: "VINI_BRIDGE_HOST", value: "remote" },
      { kind: "plain", name: "VINI_WINRM_HOST", value: "10.0.1.7" },
    ])
    expect(Either.isRight(r) && r.right.preRunHook).toEqual({
      path: HOOK,
      addedEnv: ["VINI_BRIDGE_HOST", "VINI_WINRM_HOST"],
    })
  })

  it("prints the prepare warnings once, not once per prepare", async () => {
    const h = harness(withHook)
    await h.run((runs) => runs.start(REQUEST))
    expect(h.warnings.filter((w) => w === "a prepare warning")).toHaveLength(1)
  })

  it("gives a Backend without context only the generic variables", async () => {
    const h = harness({ ...withHook, withContext: false })
    await h.run((runs) => runs.start(REQUEST))
    expect(steps(h.log)).toEqual([
      "check",
      "prepare",
      "hook",
      "prepare",
      "launch",
    ])
    expect(hookCallsOf(h.log)[0]?.env.AFK_AWS_SUBNET_ID).toBeUndefined()
  })

  it("never runs the hook for a Run the validating prepare refuses", async () => {
    const h = harness({ ...withHook, refusePrepare: 1 })
    const r = await h.run((runs) => runs.start(REQUEST))
    expect(Either.isLeft(r)).toBe(true)
    expect(steps(h.log)).toEqual(["check", "context", "prepare"])
  })

  it("launches nothing when the hook fails, and fails with its error", async () => {
    const h = harness({ ...withHook, hookFails: true })
    const r = await h.run((runs) => runs.start(REQUEST))
    if (Either.isRight(r)) throw new Error("expected a failure")
    expect(r.left).toBeInstanceOf(HookError)
    expect(r.left.message).toContain("no capacity for the Windows VM")
    expect(steps(h.log)).toEqual(["check", "context", "prepare", "hook"])
  })

  it("launches nothing on output the contract refuses, and says the hook ran", async () => {
    const h = harness({
      ...withHook,
      hookStdout: "FROM_ENV_FILE=shadowed\n",
    })
    const r = await h.run((runs) => runs.start(REQUEST))
    if (Either.isRight(r)) throw new Error("expected a refusal")
    expect(r.left).toBeInstanceOf(UserError)
    expect(steps(h.log)).toEqual(["check", "context", "prepare", "hook"])
    expect(h.warnings.some((w) => w.includes("ran for Run"))).toBe(true)
  })

  it("warns that the hook ran when the launch then fails, and deletes nothing", async () => {
    const h = harness({ ...withHook, launchFails: true })
    const r = await h.run((runs) => runs.start(REQUEST))
    expect(Either.isLeft(r)).toBe(true)
    const runId = preparesOf(h.log)[0]?.runId
    expect(
      h.warnings.some(
        (w) => w.includes(`ran for Run ${runId}`) && w.includes(HOOK),
      ),
    ).toBe(true)
  })
})

describe("RunService with a pinned environment", () => {
  const pinned = {
    envEntries: [
      {
        kind: "secret" as const,
        name: "GITLAB_TOKEN",
        secretName: "gitlab-token",
      },
    ],
    composeContent: undefined,
    preRunHook: { path: HOOK, content: "#!/bin/sh\necho A=1\n" },
  }

  it("runs the pinned copy, not the launching machine's, and marks it scheduled", async () => {
    const h = harness({ config: { hooks: { preRun: "scripts/local.sh" } } })
    await h.run((runs) => runs.start({ ...REQUEST, pinned }))
    const [call] = hookCallsOf(h.log)
    expect(call?.hook).toEqual({ kind: "pinned", ...pinned.preRunHook })
    expect(call?.env.AFK_SCHEDULED).toBe("1")
  })

  it("runs no hook when the Entry pinned none, whatever the config says", async () => {
    const h = harness({ config: { hooks: { preRun: "scripts/local.sh" } } })
    await h.run((runs) =>
      runs.start({ ...REQUEST, pinned: { ...pinned, preRunHook: undefined } }),
    )
    expect(steps(h.log)).toEqual(["prepare", "launch"])
  })

  it("checks the hook's outputs against the pinned environment", async () => {
    const h = harness({ hookStdout: "GITLAB_TOKEN=x\n" })
    const r = await h.run((runs) => runs.start({ ...REQUEST, pinned }))
    expect(Either.isLeft(r) && r.left).toBeInstanceOf(UserError)
  })
})

describe("RunService.prepare and preRunHookFor (--dry-run)", () => {
  it("prepares without the hook or the Backend's context", async () => {
    const h = harness(withHook)
    const r = await h.run((runs) => runs.prepare(REQUEST))
    expect(Either.isRight(r)).toBe(true)
    expect(steps(h.log)).toEqual(["prepare"])
  })

  it("names the hook that would run, having checked it, without running it", async () => {
    const h = harness(withHook)
    const r = await h.run((runs) => runs.preRunHookFor(REQUEST))
    expect(r).toEqual(Either.right(HOOK))
    expect(steps(h.log)).toEqual(["check"])
  })

  it("names none when skipped or unconfigured", async () => {
    const skipped = harness(withHook)
    expect(
      await skipped.run((runs) =>
        runs.preRunHookFor({ ...REQUEST, skipPreRunHook: true }),
      ),
    ).toEqual(Either.right(undefined))
    const none = harness()
    expect(await none.run((runs) => runs.preRunHookFor(REQUEST))).toEqual(
      Either.right(undefined),
    )
  })
})
