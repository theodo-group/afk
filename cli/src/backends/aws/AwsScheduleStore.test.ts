import { describe, expect, it } from "bun:test"
import { entryFromItem, itemFromEntry } from "./AwsScheduleStore.ts"
import type { StoredEntry } from "../../services/backend/ScheduleStore.ts"

/**
 * The row mapping is the one place an Entry can go missing without an error:
 * `entryFromItem` returns null for anything it cannot read, and the caller
 * filters those out silently. A round trip is what proves the two halves agree
 * on every field — including `trigger`, which crosses as a JSON string
 * because DynamoDB maps are outside the CLI's `AttrValue`.
 */
const full: StoredEntry = {
  scheduleId: "nightly-specs",
  entryId: "plan-contrat",
  state: "launched",
  trigger: { after: "spec-contrat", require: "success" },
  ref: "docs/contrat-spec",
  command:
    "node scripts/afk-claude/cli.ts --skip-model-check '/create-spec contrat'",
  image: "1234.dkr.ecr.eu-west-1.amazonaws.com/afk/cip:main-abc123def456",
  env: [
    {
      kind: "secret",
      name: "GITLAB_TOKEN",
      secretName: "gitlab-token-jjauzion",
    },
    { kind: "plain", name: "AFK_SKIP_SETUP", value: "1" },
  ],
  // Verbatim, placeholders and quotes included: the VM interpolates
  // ${AFK_COMMAND} and ${AFK_ENV_FILE} itself, so the row must not.
  composeContent: [
    "services:",
    "  agent:",
    "    image: ${AFK_IMAGE}",
    '    command: ["bash", "-lc", "bash scripts/afk-run.sh"]',
    '    env_file: ["${AFK_ENV_FILE}"]',
    "    environment:",
    '      AFK_COMMAND_INNER: "${AFK_COMMAND}"',
    "",
  ].join("\n"),
  preRunHook: {
    path: "scripts/afk/pre-run.sh",
    content:
      '#!/usr/bin/env bash\nset -euo pipefail\necho "VINI_WINRM_HOST=$(start-windows)"\n',
  },
  owner: "AROAEXAMPLE:jjauzion",
  timeoutHours: 24,
  onDemand: true,
  instanceType: "m6a.2xlarge",
  launchAttempts: 0,
  submittedAt: "2026-10-02T20:00:00.000Z",
  notBefore: "2026-10-02T23:00:00.000Z",
  runId: "4c4ecbae-375e-4f1e-9b1a-000000000001",
  launchedAt: "2026-10-02T23:00:05.000Z",
  settledAt: "2026-10-03T01:00:00.000Z",
  outcome: "failure",
  reason: "Run 4c4ecbae exited 7",
  withdrawnAt: "2026-10-03T00:30:00.000Z",
}

/** Only what submit writes: every optional absent. */
const minimal: StoredEntry = {
  scheduleId: "nightly-specs",
  entryId: "spec-contrat",
  state: "pending",
  trigger: { at: "2026-10-02T23:00:00Z" },
  ref: "docs/contrat-spec",
  command: "echo hi",
  image: "1234.dkr.ecr.eu-west-1.amazonaws.com/afk/cip:main-abc123def456",
  env: [],
  owner: "AROAEXAMPLE:jjauzion",
  timeoutHours: 4,
  onDemand: false,
  launchAttempts: 0,
  submittedAt: "2026-10-02T20:00:00.000Z",
}

describe("the schedule row mapping", () => {
  it("round-trips a fully-populated Entry", () => {
    expect(entryFromItem(itemFromEntry(full))).toEqual(full)
  })

  it("round-trips an Entry with every optional absent, adding no keys", () => {
    const back = entryFromItem(itemFromEntry(minimal))
    expect(back).toEqual(minimal)
    expect(Object.keys(back!).sort()).toEqual(Object.keys(minimal).sort())
  })

  it("round-trips each trigger kind through the JSON string hop", () => {
    const triggers = [
      { at: "2026-10-02T23:00:00Z" },
      { cron: "0 23 * * *" },
      { after: "2h" },
      { after: "spec-contrat" },
      { after: "spec-contrat", require: "success" as const },
    ]
    for (const trigger of triggers) {
      expect(
        entryFromItem(itemFromEntry({ ...minimal, trigger }))?.trigger,
      ).toEqual(trigger)
    }
  })

  it("carries the launch-retry bookkeeping both ways", () => {
    const refused = {
      ...full,
      state: "pending" as const,
      launchAttempts: 2,
      lastError: "InsufficientInstanceCapacity",
    }
    const back = entryFromItem(itemFromEntry(refused))
    expect(back?.launchAttempts).toBe(2)
    expect(back?.lastError).toBe("InsufficientInstanceCapacity")
    expect(back?.state).toBe("pending")
  })

  it("reads a row written before launch_attempts existed as zero attempts", () => {
    const { launch_attempts: _dropped, ...legacy } = itemFromEntry(full)
    const back = entryFromItem(legacy)
    expect(back?.launchAttempts).toBe(0)
    expect(back?.lastError).toBeUndefined()
  })

  it("reads a row written before Entries carried an environment, not null", () => {
    // The most load-bearing assertion in this file. `listOf` filters nulls
    // *silently*, so decoding an absent `env` as a failure would empty the
    // whole table out of `ls` and out of the tick with nothing reported
    // anywhere — every Schedule submitted before this change, gone.
    const { env: _dropped, ...legacy } = itemFromEntry(full)
    const back = entryFromItem(legacy)
    expect(back).not.toBeNull()
    expect(back?.env).toEqual([])
  })

  it("keeps a corrupt environment from launching a Run on a guess", () => {
    // Present-but-unreadable is the opposite case: nothing here can say what
    // credentials the Entry wanted, so the row is dropped rather than run with
    // whatever survives.
    expect(
      entryFromItem({ ...itemFromEntry(full), env: { S: "[not json" } }),
    ).toBeNull()
    expect(
      entryFromItem({
        ...itemFromEntry(full),
        env: { S: '[{"kind":"what"}]' },
      }),
    ).toBeNull()
  })

  it("drops a row it cannot read rather than guessing at it", () => {
    expect(entryFromItem({})).toBeNull()
    // A trigger that is no longer valid JSON, or no longer a Trigger.
    expect(
      entryFromItem({ ...itemFromEntry(minimal), trigger: { S: "{not json" } }),
    ).toBeNull()
    expect(
      entryFromItem({
        ...itemFromEntry(minimal),
        trigger: { S: '{"nope":1}' },
      }),
    ).toBeNull()
    // An unknown state is not silently coerced to pending.
    expect(
      entryFromItem({ ...itemFromEntry(minimal), state: { S: "hibernating" } }),
    ).toBeNull()
  })

  it("stores a pinned pre-run hook as two attributes, and reads it back", () => {
    const item = itemFromEntry(full)
    expect(item.pre_run_hook_path).toEqual({ S: "scripts/afk/pre-run.sh" })
    expect(item.pre_run_hook).toEqual({ S: full.preRunHook!.content })
    expect(entryFromItem(item)?.preRunHook).toEqual(full.preRunHook)
  })

  it("reads a row written before Entries carried a hook as having none", () => {
    const {
      pre_run_hook: _content,
      pre_run_hook_path: _path,
      ...legacy
    } = itemFromEntry(full)
    const back = entryFromItem(legacy)
    expect(back).not.toBeNull()
    expect(back?.preRunHook).toBeUndefined()
  })

  it("runs a stored script even if its path label went missing", () => {
    const { pre_run_hook_path: _path, ...partial } = itemFromEntry(full)
    expect(entryFromItem(partial)?.preRunHook?.content).toBe(
      full.preRunHook!.content,
    )
  })
})
