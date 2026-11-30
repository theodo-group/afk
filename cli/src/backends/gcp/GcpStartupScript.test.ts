import { describe, it, expect } from "bun:test"
import { buildResumeScript } from "./GcpStartupScript.ts"

describe("buildResumeScript", () => {
  const runId = "11111111-2222-3333-4444-555555555555"

  it("hands the Docker socket and the Run's env file to the attacher", () => {
    const script = buildResumeScript({ runId, attacherUid: "680307560" })
    expect(script).toContain("chown '680307560' /var/run/docker.sock")
    expect(script).toContain("chown '680307560' '/etc/afk/run.env'")
  })

  it("leaves the socket and the env file to root when the attacher has no OS Login uid", () => {
    const script = buildResumeScript({ runId })
    expect(script).not.toContain("chown")
    expect(script).toContain("socket left to root")
  })

  it("never re-runs the workload, rewrites the env file or reclaims the instance", () => {
    const script = buildResumeScript({ runId, attacherUid: "680307560" })
    expect(script).not.toContain("docker run")
    expect(script).not.toContain("docker compose")
    expect(script).not.toContain(": >")
    expect(script).not.toContain("gcloud")
  })
})
