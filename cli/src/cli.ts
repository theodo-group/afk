#!/usr/bin/env bun
import { Command, Options } from "@effect/cli"
import { Effect, Layer, Logger, LogLevel } from "effect"
import { FetchHttpClient } from "@effect/platform"
import { BunContext, BunRuntime } from "@effect/platform-bun"

import { makeSubprocessLive } from "./infra/Subprocess.ts"
import { renderCause } from "./infra/Errors.ts"
import {
  exitCodeOf,
  HANDLED_SIGNALS,
  type HandledSignal,
} from "./infra/ExitCode.ts"
import { makeOutputLive, Output } from "./infra/Output.ts"
import { consoleLogger } from "./infra/Logger.ts"

import { GitLive } from "./adapters/Git.ts"
import { DockerLive } from "./adapters/Docker.ts"
import { TerraformLive } from "./adapters/Terraform.ts"
import { StsLive } from "./adapters/aws/Sts.ts"
import { SsmLive } from "./adapters/aws/Ssm.ts"
import { LogsLive } from "./adapters/aws/Logs.ts"
import { EcrLive } from "./adapters/aws/Ecr.ts"
import { IamLive } from "./adapters/aws/Iam.ts"
import { S3Live } from "./adapters/aws/S3.ts"
import { Ec2Live } from "./adapters/aws/Ec2.ts"
import { DynamoDbLive } from "./adapters/aws/DynamoDb.ts"
import { GcpAuthLive } from "./adapters/gcp/Auth.ts"
import { GceLive } from "./adapters/gcp/Gce.ts"
import { ArtifactRegistryLive } from "./adapters/gcp/ArtifactRegistry.ts"
import { SecretManagerLive } from "./adapters/gcp/SecretManager.ts"
import { CloudLoggingLive } from "./adapters/gcp/CloudLogging.ts"
import { FirestoreLive } from "./adapters/gcp/Firestore.ts"
import { GcsLive } from "./adapters/gcp/Gcs.ts"
import { GcpIamLive } from "./adapters/gcp/Iam.ts"
import { AzAuthLive } from "./adapters/azure/AzAuth.ts"
import { AzVmLive } from "./adapters/azure/AzVm.ts"
import { AcrLive } from "./adapters/azure/Acr.ts"
import { KeyVaultLive } from "./adapters/azure/KeyVault.ts"
import { AzStorageLive } from "./adapters/azure/AzStorage.ts"
import { AzRbacLive } from "./adapters/azure/AzRbac.ts"

import { ConfigServiceLive } from "./services/ConfigService.ts"
import { BuildServiceLive } from "./services/BuildService.ts"
import { HistoryServiceLive } from "./services/HistoryService.ts"
import { RunServiceLive } from "./services/RunService.ts"
import { PreRunHookLive } from "./services/PreRunHook.ts"
import { ScheduleServiceLive } from "./services/ScheduleService.ts"
import { SchedulerLive } from "./services/Scheduler.ts"
import { BootstrapServiceLive } from "./services/BootstrapService.ts"

import { AwsBackendLive } from "./backends/aws/index.ts"
import { CloudflareBackendLive } from "./backends/cloudflare/index.ts"
import { LocalBackendLive } from "./backends/local/index.ts"
import { GcpBackendLive } from "./backends/gcp/index.ts"
import { AzureBackendLive } from "./backends/azure/index.ts"
import { loadProjectDotenv, pickBackendName } from "./projectConfig.ts"

import { init } from "./commands/init.ts"
import { provision } from "./commands/provision.ts"
import { destroy } from "./commands/destroy.ts"
import { doctor } from "./commands/doctor.ts"
import { config as configCmd } from "./commands/config.ts"
import { build } from "./commands/build.ts"
import { golden } from "./commands/golden/index.ts"
import { run } from "./commands/run.ts"
import { session } from "./commands/session.ts"
import { ls } from "./commands/ls.ts"
import { logs } from "./commands/logs.ts"
import { sessionArtifact } from "./commands/session-artifact.ts"
import { attach } from "./commands/attach.ts"
import { kill } from "./commands/kill.ts"
import { history } from "./commands/history.ts"
import { schedule } from "./commands/schedule/index.ts"
import { secrets } from "./commands/secrets/index.ts"
import { team } from "./commands/team/index.ts"

// ---------- Global options ----------
const json = Options.boolean("json").pipe(
  Options.withDescription("emit machine-readable JSON instead of tables"),
)
const verbose = Options.boolean("verbose", { aliases: ["v"] }).pipe(
  Options.withDescription("debug logging"),
)
const quiet = Options.boolean("quiet", { aliases: ["q"] }).pipe(
  Options.withDescription("errors only"),
)
const local = Options.boolean("local").pipe(
  Options.withDescription(
    "run this command against the Local Backend (your own Docker daemon), overriding the persisted backend for this invocation",
  ),
)

// ---------- Layers ----------
//
// Layer composition (bottom to top):
//
//   Subprocess (infra)
//     └── adapter layer (Git, Docker, Terraform, AWS SDK clients, gcloud, …)
//           └── ConfigService
//                 └── Backend layer (<Backend>BackendLive — aws, cloudflare,
//                      gcp, azure, or local, picked by pickBackendName() — provides
//                      every abstract service tag: Compute, ImageRegistry,
//                      SecretStore, LogStore, RunHistory, ScheduleStore,
//                      GoldenImageStore, …)
//                      └── BuildService (cross-cutting, uses ImageRegistry)
//                            └── orchestrating services (RunService,
//                                 HistoryService, then ScheduleService +
//                                 Scheduler) + Bootstrap
//
// Developer-facing secret CRUD goes straight to the SecretStore tag the Backend
// provides — there is no SecretService facade.
//
// To add another Backend, write its `<New>BackendLive` aggregate and add one
// branch to the `backendLayer` dispatch below.

// The mode is read off argv here rather than taken from the parsed options: the
// layers are built before @effect/cli parses anything, and `makeSubprocessLive`
// needs it to decide where an inherited child's stdout goes (Subprocess.ts).
// `program` below reads the same argv for `makeOutputLive`.
const outputMode = process.argv.includes("--json") ? "json" : "table"

const infraLayer = makeSubprocessLive(outputMode)

const adaptersLayer = Layer.mergeAll(
  GitLive,
  DockerLive,
  TerraformLive,
  StsLive,
  SsmLive,
  LogsLive,
  EcrLive,
  IamLive,
  S3Live,
  Ec2Live,
  DynamoDbLive,
  GcpAuthLive,
  GceLive,
  ArtifactRegistryLive,
  SecretManagerLive,
  CloudLoggingLive,
  FirestoreLive,
  GcsLive,
  GcpIamLive,
  AzAuthLive,
  AzVmLive,
  AcrLive,
  KeyVaultLive,
  AzStorageLive,
  AzRbacLive,
).pipe(Layer.provideMerge(infraLayer))

const configLayer = ConfigServiceLive.pipe(Layer.provideMerge(adaptersLayer))

loadProjectDotenv()

const backendName = pickBackendName()

// The backend aggregates declare different external deps (AWS adapters vs.
// gcloud vs. az vs. Docker + Subprocess), so we can't take a single `pipe(Layer.provideMerge)`
// expression with a union value — TypeScript can't unify the two RIn shapes.
// Instead we branch and produce two fully-resolved backend layers; the
// downstream pipeline is identical from there.
const backendLayer =
  backendName === "cloudflare"
    ? CloudflareBackendLive.pipe(Layer.provideMerge(configLayer))
    : backendName === "local"
      ? LocalBackendLive.pipe(Layer.provideMerge(configLayer))
      : backendName === "gcp"
        ? GcpBackendLive.pipe(Layer.provideMerge(configLayer))
        : backendName === "azure"
          ? AzureBackendLive.pipe(Layer.provideMerge(configLayer))
          : AwsBackendLive.pipe(Layer.provideMerge(configLayer))
const buildLayer = Layer.mergeAll(BuildServiceLive, PreRunHookLive).pipe(
  Layer.provideMerge(backendLayer),
)
const runLayer = RunServiceLive.pipe(Layer.provideMerge(buildLayer))
const historyLayer = HistoryServiceLive.pipe(Layer.provideMerge(runLayer))
// The Scheduler sits above RunService (it launches Runs) and HistoryService
// (it reads their outcomes); ScheduleService sits beside it on the same tags.
const scheduleLayer = Layer.mergeAll(ScheduleServiceLive, SchedulerLive).pipe(
  Layer.provideMerge(historyLayer),
)
const AppLive = BootstrapServiceLive.pipe(Layer.provideMerge(scheduleLayer))

// ---------- Root command ----------
const rootCommand = Command.make("afk", { json, verbose, quiet, local }, () =>
  Effect.gen(function* () {
    const out = yield* Output
    yield* out.print("Run `afk --help` for available commands.")
  }),
).pipe(
  Command.withSubcommands([
    init,
    provision,
    destroy,
    doctor,
    configCmd,
    build,
    golden,
    run,
    session,
    ls,
    logs,
    sessionArtifact,
    attach,
    kill,
    history,
    schedule,
    secrets,
    team,
  ]),
)

const cli = Command.run(rootCommand, {
  name: "afk",
  version: "0.0.0",
})

const program = Effect.gen(function* () {
  const rawArgv = process.argv
  const isVerbose = rawArgv.includes("--verbose") || rawArgv.includes("-v")
  const isQuiet = rawArgv.includes("--quiet") || rawArgv.includes("-q")

  // `--local` is consumed before the runtime by pickBackendName() (it selects
  // the Backend layer), so the @effect/cli parser must never see it. Strip it
  // here rather than declaring it on every command: that lets `--local` appear
  // anywhere on the line (`afk run --local <cmd>` as well as `afk --local run`)
  // without a variadic-args command swallowing it as a literal argument.
  const argv = rawArgv.filter((a) => a !== "--local")

  const OutputLive = makeOutputLive(outputMode)
  const level = isQuiet
    ? LogLevel.Error
    : isVerbose
      ? LogLevel.Debug
      : LogLevel.Info

  // OutputLive is provided *outside* AppLive: backend layers (e.g. the
  // Provisioner) stream progress through the Output tag, so AppLive carries an
  // Output requirement that this outer provide satisfies.
  yield* cli(argv).pipe(
    Effect.provide(AppLive),
    Effect.provide(OutputLive),
    Effect.provide(BunContext.layer),
    Effect.provide(FetchHttpClient.layer),
    Effect.provide(consoleLogger),
    Logger.withMinimumLogLevel(level),
  )
})

// registered before runMain's own handlers, so the signal is known by the
// time its teardown picks the exit code.
let signal: HandledSignal | undefined
HANDLED_SIGNALS.forEach((s) =>
  process.once(s, () => {
    signal ??= s
  }),
)

BunRuntime.runMain(
  program.pipe(
    Effect.catchAllCause((cause) =>
      Effect.sync(() => {
        console.error(renderCause(cause))
        process.exit(1)
      }),
    ),
  ),
  {
    teardown: (exit, onExit) => onExit(exitCodeOf(exit, signal)),
    // runMain otherwise installs Effect's pretty logger alongside ours, and it
    // writes to stdout: every warning printed twice, and `--json` output
    // prefixed with a WARN line — which is what the Scheduler Lambda posts back
    // as its response. `consoleLogger` is the one sink, on stderr.
    disablePrettyLogger: true,
  },
)
