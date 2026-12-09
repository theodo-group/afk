import { Context, Effect, Layer } from "effect"
import { SubprocessError, ParseError } from "./Errors.ts"

export interface RunOptions {
  readonly cwd?: string
  readonly env?: Record<string, string>
  readonly stdin?: string
  readonly inheritStdio?: boolean
}

export interface RunResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

export interface BoundedRunOptions {
  readonly cwd?: string
  readonly env?: Record<string, string>
  /** Stop the child once it has run this long. */
  readonly timeoutMs: number
  /**
   * Between SIGTERM and SIGKILL when the child has to be stopped, and how long
   * its output may trail its exit before afk stops reading.
   */
  readonly graceMs: number
  /** Copy the child's stderr to ours as it arrives, as well as capturing it. */
  readonly forwardStderr: boolean
}

export interface BoundedRunResult extends RunResult {
  /** The child ran past `timeoutMs` and was stopped. */
  readonly timedOut: boolean
}

export class Subprocess extends Context.Tag("Subprocess")<
  Subprocess,
  {
    readonly run: (
      command: string,
      args: ReadonlyArray<string>,
      options?: RunOptions,
    ) => Effect.Effect<RunResult, SubprocessError>

    readonly runJson: <T = unknown>(
      command: string,
      args: ReadonlyArray<string>,
      options?: RunOptions,
    ) => Effect.Effect<T, SubprocessError | ParseError>

    /** Inherits stdio so the child owns the TTY (interactive shells). */
    readonly runInteractive: (
      command: string,
      args: ReadonlyArray<string>,
      options?: RunOptions,
    ) => Effect.Effect<void, SubprocessError>

    /**
     * Long-lived inherited-stdio process (log follows, attaches) that is killed
     * when the surrounding Effect is interrupted — e.g. when a streamer stops
     * its tail because the Run reached a terminal state, or on Ctrl-C. Unlike
     * `runInteractive` (which leaks the child past interruption), `stream`
     * registers a finalizer that terminates the child.
     */
    readonly stream: (
      command: string,
      args: ReadonlyArray<string>,
      options?: RunOptions,
    ) => Effect.Effect<void, SubprocessError>

    /**
     * Captured run with a deadline, for code afk does not own — a project's
     * [[pre-run-hook|Pre-run Hook]]. The child leads its own process group, so
     * stopping it stops what it started too: SIGTERM to the group, then
     * SIGKILL after `graceMs`. Interrupting the surrounding Effect stops it the
     * same way.
     *
     * Never fails on how the child ended: a non-zero exit and a timeout are
     * both reported, and the caller decides what they mean. It fails only when
     * the child could not be started.
     */
    readonly runBounded: (
      command: string,
      args: ReadonlyArray<string>,
      options: BoundedRunOptions,
    ) => Effect.Effect<BoundedRunResult, SubprocessError>
  }
>() {}

/**
 * Drain a pipe into memory, optionally echoing each chunk, until it closes or
 * `stop` aborts. Never rejects: a pipe cut short is just a shorter capture.
 */
const collect = (
  pipe: ReadableStream<Uint8Array>,
  stop: AbortSignal,
  echo?: (chunk: Uint8Array) => void,
) => {
  const chunks: Array<Uint8Array> = []
  const done = pipe
    .pipeTo(
      new WritableStream({
        write: (chunk) => {
          chunks.push(chunk)
          echo?.(chunk)
        },
      }),
      { signal: stop },
    )
    .catch(() => undefined)
  return { done, text: () => Buffer.concat(chunks).toString("utf8") }
}

const spawnBounded = (
  command: string,
  args: ReadonlyArray<string>,
  options: BoundedRunOptions,
) =>
  Effect.try({
    try: () =>
      // biome-ignore lint/plugin/no-bun-spawn: this file is the single sanctioned home for Bun.spawn (code-style.md §5)
      Bun.spawn([command, ...args], {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        // Its own session, hence its own process group: a hook blocked in a
        // child (`aws … wait`) would otherwise outlive the hook we stopped,
        // and keep our pipes open with it.
        detached: true,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }),
    catch: (cause) =>
      new SubprocessError({
        command,
        args,
        exitCode: -1,
        stdout: "",
        stderr: String(cause),
      }),
  })

const runBounded = (
  command: string,
  args: ReadonlyArray<string>,
  options: BoundedRunOptions,
): Effect.Effect<BoundedRunResult, SubprocessError> =>
  spawnBounded(command, args, options).pipe(
    Effect.flatMap((proc) =>
      Effect.async<BoundedRunResult>((resume) => {
        const signalGroup = (signal: NodeJS.Signals) => {
          try {
            process.kill(-proc.pid, signal)
          } catch {
            /* the whole group is already gone */
          }
        }
        const stop = () => {
          signalGroup("SIGTERM")
          setTimeout(() => signalGroup("SIGKILL"), options.graceMs)
        }

        const reading = new AbortController()
        const stdout = collect(proc.stdout, reading.signal)
        const stderr = collect(
          proc.stderr,
          reading.signal,
          options.forwardStderr ? (c) => process.stderr.write(c) : undefined,
        )
        const deadline = { hit: false }
        const timer = setTimeout(() => {
          deadline.hit = true
          stop()
        }, options.timeoutMs)

        proc.exited.then((exitCode) => {
          clearTimeout(timer)
          // A grandchild left in the background can hold the pipes open long
          // after the child is gone — and with them this process, which would
          // not exit while it reads. What it has not written by then is
          // dropped.
          const drain = setTimeout(() => reading.abort(), options.graceMs)
          return Promise.all([stdout.done, stderr.done]).then(() => {
            clearTimeout(drain)
            resume(
              Effect.succeed({
                stdout: stdout.text(),
                stderr: stderr.text(),
                exitCode,
                timedOut: deadline.hit,
              }),
            )
          })
        })

        return Effect.promise(() => {
          clearTimeout(timer)
          stop()
          return proc.exited
        })
      }),
    ),
  )

const stream = (
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions = {},
): Effect.Effect<void, SubprocessError> =>
  Effect.async<void, SubprocessError>((resume) => {
    // biome-ignore lint/plugin/no-bun-spawn: this file is the single sanctioned home for Bun.spawn (code-style.md §5)
    const proc = Bun.spawn([command, ...args], {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    })
    proc.exited.then(
      (code) =>
        // 130/143 = SIGINT/SIGTERM: a deliberate stop, not a failure.
        resume(
          code === 0 || code === 130 || code === 143
            ? Effect.void
            : Effect.fail(
                new SubprocessError({
                  command,
                  args,
                  exitCode: code,
                  stdout: "",
                  stderr: "",
                }),
              ),
        ),
      (cause) =>
        resume(
          Effect.fail(
            new SubprocessError({
              command,
              args,
              exitCode: -1,
              stdout: "",
              stderr: String(cause),
            }),
          ),
        ),
    )
    return Effect.sync(() => {
      try {
        proc.kill()
      } catch {
        /* already gone */
      }
    })
  })

const spawn = (
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions = {},
  capture: boolean,
  // Where an INHERITED child's stdout goes. "inherit" is our own stdout, 2 is
  // our stderr — see `makeSubprocessLive`. Ignored when `capture` is true.
  inheritedStdout: "inherit" | 2 = "inherit",
): Effect.Effect<RunResult, SubprocessError> =>
  Effect.tryPromise({
    try: async () => {
      // biome-ignore lint/plugin/no-bun-spawn: this file is the single sanctioned home for Bun.spawn (code-style.md §5)
      const proc = Bun.spawn([command, ...args], {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        stdin: options.stdin ? "pipe" : capture ? "ignore" : "inherit",
        stdout: capture ? "pipe" : inheritedStdout,
        stderr: capture ? "pipe" : "inherit",
      })
      if (options.stdin && proc.stdin) {
        proc.stdin.write(options.stdin)
        proc.stdin.end()
      }
      const [stdout, stderr, exitCode] = await Promise.all([
        // `capture` is what made stdout a "pipe" above, but the stdio union now
        // admits a file descriptor, which Bun's types no longer narrow for us.
        capture
          ? new Response(proc.stdout as ReadableStream<Uint8Array>).text()
          : Promise.resolve(""),
        capture ? new Response(proc.stderr).text() : Promise.resolve(""),
        proc.exited,
      ])
      return { stdout, stderr, exitCode }
    },
    catch: (cause) =>
      new SubprocessError({
        command,
        args,
        exitCode: -1,
        stdout: "",
        stderr: String(cause),
      }),
  }).pipe(
    Effect.flatMap((result) =>
      result.exitCode === 0
        ? Effect.succeed(result)
        : Effect.fail(
            new SubprocessError({
              command,
              args,
              exitCode: result.exitCode,
              stdout: result.stdout,
              stderr: result.stderr,
            }),
          ),
    ),
  )

/**
 * `--json` promises a stdout that parses. But `runInteractive` hands the child
 * our own stdout, and build tooling writes to it: `docker push` opens with "The
 * push refers to repository [...]", which lands ahead of the JSON and makes the
 * whole stream unparseable for any programmatic caller.
 *
 * So in json mode an inherited child's stdout is redirected to fd 2 — the
 * developer still sees the build, and stdout carries nothing but our payload.
 *
 * `stream` is deliberately left alone: there the child's output IS the answer
 * (`afk logs --follow`), so diverting it would empty the stdout it exists to
 * fill.
 */
export const makeSubprocessLive = (
  mode: "table" | "json",
): Layer.Layer<Subprocess> => {
  const inheritedStdout = mode === "json" ? 2 : "inherit"
  return Layer.succeed(
    Subprocess,
    Subprocess.of({
      run: (command, args, options) => spawn(command, args, options, true),
      runJson: <T = unknown>(
        command: string,
        args: ReadonlyArray<string>,
        options?: RunOptions,
      ) =>
        spawn(command, args, options, true).pipe(
          Effect.flatMap((result) =>
            Effect.try({
              try: () => JSON.parse(result.stdout) as T,
              catch: (cause) =>
                new ParseError({
                  source: `${command} ${args.join(" ")}`,
                  cause,
                }),
            }),
          ),
        ),
      runInteractive: (command, args, options) =>
        spawn(command, args, options, false, inheritedStdout).pipe(
          Effect.asVoid,
        ),
      stream,
      runBounded,
    }),
  )
}

/** Human mode: every inherited child writes to the terminal it was given. */
export const SubprocessLive = makeSubprocessLive("table")

/** Helper for use inside services: succeed if the program is on PATH. */
export const checkBinary = (
  command: string,
): Effect.Effect<boolean, never, Subprocess> =>
  Effect.gen(function* () {
    const sub = yield* Subprocess
    return yield* sub.run("which", [command]).pipe(
      Effect.map(() => true),
      Effect.catchAll(() => Effect.succeed(false)),
    )
  })
