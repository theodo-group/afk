import { Options } from "@effect/cli"
import type { PreRunHookReport } from "../services/RunService.ts"

/** `--no-pre-run-hook`, shared by `afk run` and `afk session`. */
export const noPreRunHook = Options.boolean("no-pre-run-hook").pipe(
  Options.withDescription(
    "launch without running `hooks.preRun` from afk.config.json, for a Run that does not need what the hook provides",
  ),
)

/**
 * The launch report's line for a hook that ran: the names it added, never
 * their values. Empty when no hook ran, which the reports filter out.
 */
export const preRunHookLine = (hook: PreRunHookReport | undefined): string =>
  hook === undefined
    ? ""
    : `  pre-run hook ${hook.path}: added ${hook.addedEnv.join(", ") || "nothing"}`
