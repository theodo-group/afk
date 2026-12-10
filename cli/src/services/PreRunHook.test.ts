import { afterAll, describe, expect, it } from "bun:test"
import { Effect, Either, Layer } from "effect"
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  PreRunHook,
  PreRunHookLive,
  hookEnv,
  hookFailure,
  parseHookOutput,
  pinnableHook,
  selectPreRunHook,
  stderrTail,
} from "./PreRunHook.ts"
import { makeSubprocessLive } from "../infra/Subprocess.ts"
import { HookError, UserError } from "../infra/Errors.ts"
import {
  PRE_RUN_HOOK_MAX_OUTPUT_BYTES,
  PRE_RUN_HOOK_MAX_PINNED_BYTES,
} from "../constants.ts"

const HOOK = "scripts/afk/pre-run.sh"

const refusal = (stdout: string, existing: ReadonlyArray<string> = []) => {
  const r = parseHookOutput(HOOK, stdout, existing)
  if (Either.isRight(r)) throw new Error("expected the output to be refused")
  return r.left
}

describe("hookEnv", () => {
  const base = {
    runId: "4c4ecbae-375e-4f1e-9b1a-000000000001",
    repo: "vinistoria",
    backend: "aws" as const,
    branch: "main",
    sha: "abc123",
    timeoutHours: 4,
    scheduled: false,
    backendEnv: {},
  }

  it("gives the generic variables of the contract", () => {
    expect(hookEnv(base)).toEqual({
      AFK_RUN_ID: "4c4ecbae-375e-4f1e-9b1a-000000000001",
      AFK_REPO: "vinistoria",
      AFK_BACKEND: "aws",
      AFK_BRANCH: "main",
      AFK_SHA: "abc123",
      AFK_TIMEOUT_HOURS: "4",
    })
  })

  it("marks a scheduled Run, and only a scheduled one", () => {
    expect(hookEnv({ ...base, scheduled: true }).AFK_SCHEDULED).toBe("1")
    expect("AFK_SCHEDULED" in hookEnv(base)).toBe(false)
  })

  it("adds what the Backend knows about the Run's placement", () => {
    const env = hookEnv({
      ...base,
      backendEnv: {
        AFK_AWS_SUBNET_ID: "subnet-a",
        AFK_AWS_REGION: "eu-west-3",
      },
    })
    expect(env.AFK_AWS_SUBNET_ID).toBe("subnet-a")
    expect(env.AFK_AWS_REGION).toBe("eu-west-3")
    expect(env.AFK_RUN_ID).toBe(base.runId)
  })

  it("keeps a fractional timeout as it was given", () => {
    expect(hookEnv({ ...base, timeoutHours: 0.5 }).AFK_TIMEOUT_HOURS).toBe(
      "0.5",
    )
  })
})

describe("parseHookOutput", () => {
  it("takes KEY=value lines, skipping blank lines and comments", () => {
    const r = parseHookOutput(
      HOOK,
      "# from the hook\nVINI_BRIDGE_HOST=remote\n\n  # indented\nVINI_WINRM_HOST=10.0.1.7\n",
      [],
    )
    expect(r).toEqual(
      Either.right([
        { name: "VINI_BRIDGE_HOST", value: "remote" },
        { name: "VINI_WINRM_HOST", value: "10.0.1.7" },
      ]),
    )
  })

  it("keeps the value as is: no quote removal, no expansion, = included", () => {
    const r = parseHookOutput(
      HOOK,
      `QUOTED="a b"\nDOLLAR=$HOME\nEQ=a=b\nEMPTY=\nSPACED= x \n`,
      [],
    )
    expect(r).toEqual(
      Either.right([
        { name: "QUOTED", value: '"a b"' },
        { name: "DOLLAR", value: "$HOME" },
        { name: "EQ", value: "a=b" },
        { name: "EMPTY", value: "" },
        { name: "SPACED", value: " x " },
      ]),
    )
  })

  it("accepts no output at all", () => {
    expect(parseHookOutput(HOOK, "", [])).toEqual(Either.right([]))
  })

  it("refuses a line with no =, without repeating it: it may be a value", () => {
    const e = refusal("OK=1\nghp_s3cr3tt0k3n\n")
    expect(e).toBeInstanceOf(UserError)
    expect(e.message).toContain("line 2 is not KEY=value: no `=`")
    expect(e.message).not.toContain("ghp_s3cr3tt0k3n")
  })

  it("drops a CRLF line ending from the value", () => {
    expect(parseHookOutput(HOOK, "HOST=10.0.0.5\r\nPORT=5985\r\n", [])).toEqual(
      Either.right([
        { name: "HOST", value: "10.0.0.5" },
        { name: "PORT", value: "5985" },
      ]),
    )
  })

  it("refuses a key outside [A-Za-z_][A-Za-z0-9_]*, without echoing its value", () => {
    const e = refusal("export TOKEN=s3cr3t\n1ABC=x\nA-B=y\n")
    expect(e.message).toContain("line 1 is not KEY=value")
    expect(e.message).toContain("line 2 is not KEY=value")
    expect(e.message).toContain("line 3 is not KEY=value")
    expect(e.message).not.toContain("s3cr3t")
  })

  it("refuses a key that starts with AFK_", () => {
    expect(refusal("AFK_RUN_ID=x\n").message).toContain("AFK_RUN_ID")
  })

  it("refuses a key set twice", () => {
    expect(refusal("A=1\nB=2\nA=3\n").message).toContain(
      "line 3: A is set twice",
    )
  })

  it("refuses a key the project's .afk.env already sets", () => {
    expect(
      refusal("VINI_WINRM_HOST=10.0.0.1\n", ["VINI_WINRM_HOST"]).message,
    ).toContain("VINI_WINRM_HOST is already set by .afk.env")
  })

  it("refuses stdout over the size limit", () => {
    const big = `BIG=${"x".repeat(PRE_RUN_HOOK_MAX_OUTPUT_BYTES)}\n`
    expect(refusal(big).message).toContain(
      `over the ${PRE_RUN_HOOK_MAX_OUTPUT_BYTES}-byte limit`,
    )
  })

  it("reports every problem at once", () => {
    const e = refusal("nope\nAFK_X=1\nA=1\nA=2\n")
    expect(e.message.split("\n  - ")).toHaveLength(4)
  })
})

describe("selectPreRunHook", () => {
  const pinnedHook = { path: HOOK, content: "#!/bin/sh\necho A=1\n" }

  it("runs nothing when the project has no hook", () => {
    expect(
      selectPreRunHook({
        pinned: undefined,
        configured: undefined,
        projectRoot: "/repo",
        skip: false,
      }),
    ).toBeUndefined()
  })

  it("runs the project's file when nothing is pinned", () => {
    expect(
      selectPreRunHook({
        pinned: undefined,
        configured: HOOK,
        projectRoot: "/repo",
        skip: false,
      }),
    ).toEqual({ kind: "file", path: HOOK, projectRoot: "/repo" })
  })

  it("runs the pinned copy, never the launching machine's config", () => {
    expect(
      selectPreRunHook({
        pinned: { preRunHook: pinnedHook },
        configured: "scripts/other.sh",
        projectRoot: "/tmp/project",
        skip: false,
      }),
    ).toEqual({ kind: "pinned", ...pinnedHook })
    expect(
      selectPreRunHook({
        pinned: { preRunHook: undefined },
        configured: "scripts/other.sh",
        projectRoot: "/tmp/project",
        skip: false,
      }),
    ).toBeUndefined()
  })

  it("runs nothing when asked to skip", () => {
    expect(
      selectPreRunHook({
        pinned: undefined,
        configured: HOOK,
        projectRoot: "/repo",
        skip: true,
      }),
    ).toBeUndefined()
  })
})

describe("hookFailure", () => {
  it("is nothing when the hook exited 0 in time", () => {
    expect(
      hookFailure(HOOK, { exitCode: 0, timedOut: false, stderr: "x" }),
    ).toBeUndefined()
  })

  it("reports a non-zero exit with the end of stderr", () => {
    const stderr = Array.from({ length: 30 }, (_, i) => `log ${i + 1}`).join(
      "\n",
    )
    const e = hookFailure(HOOK, { exitCode: 3, timedOut: false, stderr })
    expect(e).toBeInstanceOf(HookError)
    expect(e!.message.split("\n")[0]).toBe(
      `pre-run hook ${HOOK} failed (exit 3)`,
    )
    expect(e!.message).toContain("log 30")
    expect(e!.message).toContain("log 11")
    expect(e!.message).not.toContain("log 10\n")
  })

  it("reports a timeout as such, whatever the exit code", () => {
    const e = hookFailure(HOOK, { exitCode: 143, timedOut: true, stderr: "" })
    expect(e!.message).toBe(
      `pre-run hook ${HOOK} ran past 120s and was stopped`,
    )
  })
})

describe("stderrTail", () => {
  it("keeps the last lines, trailing blank lines dropped", () => {
    expect(stderrTail("a\nb\nc\n\n", 2)).toBe("b\nc")
    expect(stderrTail("", 20)).toBe("")
  })
})

describe("pinnableHook", () => {
  it("pins a hook within the size limit", () => {
    expect(pinnableHook(HOOK, "#!/bin/sh\n")).toEqual(
      Either.right({ path: HOOK, content: "#!/bin/sh\n" }),
    )
  })

  it("refuses one over it", () => {
    const r = pinnableHook(HOOK, "x".repeat(PRE_RUN_HOOK_MAX_PINNED_BYTES + 1))
    expect(Either.isLeft(r)).toBe(true)
  })

  it("refuses one without a #! line, which the Scheduler could not start", () => {
    const r = pinnableHook(HOOK, "echo A=1\n")
    expect(Either.isLeft(r) && r.left.message).toContain("`#!` line")
  })
})

describe("PreRunHookLive", () => {
  const root = mkdtempSync(join(tmpdir(), "afk-hook-test-"))
  afterAll(() => rmSync(root, { recursive: true, force: true }))

  const script = (name: string, body: string, executable = true) => {
    writeFileSync(join(root, name), `#!/usr/bin/env bash\n${body}\n`)
    if (executable) chmodSync(join(root, name), 0o755)
    return name
  }
  const layer = PreRunHookLive.pipe(Layer.provide(makeSubprocessLive("table")))
  const hooks = Effect.runSync(PreRunHook.pipe(Effect.provide(layer)))
  const runFile = (path: string, env: Record<string, string> = {}) =>
    Effect.runPromise(
      hooks
        .run({ hook: { kind: "file", path, projectRoot: root }, env })
        .pipe(Effect.either),
    )

  it("runs the file in place, from the project root, with afk's variables", async () => {
    const path = script("ok.sh", 'echo "HERE=$PWD"; echo "ID=$AFK_RUN_ID"')
    const r = await runFile(path, { AFK_RUN_ID: "run-1" })
    expect(r).toEqual(Either.right(`HERE=${realpathSync(root)}\nID=run-1\n`))
  })

  it("refuses a hook that does not exist", async () => {
    const r = await runFile("missing.sh")
    expect(Either.isLeft(r) && r.left).toBeInstanceOf(UserError)
  })

  it("refuses a hook that is not executable, hinting chmod +x", async () => {
    const path = script("noexec.sh", "echo A=1", false)
    const r = await runFile(path)
    if (Either.isRight(r)) throw new Error("expected a refusal")
    expect(r.left).toBeInstanceOf(UserError)
    expect((r.left as UserError).hint).toBe(`chmod +x ${path}`)
  })

  it("fails a hook that exits non-zero with a HookError, not a UserError", async () => {
    const path = script("fail.sh", "echo 'no capacity' >&2; exit 4")
    const r = await runFile(path)
    if (Either.isRight(r)) throw new Error("expected a failure")
    expect(r.left).toBeInstanceOf(HookError)
    expect(r.left.message).toContain("failed (exit 4)")
    expect(r.left.message).toContain("no capacity")
  })

  it("runs a pinned copy from a private directory, and removes it after", async () => {
    const before = readdirSync(tmpdir()).filter((f) =>
      f.startsWith("afk-pre-run-"),
    ).length
    const r = await Effect.runPromise(
      hooks.run({
        hook: {
          kind: "pinned",
          path: "scripts/afk/pre-run.sh",
          content:
            '#!/usr/bin/env bash\necho "MODE=$(stat -f %Lp "$0" 2>/dev/null || stat -c %a "$0")"\necho "NAME=$(basename "$0")"\necho "CWD_IS_HOME=$([ "$(pwd -P)" = "$(cd "$(dirname "$0")" && pwd -P)" ] && echo yes)"\n',
        },
        env: {},
      }),
    )
    expect(r).toBe("MODE=700\nNAME=pre-run.sh\nCWD_IS_HOME=yes\n")
    const after = readdirSync(tmpdir()).filter((f) =>
      f.startsWith("afk-pre-run-"),
    ).length
    expect(after).toBe(before)
  })

  it("removes the private directory even when the copy cannot be written", async () => {
    const count = () =>
      readdirSync(tmpdir()).filter((f) => f.startsWith("afk-pre-run-")).length
    const before = count()
    // a path with no file name stages onto the directory itself: EISDIR
    const r = await Effect.runPromise(
      hooks
        .run({
          hook: { kind: "pinned", path: "/", content: "#!/bin/sh\n" },
          env: {},
        })
        .pipe(Effect.either),
    )
    expect(Either.isLeft(r) && r.left).toBeInstanceOf(HookError)
    expect(count()).toBe(before)
  })

  it("refuses a hook it cannot inspect with a UserError, not a defect", async () => {
    const r = await runFile(`${"x".repeat(300)}.sh`)
    expect(Either.isLeft(r) && r.left).toBeInstanceOf(UserError)
  })

  it("passes a pinned hook without checking a file", async () => {
    const r = await Effect.runPromise(
      hooks
        .check({ kind: "pinned", path: "gone.sh", content: "#!/bin/sh\n" })
        .pipe(Effect.either),
    )
    expect(Either.isRight(r)).toBe(true)
  })
})
