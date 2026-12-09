import { Cause, Data, Option } from "effect"

export class UserError extends Data.TaggedError("UserError")<{
  readonly message: string
  readonly hint?: string
}> {}

export class SubprocessError extends Data.TaggedError("SubprocessError")<{
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}> {
  override get message(): string {
    return `\`${this.command} ${this.args.join(" ")}\` failed (exit ${this.exitCode}): ${this.stderr.trim() || this.stdout.trim()}`
  }
}

export class ParseError extends Data.TaggedError("ParseError")<{
  readonly source: string
  readonly cause: unknown
}> {
  override get message(): string {
    return `Failed to parse ${this.source}: ${String(this.cause)}`
  }
}

export class AwsError extends Data.TaggedError("AwsError")<{
  readonly operation: string
  readonly code?: string
  readonly message: string
}> {}

export class DockerError extends Data.TaggedError("DockerError")<{
  readonly operation: string
  readonly message: string
}> {}

export class GitError extends Data.TaggedError("GitError")<{
  readonly operation: string
  readonly message: string
}> {}

export class ConfigError extends Data.TaggedError("ConfigError")<{
  readonly path: string
  readonly message: string
}> {}

/**
 * Generic Cloudflare-side failure (HTTP/WSS/CF-API). Distinct from AwsError so
 * the AWS error channels in the abstract Compute/SecretStore/etc. interfaces
 * can keep their narrow types while the CF Backend reports its own failures.
 */
export class CloudflareError extends Data.TaggedError("CloudflareError")<{
  readonly operation: string
  readonly status?: number
  readonly message: string
}> {}

/**
 * Generic GCP-side failure (gcloud CLI / Google API). Distinct from AwsError so
 * the abstract Compute/SecretStore/etc. interfaces keep stable error channels —
 * each backend contributes its own member to the union the callers see.
 */
export class GcpError extends Data.TaggedError("GcpError")<{
  readonly operation: string
  readonly message: string
}> {}

export class AzureError extends Data.TaggedError("AzureError")<{
  readonly operation: string
  readonly message: string
}> {}

/**
 * A [[pre-run-hook|Pre-run Hook]] ran and did not succeed: a non-zero exit, a
 * timeout, or a script that could not be staged to run. Deliberately not a
 * `UserError`: a hook can fail for a passing reason — no capacity for the VM it
 * starts — so the Scheduler retries it within its budget, as it would a
 * refused launch. A hook that cannot be found, or whose output breaks the
 * contract, is a `UserError` instead.
 */
export class HookError extends Data.TaggedError("HookError")<{
  /** The hook as the project names it, e.g. `scripts/afk/pre-run.sh`. */
  readonly path: string
  /** What happened, completing "pre-run hook <path> …". */
  readonly reason: string
  /** The last lines of the hook's stderr, which is where it explains itself. */
  readonly stderrTail: string
}> {
  override get message(): string {
    const head = `pre-run hook ${this.path} ${this.reason}`
    return this.stderrTail.length === 0
      ? head
      : `${head}\nits stderr ended with:\n${this.stderrTail
          .split("\n")
          .map((l) => `  ${l}`)
          .join("\n")}`
  }
}

export type AfkError =
  | UserError
  | HookError
  | SubprocessError
  | ParseError
  | AwsError
  | DockerError
  | GitError
  | ConfigError
  | CloudflareError
  | GcpError
  | AzureError

/**
 * The single render point for a failed program. A tagged failure (an AfkError,
 * or a @effect/cli ValidationError) becomes `error: <message>` plus an optional
 * `hint:` line; anything else (a defect, an interrupt) falls back to the cause's
 * own string. Called by the top-level `catchAllCause` in `cli.ts`, so the
 * failure channel is `unknown` — the CLI's own errors widen the program's `E`.
 */
export const renderCause = (cause: Cause.Cause<unknown>): string => {
  const failure = Cause.failureOption(cause)
  if (Option.isNone(failure)) return Cause.pretty(cause)
  const err = failure.value
  if (typeof err !== "object" || err === null || !("_tag" in err))
    return Cause.pretty(cause)
  const tagged = err as { _tag: string; message?: string; hint?: string }
  const head = tagged.message ?? tagged._tag
  const tail = tagged.hint ? `\nhint: ${tagged.hint}` : ""
  return `error: ${head}${tail}`
}
