import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import { OFFICIAL_CODEX_RELEASES, SMOKE_TASK, buildSmokePlan } from "./trusted-mac-worker-smoke.mjs"

const smoke = fileURLToPath(new URL("./trusted-mac-worker-smoke.mjs", import.meta.url))
const roots = []
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ppo-smoke-test-")))
  roots.push(root)
  const log = join(root, "invoked.log")
  writeFileSync(log, "")
  const bin = join(root, "codex")
  // A counterfeit "codex": records any invocation. The harness must never run it for the real smoke.
  writeFileSync(bin, `#!/bin/sh\necho invoked >> ${log}\necho "codex-cli 0.164.0"\n`, { mode: 0o755 })
  const home = join(root, "codex-home")
  mkdirSync(home)
  writeFileSync(join(home, "auth.json"), "{}")
  return { root, log, bin, home }
}

const run = (args) => spawnSync(process.execPath, [smoke, ...args], { encoding: "utf8", env: { PATH: process.env.PATH } })
const invoked = (log) => readFileSync(log, "utf8").trim()

describe("real-agent smoke harness (never simulates)", () => {
  test("stays REAL_AGENT_SMOKE_PENDING without owner approval and starts nothing", () => {
    const f = fixture()
    const before = readdirSync(tmpdir()).filter((name) => name.startsWith("ppo-worker-smoke-")).length
    const result = run(["--codex-bin", f.bin, "--codex-home", f.home])
    assert.equal(result.status, 10, result.stderr)
    const report = JSON.parse(result.stdout)
    assert.equal(report.verdict, "REAL_AGENT_SMOKE_PENDING")
    assert.match(report.planDigestToApprove, /^[a-f0-9]{64}$/u)
    assert.equal(report.plan.usageBudget.maxModelInvocations, 1)
    assert.equal(report.plan.productionAuthority, false)
    assert.equal(report.plan.credentialDirectory, f.home)
    assert.equal(invoked(f.log), "", "the binary must not be executed while pending")
    assert.equal(readdirSync(tmpdir()).filter((name) => name.startsWith("ppo-worker-smoke-")).length, before, "no repository is created while pending")
  })

  test("--print-plan never runs anything even if a digest is supplied", () => {
    const f = fixture()
    const plan = JSON.parse(run(["--codex-bin", f.bin, "--codex-home", f.home]).stdout)
    const result = run(["--print-plan", "--codex-bin", f.bin, "--codex-home", f.home, "--approved-plan-digest", plan.planDigestToApprove])
    assert.equal(JSON.parse(result.stdout).verdict, "REAL_AGENT_SMOKE_PENDING")
    assert.equal(invoked(f.log), "")
  })

  test("a digest for a different plan is refused", () => {
    const f = fixture()
    const result = run(["--codex-bin", f.bin, "--codex-home", f.home, "--approved-plan-digest", "0".repeat(64)])
    assert.equal(result.status, 2)
    assert.equal(JSON.parse(result.stdout).verdict, "BLOCKED")
    assert.equal(invoked(f.log), "")
  })

  test("an owner-approved digest still cannot run a counterfeit or non-pinned binary", () => {
    const f = fixture()
    const plan = JSON.parse(run(["--codex-bin", f.bin, "--codex-home", f.home]).stdout)
    const result = run(["--codex-bin", f.bin, "--codex-home", f.home, "--approved-plan-digest", plan.planDigestToApprove])
    assert.equal(result.status, 3)
    assert.equal(JSON.parse(result.stdout).verdict, "BLOCKED")
    assert.equal(invoked(f.log), "", "the version probe must not even run before identity is proven")
  })

  test("the approval digest binds the task, binary, credential directory and budget", () => {
    const base = buildSmokePlan({ codexBin: "/opt/c/codex", codexHome: "/opt/h", codexSha256: "a".repeat(64) })
    assert.equal(base.digest, buildSmokePlan({ codexBin: "/opt/c/codex", codexHome: "/opt/h", codexSha256: "a".repeat(64) }).digest)
    for (const changed of [
      { codexBin: "/opt/other/codex", codexHome: "/opt/h", codexSha256: "a".repeat(64) },
      { codexBin: "/opt/c/codex", codexHome: "/opt/other-home", codexSha256: "a".repeat(64) },
      { codexBin: "/opt/c/codex", codexHome: "/opt/h", codexSha256: "b".repeat(64) }
    ]) {
      assert.notEqual(buildSmokePlan(changed).digest, base.digest)
    }
    assert.deepEqual(SMOKE_TASK.expectedChangedPaths, ["src/greeting.mjs"])
    assert.ok(Object.values(OFFICIAL_CODEX_RELEASES).every((hash) => /^[a-f0-9]{64}$/u.test(hash)))
    assert.equal(createHash("sha256").update("x").digest("hex").length, 64)
  })

  test("rejects malformed usage", () => {
    assert.equal(run(["--unknown"]).status, 2)
    assert.equal(run(["--codex-bin", "relative/codex", "--codex-home", "/x"]).status, 3)
  })
})
