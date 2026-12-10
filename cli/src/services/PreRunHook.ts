import { Context, Effect, Either, Layer } from "effect"
import {
  accessSync,
  constants as fsConstants,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { Subprocess, type BoundedRunResult } from "../infra/Subprocess.ts"
import { HookError, UserError } from "../infra/Errors.ts"
import type { BackendName } from "../schema/Config.ts"
import {
  CONFIG_FILE,
  ENV_FILE,
  PRE_RUN_HOOK_KILL_GRACE_SECONDS,
  PRE_RUN_HOOK_MAX_OUTPUT_BYTES,
  PRE_RUN_HOOK_MAX_PINNED_BYTES,
  PRE_RUN_HOOK_STDERR_TAIL_LINES,
  PRE_RUN_HOOK_TIMEOUT_SECONDS,
} from "../constants.ts"

/**
 * A [[pre-run-hook|Pre-run Hook]] as an Entry carries it: the script itself,
 * not a path to it, because the Scheduler that runs it has no checkout.
 */
export interface PinnedPreRunHook {
  /** As `hooks.preRun` named it at submit; a label from then on. */
  readonly path: string
  readonly content: string
}

/** The hook one launch runs: a file in the project, or an Entry's copy. */
export type PreRunHookSource =
  | {
      readonly kind: "file"
      readonly path: string
      readonly projectRoot: string
    }
  | ({ readonly kind: "pinned" } & PinnedPreRunHook)

/** One `KEY=value` a hook hands the Run. */
export interface HookOutput {
  readonly name: string
  readonly value: string
}

// ---------------------------------------------------------------------------
// Functional core: which hook runs, what it is told, and what of its stdout the
// Run may take. No I/O, no clock.
// ---------------------------------------------------------------------------

/**
 * The hook a launch runs, if any. A pinned environment decides alone — the
 * Scheduler runs the Entry's copy and never the launching machine's config,
 * for the same reason it never takes that machine's `.afk.env`.
 */
export const selectPreRunHook = (i: {
  readonly pinned:
    | { readonly preRunHook: PinnedPreRunHook | undefined }
    | undefined
  readonly configured: string | undefined
  readonly projectRoot: string
  readonly skip: boolean
}): PreRunHookSource | undefined =>
  i.skip
    ? undefined
    : i.pinned !== undefined
      ? i.pinned.preRunHook && { kind: "pinned", ...i.pinned.preRunHook }
      : i.configured !== undefined
        ? { kind: "file", path: i.configured, projectRoot: i.projectRoot }
        : undefined

export interface HookEnvInput {
  readonly runId: string
  readonly repo: string
  readonly backend: BackendName
  readonly branch: string
  readonly sha: string
  readonly timeoutHours: number
  readonly scheduled: boolean
  /** From the Backend's `preRunContext`; empty where it has none. */
  readonly backendEnv: Readonly<Record<string, string>>
}

/** The variables afk gives a hook, on top of the caller's own environment. */
export const hookEnv = (i: HookEnvInput): Record<string, string> => ({
  ...i.backendEnv,
  AFK_RUN_ID: i.runId,
  AFK_REPO: i.repo,
  AFK_BACKEND: i.backend,
  AFK_BRANCH: i.branch,
  AFK_SHA: i.sha,
  AFK_TIMEOUT_HOURS: String(i.timeoutHours),
  ...(i.scheduled ? { AFK_SCHEDULED: "1" } : {}),
})

const KEY = /^[A-Za-z_][A-Za-z0-9_]*$/

/**
 * Why a line was refused, without what may be a value: only the text before
 * the first `=`, since a malformed `export TOKEN=…` is still a token — and
 * nothing of a line with no `=`, which may be a bare value printed by mistake.
 */
const malformedLine = (line: number, raw: string): string => {
  const eq = raw.indexOf("=")
  if (eq < 0) {
    return `line ${line} is not KEY=value: no \`=\` (${raw.length} characters, not shown in case it is a value)`
  }
  const shown = `${raw.slice(0, eq)}=…`
  return `line ${line} is not KEY=value: ${JSON.stringify(shown.length > 60 ? `${shown.slice(0, 60)}…` : shown)}`
}

/**
 * A hook's stdout as Run environment, or every reason it cannot be. All or
 * nothing: a Run launched with half of what its hook meant to hand it would
 * fail somewhere far from the cause.
 */
export const parseHookOutput = (
  path: string,
  stdout: string,
  existingEnvNames: ReadonlyArray<string>,
): Either.Either<ReadonlyArray<HookOutput>, UserError> => {
  const refuse = (problems: ReadonlyArray<string>) =>
    Either.left(
      new UserError({
        message: `pre-run hook ${path} printed output afk cannot use:\n  - ${problems.join("\n  - ")}`,
        hint: "On stdout a hook prints only KEY=value lines (blank lines and # comments aside); its logs go to stderr.",
      }),
    )

  const bytes = Buffer.byteLength(stdout, "utf8")
  if (bytes > PRE_RUN_HOOK_MAX_OUTPUT_BYTES) {
    return refuse([
      `${bytes} bytes on stdout, over the ${PRE_RUN_HOOK_MAX_OUTPUT_BYTES}-byte limit`,
    ])
  }

  // a CRLF line ending is not part of the value
  const lines = stdout
    .split(/\r?\n/)
    .map((raw, i) => ({ line: i + 1, raw }))
    .filter(({ raw }) => raw.trim() !== "" && !raw.trimStart().startsWith("#"))
  type Read =
    | { readonly line: number; readonly name: string; readonly value: string }
    | { readonly line: number; readonly malformed: string }
  const read = lines.map(({ line, raw }): Read => {
    const eq = raw.indexOf("=")
    const name = eq < 0 ? "" : raw.slice(0, eq)
    return KEY.test(name)
      ? { line, name, value: raw.slice(eq + 1) }
      : { line, malformed: raw }
  })
  const outputs = read.flatMap((r) => ("name" in r ? [r] : []))
  const existing = new Set(existingEnvNames)

  const problems = [
    ...read.flatMap((r) =>
      "malformed" in r ? [malformedLine(r.line, r.malformed)] : [],
    ),
    ...outputs.flatMap((o) =>
      o.name.startsWith("AFK_")
        ? [`line ${o.line}: ${o.name} — names starting AFK_ are afk's own`]
        : [],
    ),
    ...outputs.flatMap((o, i) =>
      outputs.findIndex((x) => x.name === o.name) < i
        ? [`line ${o.line}: ${o.name} is set twice`]
        : [],
    ),
    ...outputs.flatMap((o) =>
      existing.has(o.name)
        ? [`line ${o.line}: ${o.name} is already set by ${ENV_FILE}`]
        : [],
    ),
  ]
  return problems.length > 0
    ? refuse(problems)
    : Either.right(outputs.map(({ name, value }) => ({ name, value })))
}

/** The last `lines` lines of a stream, trailing blank lines dropped. */
export const stderrTail = (stderr: string, lines: number): string =>
  stderr.trimEnd().split("\n").slice(-lines).join("\n")

/** How a finished hook failed, or undefined when it succeeded. */
export const hookFailure = (
  path: string,
  result: Pick<BoundedRunResult, "exitCode" | "timedOut" | "stderr">,
): HookError | undefined =>
  result.timedOut || result.exitCode !== 0
    ? new HookError({
        path,
        reason: result.timedOut
          ? `ran past ${PRE_RUN_HOOK_TIMEOUT_SECONDS}s and was stopped`
          : `failed (exit ${result.exitCode})`,
        stderrTail: stderrTail(result.stderr, PRE_RUN_HOOK_STDERR_TAIL_LINES),
      })
    : undefined

/**
 * A hook that can travel on an Entry and run on the Scheduler, or why not.
 * Refused at submit rather than at fire time, when nobody is watching and
 * its failure would settle the Entry and everything after it.
 */
export const pinnableHook = (
  path: string,
  content: string,
): Either.Either<PinnedPreRunHook, UserError> => {
  const bytes = Buffer.byteLength(content, "utf8")
  return bytes > PRE_RUN_HOOK_MAX_PINNED_BYTES
    ? Either.left(
        new UserError({
          message: `pre-run hook ${path} is ${bytes} bytes; a scheduled Run carries at most ${PRE_RUN_HOOK_MAX_PINNED_BYTES}.`,
          hint: "The Scheduler runs the hook from its Entry, so it must be one self-contained file: move the bulk elsewhere (a tool it installs, an image it pulls).",
        }),
      )
    : !content.startsWith("#!")
      ? Either.left(
          new UserError({
            message: `pre-run hook ${path} does not start with a \`#!\` line, so the Scheduler cannot run it.`,
            hint: "A scheduled hook is a script: start it with e.g. `#!/usr/bin/env bash`.",
          }),
        )
      : Either.right({ path, content })
}

// ---------------------------------------------------------------------------
// Shell
// ---------------------------------------------------------------------------

/**
 * Read the project's hook to pin it on a Schedule's Entries. The file is read
 * as `submit` builds — from a clean checkout — so what is pinned is what is
 * committed, unless the hook is a file git ignores.
 */
export const readHookToPin = (
  projectRoot: string,
  path: string,
): Effect.Effect<PinnedPreRunHook, UserError> =>
  Effect.try({
    try: () => readFileSync(resolve(projectRoot, path), "utf8"),
    catch: (cause) =>
      new UserError({
        message: `cannot read pre-run hook ${path}: ${String(cause)}`,
        hint: `Fix \`hooks.preRun\` in ${CONFIG_FILE}: a path relative to the project root.`,
      }),
  }).pipe(Effect.flatMap((content) => pinnableHook(path, content)))

/**
 * Running a project's pre-run hook. A tag rather than a function so the
 * orchestrator can be tested with a fake one; the rules about the hook's
 * output live in the pure core above, applied by the caller.
 */
export class PreRunHook extends Context.Tag("PreRunHook")<
  PreRunHook,
  {
    /**
     * Refuse a hook that cannot run, before anything is spent on the launch.
     * A pinned hook always passes: it is staged executable when it runs.
     */
    readonly check: (hook: PreRunHookSource) => Effect.Effect<void, UserError>
    /**
     * Run the hook to completion with `env` on top of this process's
     * environment, its stderr passed through to ours. Returns its stdout.
     */
    readonly run: (input: {
      readonly hook: PreRunHookSource
      readonly env: Record<string, string>
    }) => Effect.Effect<string, UserError | HookError>
  }
>() {}

export const PreRunHookLive = Layer.effect(
  PreRunHook,
  Effect.gen(function* () {
    const sub = yield* Subprocess

    const check = (hook: PreRunHookSource): Effect.Effect<void, UserError> => {
      if (hook.kind === "pinned") return Effect.void
      const file = resolve(hook.projectRoot, hook.path)
      const refuse = (problem: string, hint: string) =>
        new UserError({
          message: `pre-run hook ${hook.path} ${problem}.`,
          hint,
        })
      const fixPath = `Fix \`hooks.preRun\` in ${CONFIG_FILE}: a path relative to the project root.`
      return Effect.try({
        try: () => statSync(file, { throwIfNoEntry: false }),
        catch: (cause) => refuse(`cannot be read: ${String(cause)}`, fixPath),
      }).pipe(
        Effect.flatMap((stat) =>
          stat === undefined
            ? Effect.fail(refuse("does not exist", fixPath))
            : !stat.isFile()
              ? Effect.fail(refuse("is not a file", fixPath))
              : Effect.try({
                  try: () => accessSync(file, fsConstants.X_OK),
                  catch: () =>
                    refuse("is not executable", `chmod +x ${hook.path}`),
                }),
        ),
      )
    }

    const execute = (
      path: string,
      file: string,
      cwd: string,
      env: Record<string, string>,
    ) =>
      sub
        .runBounded(file, [], {
          cwd,
          env,
          timeoutMs: PRE_RUN_HOOK_TIMEOUT_SECONDS * 1000,
          graceMs: PRE_RUN_HOOK_KILL_GRACE_SECONDS * 1000,
          forwardStderr: true,
        })
        .pipe(
          Effect.mapError(
            (e) =>
              new UserError({
                message: `pre-run hook ${path} could not be started: ${e.stderr}`,
                hint: "A hook is an executable file; a script starts with a `#!` line, e.g. `#!/usr/bin/env bash`.",
              }),
          ),
        )

    // The Scheduler has no checkout: the Entry's copy is written to a private
    // directory, run from there, and removed whatever happens.
    const staged = <A, E>(
      hook: PinnedPreRunHook,
      use: (file: string, dir: string) => Effect.Effect<A, E>,
    ) => {
      const unstageable = (cause: unknown) =>
        new HookError({
          path: hook.path,
          reason: `could not be staged in a temporary directory: ${String(cause)}`,
          stderrTail: "",
        })
      // only the directory is acquired, so a failed write still removes it
      return Effect.acquireUseRelease(
        Effect.try({
          try: () => mkdtempSync(join(tmpdir(), "afk-pre-run-")),
          catch: unstageable,
        }),
        (dir) => {
          const file = join(dir, basename(hook.path))
          return Effect.try({
            try: () => writeFileSync(file, hook.content, { mode: 0o700 }),
            catch: unstageable,
          }).pipe(Effect.flatMap(() => use(file, dir)))
        },
        (dir) =>
          Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      )
    }

    const run = ({
      hook,
      env,
    }: {
      readonly hook: PreRunHookSource
      readonly env: Record<string, string>
    }) =>
      Effect.gen(function* () {
        const result =
          hook.kind === "file"
            ? yield* check(hook).pipe(
                Effect.zipRight(
                  execute(
                    hook.path,
                    resolve(hook.projectRoot, hook.path),
                    hook.projectRoot,
                    env,
                  ),
                ),
              )
            : yield* staged(hook, (file, dir) =>
                execute(hook.path, file, dir, env),
              )
        const failure = hookFailure(hook.path, result)
        return failure === undefined
          ? result.stdout
          : yield* Effect.fail(failure)
      })

    return PreRunHook.of({ check, run })
  }),
)
