import {
  GCP_BACKEND_ENV,
  GCP_IDLE_CHECK_SECONDS,
  GCP_SECRET_PREFIX,
  SESSION_KEEPALIVE_COMMAND,
  VM_AFK_DIR,
  VM_COMPOSE_PATH,
} from "../../constants.ts"

/**
 * Functional core for the GCP Backend's GCE startup-script — the analogue of
 * `services/UserData.ts`'s `buildUserData`. Pure string assembly: the shell
 * (`GcpRunPlan` / `GcpCompute`) injects the resolved values and `GcpCompute`
 * hands the script to `Gce.createInstance` as the `startup-script` metadata.
 *
 * Differences from the AWS user-data:
 *   - Secrets are read with `gcloud secrets versions access` (the instance SA
 *     holds `roles/secretmanager.secretAccessor`), not SSM.
 *   - Logging is the Docker `gcplogs` driver, injected per compose service by
 *     `injectGcpLogging` *before* this runs — so there is no daemon.json here.
 *   - Self-reclaim is `gcloud compute instances delete` (the GCE
 *     `max_run_duration` backstop deletes it regardless). `AFK_BACKEND=gcp` and
 *     `ZONE` are exported so the CLI-owned entrypoint knows which delete to run.
 *     On a *retained* Run it instead self-*stops* (preserving the boot disk and
 *     the exited containers) so `afk attach` can resume it post-mortem, and the
 *     max_run_duration backstop is set to STOP to match (see GcpRunPlan/Gce).
 */
export interface GcpStartupScriptInput {
  readonly runId: string
  readonly project: string
  readonly zone: string
  readonly instanceName: string
  readonly mainService: string
  readonly image: string
  readonly command: ReadonlyArray<string>
  readonly timeoutSeconds: number
  /** Retain on exit: preserve exited containers + boot disk and self-*stop*
   *  instead of self-deleting, so `afk attach` can resume for post-mortem. */
  readonly retain: boolean
  readonly env: ReadonlyArray<{ readonly name: string; readonly value: string }>
  /** Secret Manager secret ids (already prefixed) to read at boot. */
  readonly secrets: ReadonlyArray<string>
  /** Env-var name ↦ canonical secret name mapping for the env file. */
  readonly secretEnvNames: ReadonlyArray<{
    readonly name: string
    readonly secretName: string
  }>
  /** Compose YAML (gcplogs already injected, ${AFK_IMAGE} already substituted). */
  readonly compose?: string
  readonly sessionArtifactBases: ReadonlyArray<string>
  readonly sessionArtifactBucket: string
  readonly sessionArtifactPrefix: string
  readonly sessionArtifactMaxBytes: number
  /**
   * The Owner's OS Login uid, handed the Docker socket so `afk attach` reaches
   * the daemon without sudo. Absent where the Owner has no OS Login profile.
   */
  readonly ownerUid?: string
  readonly idleTimeoutMinutes: number
}

const shellQuote = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`

/** Seconds to wait for systemd to have activated the Docker socket at boot. */
const DOCKER_SOCKET_WAIT_TRIES = 30

/**
 * `afk attach` lands over SSH as an OS Login user, and an OS Login principal is
 * not a local account: it holds no `/etc/group` entry, so it is never in the
 * `docker` group, and the guest agent's `[Accounts] groups` list — which does
 * name `docker` — only ever applied to metadata-key accounts. Granting the
 * socket to the Owner's uid is what lets attach run plain `docker`; the
 * alternative, a sudoers drop-in, would make attach need root on the VM.
 *
 * The socket's own group stays `docker`, so the grant names exactly one
 * principal: the Owner. systemd owns the socket (docker.socket's
 * `SocketGroup=docker`), not dockerd, so a `daemon.json` group would be ignored
 * — and re-creating the socket would take the workload's containers down with
 * it. Re-owning the live socket avoids that; nothing restarts docker.socket for
 * the rest of the Run, and a retained Run's resume script grants it again.
 *
 * Runs before the image pull, which on a cold Golden Image takes minutes: the
 * socket is systemd-activated and already there, so waiting for the pull would
 * leave every attach in that window hitting `permission denied`.
 */
const renderDockerSocketGrant = (ownerUid: string | undefined): string =>
  ownerUid === undefined
    ? "# (no OS Login uid for the Owner — socket left to root)"
    : [
        `for _ in $(seq 1 ${DOCKER_SOCKET_WAIT_TRIES}); do [ -S /var/run/docker.sock ] && break; sleep 1; done`,
        `chown ${shellQuote(ownerUid)} /var/run/docker.sock || true`,
      ].join("\n")

const renderSelfReclaim = (input: GcpStartupScriptInput): string =>
  `gcloud compute instances ${input.retain ? "stop" : "delete"} ${shellQuote(input.instanceName)} --zone=${shellQuote(input.zone)} --quiet || true`

const renderIdleWatchdog = (input: GcpStartupScriptInput): string => {
  if (input.idleTimeoutMinutes <= 0) return "# (idle watchdog off)"
  const svc = shellQuote(input.mainService)
  const checks = Math.ceil(
    (input.idleTimeoutMinutes * 60) / GCP_IDLE_CHECK_SECONDS,
  )
  return [
    `afk_main_container() {`,
    `  C=$(docker ps -qf "label=com.docker.compose.service=${input.mainService}" 2>/dev/null | head -n1)`,
    `  [ -n "$C" ] || C=$(docker ps -qf "name=^${input.mainService}$" 2>/dev/null | head -n1)`,
    `  printf '%s' "$C"`,
    `}`,
    `afk_attached() {`,
    `  for _s in $(pgrep -f '^sshd: [^ ]+@'); do pgrep -P "$_s" >/dev/null && return 0; done`,
    `  return 1`,
    `}`,
    `afk_busy() {`,
    `  [ -n "$1" ] || return 1`,
    `  docker top "$1" -eo pid,args 2>/dev/null | tail -n +2 | grep -vF ${shellQuote(SESSION_KEEPALIVE_COMMAND.join(" "))} | grep -q .`,
    `}`,
    `afk_idle_watchdog() {`,
    `  _idle=0`,
    `  while sleep ${GCP_IDLE_CHECK_SECONDS}; do`,
    `    _c=$(afk_main_container)`,
    `    if afk_attached || afk_busy "$_c"; then _idle=0; continue; fi`,
    `    _idle=$((_idle + 1))`,
    `    [ "$_idle" -gt ${checks} ] || continue`,
    `    echo "afk-startup: idle for ${input.idleTimeoutMinutes} min (no attach, nothing running in ${svc}), ending run"`,
    `    if [ -n "$_c" ]; then`,
    `      docker stop "$_c" >/dev/null 2>&1 || ${renderSelfReclaim(input)}`,
    `    else`,
    `      ${renderSelfReclaim(input)}`,
    `    fi`,
    `    return`,
    `  done`,
    `}`,
    `afk_idle_watchdog &`,
  ].join("\n")
}

const renderEnvFileWrites = (
  env: ReadonlyArray<{ name: string; value: string }>,
): string => {
  if (env.length === 0) return "# (no plain env vars)"
  return env
    .map(
      (e) =>
        `printf '%s=%s\\n' ${shellQuote(e.name)} ${shellQuote(e.value)} >> "$AFK_ENV_FILE"`,
    )
    .join("\n")
}

const renderSecretFetches = (
  secrets: ReadonlyArray<{ name: string; secretName: string }>,
  project: string,
): string => {
  if (secrets.length === 0) return "# (no secrets)"
  return secrets
    .map((s) => {
      const id = `${GCP_SECRET_PREFIX}-${s.secretName}`
      return [
        `_val=$(gcloud secrets versions access latest --project=${shellQuote(project)} --secret=${shellQuote(id)})`,
        `printf '%s=%s\\n' ${shellQuote(s.name)} "$_val" >> "$AFK_ENV_FILE"`,
        `unset _val`,
      ].join("\n")
    })
    .join("\n")
}

const renderCommandShellString = (command: ReadonlyArray<string>): string =>
  command.length === 0 ? "" : command.join(" ")

const renderArtifactCollection = (
  containerRefExpr: string,
  input: GcpStartupScriptInput,
): string => {
  if (input.sessionArtifactBases.length === 0) return ""
  const stage = `${VM_AFK_DIR}/session-artifacts`
  const bases = input.sessionArtifactBases.map(shellQuote).join(" ")
  return [
    `# --- Collect Session Artifacts (best-effort) ---`,
    `AFK_ART_STAGE=${shellQuote(stage)}`,
    `AFK_CREF=${containerRefExpr}`,
    `if [ -n "$AFK_CREF" ]; then`,
    `  mkdir -p "$AFK_ART_STAGE"`,
    `  for base in ${bases}; do`,
    `    rel=\${base#/}`,
    `    parent="$AFK_ART_STAGE/$(dirname "$rel")"`,
    `    mkdir -p "$parent"`,
    `    docker cp "$AFK_CREF:$base" "$parent/" 2>/dev/null \\`,
    `      && echo "afk-startup: collected session artifact $base" \\`,
    `      || echo "afk-startup: no session artifact at $base"`,
    `  done`,
    `  find "$AFK_ART_STAGE" -type f -size +${input.sessionArtifactMaxBytes}c -print -delete 2>/dev/null \\`,
    `    | sed 's#^#afk-startup: skipped (over cap): #' || true`,
    `  gcloud storage cp --recursive "$AFK_ART_STAGE/*" ${shellQuote(`gs://${input.sessionArtifactBucket}/${input.sessionArtifactPrefix}`)} >/dev/null 2>&1 \\`,
    `    && echo "afk-startup: uploaded session artifacts" \\`,
    `    || echo "afk-startup: session artifact upload failed (non-fatal)"`,
    `fi`,
  ].join("\n")
}

export const buildStartupScript = (input: GcpStartupScriptInput): string => {
  const cmdShell = renderCommandShellString(input.command)
  const collectArtifacts = input.sessionArtifactBases.length > 0

  const composeBlock = input.compose
    ? [
        `cat > ${shellQuote(VM_COMPOSE_PATH)} <<'AFK_COMPOSE_EOF'`,
        input.compose,
        `AFK_COMPOSE_EOF`,
      ].join("\n")
    : ""

  const runWorkload = input.compose
    ? [
        `export AFK_COMMAND=${shellQuote(cmdShell)}`,
        `set -a; . "$AFK_ENV_FILE"; set +a`,
        `cd ${shellQuote(VM_AFK_DIR)}`,
        `timeout --preserve-status ${input.timeoutSeconds}s docker compose -f ${shellQuote(VM_COMPOSE_PATH)} \\`,
        `  up --exit-code-from ${shellQuote(input.mainService)} --abort-on-container-exit`,
        `RUN_EXIT=$?`,
        renderArtifactCollection(
          `$(docker compose -f ${shellQuote(VM_COMPOSE_PATH)} ps -aq ${shellQuote(input.mainService)})`,
          input,
        ),
        // A retained Run keeps its exited containers + volumes for post-mortem
        // attach (they are reclaimed when the instance is); a non-retained Run
        // tears the stack down before self-deleting.
        input.retain
          ? ""
          : `docker compose -f ${shellQuote(VM_COMPOSE_PATH)} down -v --remove-orphans || true`,
      ]
        .filter((l) => l !== "")
        .join("\n")
    : [
        `timeout --preserve-status ${input.timeoutSeconds}s docker run ${collectArtifacts || input.retain ? "" : "--rm "}\\`,
        `  --name ${shellQuote(input.mainService)} \\`,
        `  --env-file "$AFK_ENV_FILE" \\`,
        `  --log-driver gcplogs \\`,
        `  --log-opt labels=afk-run,afk-service \\`,
        `  --label afk-run=${shellQuote(input.runId)} \\`,
        `  --label afk-service=${shellQuote(input.mainService)} \\`,
        `  ${shellQuote(input.image)} \\`,
        `  sh -c ${shellQuote(cmdShell)}`,
        `RUN_EXIT=$?`,
        renderArtifactCollection(shellQuote(input.mainService), input),
        collectArtifacts && !input.retain
          ? `docker rm -f ${shellQuote(input.mainService)} >/dev/null 2>&1 || true`
          : "",
      ]
        .filter((l) => l !== "")
        .join("\n")

  return [
    "#!/bin/bash",
    "set -uo pipefail",
    `echo "afk-startup: start run ${input.runId}"`,
    `export ${GCP_BACKEND_ENV}=gcp`,
    `export AFK_ZONE=${shellQuote(input.zone)}`,
    `export AFK_INSTANCE=${shellQuote(input.instanceName)}`,
    "",
    `mkdir -p ${shellQuote(VM_AFK_DIR)}`,
    "",
    "# --- Hand the Docker socket to the Owner (for `afk attach`) ---",
    renderDockerSocketGrant(input.ownerUid),
    "",
    "# --- Pull agent image (instance SA has Artifact Registry read) ---",
    // A stock VM's Docker isn't wired to authenticate to Artifact Registry, so
    // register gcloud as the credential helper for this image's registry host
    // (the prefix of the image URI, e.g. `us-central1-docker.pkg.dev`) before
    // pulling — the AWS analogue is `ecr get-login-password | docker login`.
    `gcloud auth configure-docker ${shellQuote(input.image.split("/")[0] ?? "")} --quiet`,
    `docker pull ${shellQuote(input.image)}`,
    "",
    "# --- Build env file (plain + decrypted secrets) ---",
    `export AFK_ENV_FILE=${shellQuote(`${VM_AFK_DIR}/run.env`)}`,
    `export AFK_IMAGE=${shellQuote(input.image)}`,
    `: > "$AFK_ENV_FILE"`,
    `chmod 600 "$AFK_ENV_FILE"`,
    renderEnvFileWrites(input.env),
    renderSecretFetches(input.secretEnvNames, input.project),
    "",
    composeBlock,
    "",
    "# --- Idle watchdog ---",
    renderIdleWatchdog(input),
    "",
    "# --- Run the workload under wall-clock cap ---",
    "set +e",
    runWorkload,
    "set -e",
    `echo "afk-startup: run exited $RUN_EXIT"`,
    "",
    // Self-reclaim (max_run_duration is the backstop, set to match). A retained
    // Run stops — preserving the boot disk for post-mortem `afk attach` — rather
    // than deleting; the reconcile Function reaps it after the retention period.
    input.retain
      ? "# --- Self-stop (retained for post-mortem; reaped after retention) ---"
      : "# --- Self-reclaim (max_run_duration is the backstop) ---",
    renderSelfReclaim(input),
    "",
  ].join("\n")
}

/**
 * The startup-script `afk attach` swaps in before resuming a retained Run. GCE
 * runs the `startup-script` metadata on every boot, and the launch script would
 * re-run the workload: its `docker run --name` collides with the exited
 * container, so the script reads the Run as finished and self-stops the
 * instance under the developer's shell. Swapping the metadata from the CLI
 * covers instances launched before this fix too.
 *
 * Resume only re-grants the Docker socket, which systemd re-creates root-owned
 * at boot, and hands over `run.env` as the Run wrote it: the docker client
 * reads the post-mortem shell's `--env-file` as the Owner, and the file is
 * root-only. Holding the Docker socket is already root on the VM, so owning
 * the env file widens nothing.
 */
export const buildResumeScript = (input: {
  readonly runId: string
  readonly ownerUid?: string
}): string =>
  [
    "#!/bin/bash",
    "set -uo pipefail",
    `echo "afk-startup: resume retained run ${input.runId}"`,
    renderDockerSocketGrant(input.ownerUid),
    input.ownerUid === undefined
      ? ""
      : `chown ${shellQuote(input.ownerUid)} ${shellQuote(`${VM_AFK_DIR}/run.env`)} || true`,
    "",
  ].join("\n")
