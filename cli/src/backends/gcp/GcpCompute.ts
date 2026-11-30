import { Effect, Layer, Option } from "effect"
import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { Gce } from "../../adapters/gcp/Gce.ts"
import { Auth } from "../../adapters/gcp/Auth.ts"
import { Subprocess } from "../../infra/Subprocess.ts"
import { resolveGcpNetworkPlacement } from "./GcpNetworkPlacement.ts"
import { ConfigService } from "../../services/ConfigService.ts"
import { GoldenImageStore } from "../../services/backend/GoldenImage.ts"
import { RunHistory } from "../../services/backend/RunHistory.ts"
import {
  Compute,
  type AttachOptions,
  type PreparedRun,
  type StartInput,
} from "../../services/backend/Compute.ts"
import { GcpError, UserError } from "../../infra/Errors.ts"
import type { Run } from "../../schema/Run.ts"
import { injectGcpLogging } from "../../services/Compose.ts"
import {
  DEFAULT_MAIN_SERVICE,
  DEFAULT_RETENTION_DAYS,
  GCP_DEFAULT_REGION,
  GCP_DEFAULT_ZONE,
  GCP_GOLDEN_IMAGE_FAMILY,
  GCP_LABEL_MANAGED,
  GCP_LABEL_OWNER,
  VM_AFK_DIR,
  ATTACH_CONTAINER_WAIT_SECONDS,
  ATTACH_CONTAINER_WAIT_TRIES,
  ATTACH_WORKSPACE_WAIT_TRIES,
  SSHD_WAIT_SECONDS,
  SSHD_WAIT_TRIES,
} from "../../constants.ts"
import {
  type GcpBackendPlan,
  finalizeGcpPlan,
  gceInstanceToRun,
  planGcpRun,
  sanitizeLabel,
  toRunStarted,
} from "./GcpRunPlan.ts"
import { resolveRunByIdPrefix } from "../../services/RunIdPrefix.ts"
import { buildResumeScript } from "./GcpStartupScript.ts"

export const GcpComputeLive = Layer.effect(
  Compute,
  Effect.gen(function* () {
    const gce = yield* Gce
    const auth = yield* Auth
    const sub = yield* Subprocess
    const cfg = yield* ConfigService
    const golden = yield* GoldenImageStore
    const history = yield* RunHistory

    const resolveProject = Effect.gen(function* () {
      const { config } = yield* cfg.load
      return config.gcp?.projectId ?? (yield* auth.activeProject)
    })

    const resolveRegionZone = cfg.load.pipe(
      Effect.map((r) => ({
        region: r.config.gcp?.region ?? GCP_DEFAULT_REGION,
        zone: r.config.gcp?.zone ?? GCP_DEFAULT_ZONE,
      })),
    )

    const resolveRetentionDays = cfg.load.pipe(
      Effect.map((r) => r.config.retentionDays ?? DEFAULT_RETENTION_DAYS),
    )

    const fetchRuns = (ownerAccount?: string) =>
      Effect.gen(function* () {
        const project = yield* resolveProject
        const { zone } = yield* resolveRegionZone
        const retentionDays = yield* resolveRetentionDays
        const labelFilters = [
          { key: GCP_LABEL_MANAGED, value: "true" },
          ...(ownerAccount
            ? [{ key: GCP_LABEL_OWNER, value: sanitizeLabel(ownerAccount) }]
            : []),
        ]
        const instances = yield* gce.listInstances({
          project,
          zone,
          labelFilters,
        })
        return instances
          .map((inst) => gceInstanceToRun(inst, retentionDays))
          .filter((r): r is Run => r !== null)
      })

    const listAll = fetchRuns()
    const listMine = (ownerUserId: string) => fetchRuns(ownerUserId)

    const findByRunId = (runId: string) =>
      Effect.gen(function* () {
        const all = yield* listAll
        return yield* resolveRunByIdPrefix(runId, all)
      })

    const prepare = (input: StartInput) =>
      Effect.gen(function* () {
        const { config, projectRoot, sourceRepoName } = yield* cfg.load
        const ownerAccount = yield* auth.callerAccount
        const ownerUid = yield* auth.osLoginUid
        const project = config.gcp?.projectId ?? (yield* auth.activeProject)

        const latestGolden = yield* golden.findLatest
        if (!latestGolden) {
          return yield* Effect.fail(
            new UserError({
              message: "No Golden Image found.",
              hint: "Run `afk golden build` to create one.",
            }),
          )
        }

        const composeRaw = input.composeContent

        const runId = randomUUID()
        // Inject the gcplogs driver + per-service labels so `afk logs` can filter
        // Cloud Logging per service (the core then substitutes ${AFK_IMAGE}).
        const composeContent = composeRaw
          ? injectGcpLogging(composeRaw, runId)
          : undefined

        const core = yield* planGcpRun({
          config,
          envEntries: input.envEntries,
          sourceRepoName,
          project,
          ownerAccount,
          ownerUid: Option.getOrUndefined(ownerUid),
          goldenImageFamily: GCP_GOLDEN_IMAGE_FAMILY,
          composeContent,
          input,
          runId,
          startedAt: new Date().toISOString(),
        })
        yield* Effect.forEach(core.warnings, (w) => Effect.logWarning(w))

        const placement = resolveGcpNetworkPlacement(core.project, core.region)
        return finalizeGcpPlan(core, placement)
      })

    const launch = (plan: PreparedRun) =>
      Effect.gen(function* () {
        const gcp = plan.backendPlan as GcpBackendPlan

        const { name } = yield* gce.createInstance({
          project: gcp.project,
          zone: gcp.zone,
          name: gcp.instanceName,
          machineType: gcp.machineType,
          bootDiskSizeGb: gcp.bootDiskSizeGb,
          image: `family/${gcp.imageFamily}`,
          serviceAccount: gcp.serviceAccount,
          subnet: gcp.subnet,
          startupScript: gcp.startupScript,
          spot: gcp.spot,
          retain: gcp.retain,
          maxRunDurationSeconds: gcp.maxRunDurationSeconds,
          labels: gcp.labels,
        })

        yield* history
          .recordStart({
            runId: plan.runId,
            owner: plan.owner,
            repo: plan.repoName,
            branch: plan.branch,
            sha: plan.sha,
            image: plan.image,
            resourceId: name,
            startedAt: gcp.startedAt,
            timeoutHours: plan.timeoutHours,
            backendDetails: {
              machineType: gcp.machineType,
              zone: gcp.zone,
              spot: String(gcp.spot),
            },
          })
          .pipe(
            Effect.catchAll((e) =>
              Effect.logWarning(
                `failed to record run in history: ${(e as { message?: string }).message ?? String(e)}`,
              ),
            ),
          )

        return toRunStarted(plan, gcp, name)
      })

    const kill = (runId: string) =>
      Effect.gen(function* () {
        const run = yield* findByRunId(runId)
        const project = yield* resolveProject
        const { zone } = yield* resolveRegionZone
        yield* gce.deleteInstance(project, zone, run.resourceId)
      })

    const attach = (runId: string, opts: AttachOptions) =>
      Effect.gen(function* () {
        const { config } = yield* cfg.load
        const run = yield* findByRunId(runId)
        if (run.status === "PROVISIONING") {
          return yield* Effect.fail(
            new UserError({
              message: `Run ${runId} is still PROVISIONING — wait a few seconds.`,
            }),
          )
        }
        const project = config.gcp?.projectId ?? (yield* auth.activeProject)
        const zone = config.gcp?.zone ?? GCP_DEFAULT_ZONE
        const mainService = config.mainService ?? DEFAULT_MAIN_SERVICE
        const service = opts.service ?? mainService
        const instanceName = run.resourceId

        const live = run.status === "RUNNING"
        // A stopped (TERMINATED) instance with a retention window is a retained
        // Run we can resume for post-mortem inspection — `retainedUntil` is set
        // only when it is genuinely stopped (not deleted), so it doubles as the
        // resumability marker (mirrors the AWS path).
        const resumable = !live && run.retainedUntil !== undefined
        if (!live && !resumable) {
          return yield* Effect.fail(
            new UserError({
              message: `Run ${runId} has ended.`,
              hint: "It was not retained — only an On-Demand Run launched with --retain can be resumed. GCP otherwise reclaims a Run when its command exits.",
            }),
          )
        }

        const sshArgs = (
          command: string,
          sshOpts: ReadonlyArray<string>,
          gcloudOpts: ReadonlyArray<string> = [],
        ) => [
          ...gcloudOpts,
          "compute",
          "ssh",
          instanceName,
          `--project=${project}`,
          `--zone=${zone}`,
          "--tunnel-through-iap",
          "--command",
          command,
          // Everything after `--` is passed through to ssh.
          "--",
          ...sshOpts,
        ]

        const ssh = (command: string) =>
          sub
            // ssh allocates a remote TTY only when it is given no command, and
            // `docker exec -it` refuses to run without one.
            .runInteractive("gcloud", sshArgs(command, ["-t"]))
            .pipe(
              Effect.mapError(
                (e) =>
                  new GcpError({
                    operation: "compute:ssh",
                    message: e.stderr,
                  }),
              ),
            )

        // A Run is RUNNING the moment its instance is, before IAP can look the
        // instance up and before sshd listens: an interactive ssh then dumps an
        // IAP traceback (4047 / 4003) per attempt. Probe non-interactively and
        // silently until sshd answers. "Permission denied" counts as an answer
        // (sshd is up; only BatchMode refused a passphrase-protected key), so
        // the interactive ssh that follows can still prompt for it.
        const sshReachable = sub
          .run(
            "gcloud",
            sshArgs(
              "true",
              ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"],
              ["--quiet"],
            ),
          )
          .pipe(
            Effect.map((r) => r.exitCode === 0),
            Effect.catchAll((e) =>
              Effect.succeed(/Permission denied/.test(e.stderr)),
            ),
          )
        // The probe runs with no stdin, so it can neither ask for a key's
        // passphrase nor create a missing key: with no gcloud key yet, skip it
        // and let the interactive ssh generate one with the developer.
        const waitForSshd = Effect.gen(function* () {
          if (!existsSync(join(homedir(), ".ssh", "google_compute_engine")))
            return
          for (let i = 0; i < SSHD_WAIT_TRIES; i++) {
            if (yield* sshReachable) return
            if (i === 0)
              yield* Effect.sync(() =>
                process.stderr.write(
                  "afk: waiting for the VM to accept SSH...\n",
                ),
              )
            yield* Effect.sleep(`${SSHD_WAIT_SECONDS} seconds`)
          }
          // Give up probing and let the interactive ssh show the real error.
        })

        // Plain `docker`, never `sudo`: the startup script hands the socket to
        // the Owner's OS Login uid, so a developer holding only
        // `roles/compute.osLogin` can attach (see GcpStartupScript).

        // Locate the service container by its compose service label (name
        // fallback for the no-compose Run), including exited containers (`-a`).
        // A Run reaches RUNNING the moment its instance does, minutes before a
        // cold image pull yields a container, so poll rather than report a
        // missing service — and keep docker's own stderr out of the way, since
        // the socket grant lands a beat after boot too.
        const findCid = (svc: string) =>
          `for i in $(seq 1 ${ATTACH_CONTAINER_WAIT_TRIES}); do ` +
          `C=$(docker ps -aqf "label=com.docker.compose.service=${svc}" 2>/dev/null | head -n1); ` +
          `[ -n "$C" ] || C=$(docker ps -aqf "name=^${svc}$" 2>/dev/null | head -n1); ` +
          `[ -n "$C" ] && break; ` +
          `[ "$i" = 1 ] && echo "afk: waiting for ${svc} to start (the Run may still be pulling its image)..." >&2; ` +
          `sleep ${ATTACH_CONTAINER_WAIT_SECONDS}; done; ` +
          // Single quotes: inside double quotes the shell would run `afk logs` as a
          // command substitution on the VM, which has no afk.
          `if [ -z "$C" ] && ! docker info >/dev/null 2>&1; then echo "afk: cannot reach the Docker daemon on this VM as $(id -un)" >&2; exit 1; fi; ` +
          `if [ -z "$C" ]; then echo 'afk: ${svc} never started - follow it with \`afk logs ${run.runId}\`' >&2; exit 1; fi; `

        // The main service is execable long before the entrypoint's clone has
        // landed; wait for its ready marker (entrypoint.sh) so the shell does
        // not open on an empty /workspace. Bounded, and stops early if the
        // container exits (a failed clone), so an image built before the
        // marker existed still attaches.
        const waitWorkspace = (svc: string) =>
          svc !== mainService
            ? ""
            : `for i in $(seq 1 ${ATTACH_WORKSPACE_WAIT_TRIES}); do ` +
              `docker exec "$C" test -e /tmp/afk-workspace-ready 2>/dev/null && break; ` +
              `[ "$(docker inspect -f '{{.State.Running}}' "$C" 2>/dev/null)" = true ] || break; ` +
              `[ "$i" = 1 ] && echo "afk: waiting for the source clone into /workspace..." >&2; ` +
              `sleep ${ATTACH_CONTAINER_WAIT_SECONDS}; done; `

        const liveCmd = (svc: string) =>
          findCid(svc) +
          `docker start "$C" >/dev/null 2>&1 || true; ` +
          waitWorkspace(svc) +
          `docker exec -it "$C" bash 2>/dev/null || docker exec -it "$C" sh`

        // Post-mortem: the container has exited, so commit its final filesystem
        // and run a shell from it (commit-then-run; see CONTEXT.md "Retention").
        // `--entrypoint` overrides the baked afk entrypoint (which would re-clone
        // /workspace and fail). The main service's env file is preserved on the
        // boot disk; pass it through.
        const postMortemCmd = (svc: string) => {
          const img = `afk-postmortem-${run.runId.slice(0, 8)}`
          const envOpt =
            svc === mainService ? `--env-file ${VM_AFK_DIR}/run.env ` : ""
          const drun = (sh: string) =>
            `docker run -it --rm --network host --entrypoint ${sh} ${envOpt}${img}`
          return (
            findCid(svc) +
            `docker commit "$C" ${img} >/dev/null && ` +
            `{ ${drun("bash")} 2>/dev/null || ${drun("sh")}; }; ` +
            `docker image rm ${img} >/dev/null 2>&1 || true`
          )
        }

        const dropIn = opts.host
          ? ssh("bash -l")
          : ssh(live ? liveCmd(service) : postMortemCmd(service))
        const session = Effect.zipRight(waitForSshd, dropIn)
        if (!resumable) return yield* session

        // Only the Owner resumes: the resume script hands the socket and the
        // env file to the Owner's OS Login uid, as the launch script did, and
        // the uid it can resolve is the caller's.
        const caller = yield* auth.callerAccount
        if (sanitizeLabel(caller) !== run.owner) {
          return yield* Effect.fail(
            new UserError({
              message: `Run ${runId} belongs to ${run.owner}: only its Owner can resume it.`,
              hint: "Ask the Owner to run `afk attach` and push what you need.",
            }),
          )
        }
        const ownerUid = yield* auth.osLoginUid
        yield* gce.setStartupScript(
          project,
          zone,
          instanceName,
          buildResumeScript({
            runId: run.runId,
            ownerUid: Option.getOrUndefined(ownerUid),
          }),
        )

        // Resume a retained primitive, and re-park it however the session ends
        // — an interrupt during the boot or the sshd wait included — so
        // "stopped" stays the retained Run's only resting state.
        const repark = gce
          .stopInstance(project, zone, instanceName)
          .pipe(Effect.catchAll(() => Effect.void))
        yield* gce
          .startInstance(project, zone, instanceName)
          .pipe(Effect.zipRight(session), Effect.ensuring(repark))
      })

    const callerPrincipal = Effect.gen(function* () {
      const account = yield* auth.callerAccount
      return { id: account, displayName: account }
    })

    return Compute.of({
      backendName: "gcp",
      prepare,
      launch,
      listMine,
      listAll,
      findByRunId,
      kill,
      attach,
      callerPrincipal,
    })
  }),
)
