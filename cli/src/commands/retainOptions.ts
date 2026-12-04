import { Options } from "@effect/cli"
import { Effect } from "effect"
import { UserError } from "../infra/Errors.ts"

/**
 * `--retain` / `--no-retain`, shared by `afk run` and `afk session`. Two flags
 * rather than one negatable boolean because `@effect/cli` cannot tell an absent
 * boolean from a false one, and absent is what lets `afk.config.json`'s
 * `retain` decide.
 */
export const retainOptions = (retainDescription: string) => ({
  retain: Options.boolean("retain").pipe(
    Options.withDescription(retainDescription),
  ),
  noRetain: Options.boolean("no-retain").pipe(
    Options.withDescription(
      "do not retain this Run, overriding `retain: true` in afk.config.json",
    ),
  ),
})

/** undefined ⇒ neither flag given, so the project's `retain` setting applies. */
export const resolveRetainFlags = (flags: {
  readonly retain: boolean
  readonly noRetain: boolean
}): Effect.Effect<boolean | undefined, UserError> =>
  flags.retain && flags.noRetain
    ? Effect.fail(
        new UserError({
          message: "--retain and --no-retain cannot be combined.",
        }),
      )
    : Effect.succeed(flags.retain ? true : flags.noRetain ? false : undefined)
