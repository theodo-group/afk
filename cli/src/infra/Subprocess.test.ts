import { describe, it, expect } from "bun:test"
import { join } from "node:path"
import { Effect } from "effect"
import { Subprocess, makeSubprocessLive } from "./Subprocess.ts"

/**
 * `runInteractive` hands the child our own stdio, so where its stdout lands can
 * only be observed from outside the process. Each case therefore runs a tiny
 * program in a child of its own and reads back the two streams.
 */
const child = (mode: "table" | "json") => `
import { Effect } from "effect"
import { Subprocess, makeSubprocessLive } from "${join(import.meta.dir, "Subprocess.ts")}"

const program = Effect.gen(function* () {
  const sub = yield* Subprocess
  yield* sub.runInteractive("echo", ["the push refers to repository"])
})

await Effect.runPromise(program.pipe(Effect.provide(makeSubprocessLive("${mode}"))))
process.stdout.write('{"runId":"abc"}')
`

const runChild = async (mode: "table" | "json") => {
  // biome-ignore lint/plugin/no-bun-spawn: the test must watch the process's real stdout from outside it, which the Subprocess tag under test cannot do for itself
  const proc = Bun.spawn(["bun", "-e", child(mode)], {
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  await proc.exited
  return { stdout, stderr }
}

describe("makeSubprocessLive", () => {
  it("keeps an interactive child's chatter off stdout in json mode", async () => {
    const { stdout, stderr } = await runChild("json")

    expect(stderr).toContain("the push refers to repository")
    expect(stdout).not.toContain("the push refers to repository")
    // The whole point: what remains on stdout still parses.
    expect(JSON.parse(stdout)).toEqual({ runId: "abc" })
  })

  it("leaves the child on the terminal it was given in table mode", async () => {
    const { stdout, stderr } = await runChild("table")

    expect(stdout).toContain("the push refers to repository")
    expect(stderr).not.toContain("the push refers to repository")
  })
})

describe("runBounded", () => {
  const sub = Effect.runSync(
    Subprocess.pipe(Effect.provide(makeSubprocessLive("table"))),
  )
  const bounded = (script: string, timeoutMs = 5_000) =>
    Effect.runPromise(
      sub.runBounded("bash", ["-c", script], {
        timeoutMs,
        graceMs: 300,
        forwardStderr: false,
      }),
    )

  it("captures both streams and reports the exit code without failing", async () => {
    const r = await bounded("echo out; echo err >&2; exit 3")
    expect(r).toEqual({
      stdout: "out\n",
      stderr: "err\n",
      exitCode: 3,
      timedOut: false,
    })
  })

  it("stops a child that runs past its deadline, and says so", async () => {
    const started = Date.now()
    const r = await bounded("echo before >&2; sleep 30", 200)
    expect(r.timedOut).toBe(true)
    expect(r.stderr).toBe("before\n")
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it("stops what the child started too, not only the child", async () => {
    // `sleep` holds the pipes; were it spared, the read would wait it out.
    const started = Date.now()
    const r = await bounded("sleep 30 & wait", 200)
    expect(r.timedOut).toBe(true)
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it("does not wait on a background grandchild that holds the pipes", async () => {
    const started = Date.now()
    const r = await bounded("(sleep 3 &); echo done")
    expect(r.exitCode).toBe(0)
    expect(r.stdout).toBe("done\n")
    expect(Date.now() - started).toBeLessThan(5_000)
  })

  it("fails only when the child cannot be started", async () => {
    const exit = await Effect.runPromiseExit(
      sub.runBounded("/nonexistent/afk-hook", [], {
        timeoutMs: 1_000,
        graceMs: 100,
        forwardStderr: false,
      }),
    )
    expect(exit._tag).toBe("Failure")
  })
})
