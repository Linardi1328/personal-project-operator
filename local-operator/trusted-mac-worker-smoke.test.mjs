import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash, generateKeyPairSync } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, chmodSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, describe, test } from "node:test"
import { fileURLToPath } from "node:url"
import * as smokeModule from "./trusted-mac-worker-smoke.mjs"
import {
  MAX_APPROVAL_TTL_MS,
  OFFICIAL_CODEX_RELEASES,
  SMOKE_TASK,
  buildSmokePlan,
  fingerprintOf,
  insideDir,
  loadSmokeOwnerKey,
  runSmoke,
  signSmokeApproval,
  verifySmokeApproval
} from "./trusted-mac-worker-smoke.mjs"

const smoke = fileURLToPath(new URL("./trusted-mac-worker-smoke.mjs", import.meta.url))
const roots = []
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ppo-smoke-test-")))
  roots.push(root)
  const log = join(root, "invoked.log")
  writeFileSync(log, "")
  const installDir = join(root, "install")
  mkdirSync(installDir)
  const bin = join(installDir, "codex")
  // A counterfeit "codex": records any invocation. The harness must never run it for the real smoke.
  writeFileSync(bin, `#!/bin/sh\necho invoked >> ${log}\necho "codex-cli 0.164.0"\n`, { mode: 0o755 })
  const home = join(root, "codex-home")
  mkdirSync(home)
  writeFileSync(join(home, "auth.json"), "{}")
  const ledger = join(root, "ledger")
  // The owner key pair; the private half never touches the worker side of this fixture except when "signing as the owner".
  const owner = generateKeyPairSync("ed25519")
  const keyDir = join(root, "owner-key-dir")
  mkdirSync(keyDir, { mode: 0o755 })
  const ownerKeyPath = join(keyDir, "smoke-owner.pub")
  writeFileSync(ownerKeyPath, owner.publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 })
  return { root, log, bin, home, ledger, owner, ownerKeyPath }
}

const run = (args) => spawnSync(process.execPath, [smoke, ...args], { encoding: "utf8", env: { PATH: process.env.PATH } })
const invoked = (log) => readFileSync(log, "utf8").trim()

async function planFor(f) {
  const result = run(["--codex-bin", f.bin, "--codex-home", f.home])
  return JSON.parse(result.stdout)
}

function approvalFile(f, digest, overrides = {}, signWith = f.owner.privateKey) {
  const record = signSmokeApproval({ planDigest: digest, issuedAt: Date.now(), ownerPublicKey: f.owner.publicKey, ...overrides }, signWith)
  const path = join(f.root, `approval-${Math.random().toString(16).slice(2)}.json`)
  writeFileSync(path, JSON.stringify(record))
  return { path, record }
}

const asOwner = { ownerUid: process.getuid() }

describe("real-agent smoke harness (never simulates)", () => {
  test("stays REAL_AGENT_SMOKE_PENDING without an owner-signed approval and starts nothing", () => {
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
    assert.match(report.plan.codexInstallManifestSha256, /^[a-f0-9]{64}$/u, "the exact install directory is part of what the owner approves")
    assert.equal(invoked(f.log), "", "the binary must not be executed while pending")
    assert.equal(readdirSync(tmpdir()).filter((name) => name.startsWith("ppo-worker-smoke-")).length, before, "no repository is created while pending")
  })

  test("--print-plan never runs anything even if an approval is supplied", async () => {
    const f = fixture()
    const plan = await planFor(f)
    const { path } = approvalFile(f, plan.planDigestToApprove)
    const result = run(["--print-plan", "--codex-bin", f.bin, "--codex-home", f.home, "--approval", path, "--ledger", f.ledger])
    assert.equal(JSON.parse(result.stdout).verdict, "REAL_AGENT_SMOKE_PENDING")
    assert.equal(invoked(f.log), "")
  })

  test("a bare digest, a terminal or a typed phrase is not approval and the interactive path no longer exists", async () => {
    const f = fixture()
    const plan = await planFor(f)
    const withDigest = run(["--codex-bin", f.bin, "--codex-home", f.home, "--approved-plan-digest", plan.planDigestToApprove])
    assert.equal(withDigest.status, 2, "the old digest flag is not accepted")
    assert.equal(invoked(f.log), "")
    for (const removed of ["promptOwnerConfirmation", "ownerConfirmationPhrase"]) {
      assert.equal(smokeModule[removed], undefined, `${removed} must not exist: owner identity is never proven by a terminal`)
    }
    assert.equal(/isTTY|readline/u.test(readFileSync(smoke, "utf8")), false)
  })

  test("the production CLI only trusts a root-owned owner key, so a user-writable key is refused", async () => {
    const f = fixture()
    const plan = await planFor(f)
    const { path } = approvalFile(f, plan.planDigestToApprove)
    const result = run(["--codex-bin", f.bin, "--codex-home", f.home, "--approval", path, "--owner-key", f.ownerKeyPath, "--ledger", f.ledger])
    assert.equal(result.status, 3)
    const report = JSON.parse(result.stdout)
    assert.equal(report.verdict, "BLOCKED")
    assert.match(report.reason, /OWNER_KEY_UNTRUSTED/u)
    assert.equal(invoked(f.log), "")
  })

  test("owner-key trust anchor: ownership, writability, ancestors, symlinks and key type are all enforced", () => {
    const f = fixture()
    assert.equal(loadSmokeOwnerKey(f.ownerKeyPath, asOwner).fingerprint, fingerprintOf(f.owner.publicKey))
    assert.throws(() => loadSmokeOwnerKey(f.ownerKeyPath), { code: "OWNER_KEY_UNTRUSTED" }, "default owner is root")
    chmodSync(f.ownerKeyPath, 0o666)
    assert.throws(() => loadSmokeOwnerKey(f.ownerKeyPath, asOwner), { code: "OWNER_KEY_UNTRUSTED" }, "world-writable key")
    chmodSync(f.ownerKeyPath, 0o644)
    chmodSync(join(f.root, "owner-key-dir"), 0o777)
    assert.throws(() => loadSmokeOwnerKey(f.ownerKeyPath, asOwner), { code: "OWNER_KEY_UNTRUSTED" }, "writable parent directory")
    chmodSync(join(f.root, "owner-key-dir"), 0o755)
    const link = join(f.root, "owner-key-dir", "link.pub")
    symlinkSync(f.ownerKeyPath, link)
    assert.throws(() => loadSmokeOwnerKey(link, asOwner), { code: "OWNER_KEY_UNTRUSTED" }, "symlinked key")
    const rsa = join(f.root, "owner-key-dir", "rsa.pub")
    writeFileSync(rsa, generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey.export({ type: "spki", format: "pem" }), { mode: 0o644 })
    assert.throws(() => loadSmokeOwnerKey(rsa, asOwner), { code: "OWNER_KEY_INVALID" })
    assert.throws(() => loadSmokeOwnerKey("relative.pub", asOwner), { code: "OWNER_KEY_PATH_INVALID" })
    assert.throws(() => loadSmokeOwnerKey(join(f.root, "absent.pub"), asOwner), { code: "OWNER_KEY_MISSING" })
  })

  test("approvals bind the exact plan, are signed by the owner key only, expire quickly and cannot be tampered with", async () => {
    const f = fixture()
    const plan = await planFor(f)
    const digest = plan.planDigestToApprove
    const ownerPublicKey = f.owner.publicKey
    const now = Date.now()
    const good = signSmokeApproval({ planDigest: digest, issuedAt: now, ownerPublicKey }, f.owner.privateKey)
    assert.equal(verifySmokeApproval(good, { ownerPublicKey, planDigest: digest, now }).planDigest, digest)

    const reject = (record, code, extra = {}) =>
      assert.throws(() => verifySmokeApproval(record, { ownerPublicKey, planDigest: digest, now, ...extra }), { code })
    reject(good, "APPROVAL_PLAN_MISMATCH", { planDigest: "0".repeat(64) })
    // Signed by somebody else, even with the owner's fingerprint copied in.
    const stranger = generateKeyPairSync("ed25519")
    const forged = signSmokeApproval({ planDigest: digest, issuedAt: now, ownerPublicKey }, stranger.privateKey)
    reject(forged, "APPROVAL_SIGNATURE_INVALID")
    // Any edit after signing invalidates it.
    for (const edit of [
      (record) => { record.payload.planDigest = "1".repeat(64) },
      (record) => { record.payload.expiresAt = new Date(now + 3 * 3600 * 1000).toISOString() },
      (record) => { record.payload.approvalId = "2".repeat(32) }
    ]) {
      const copy = structuredClone(good)
      edit(copy)
      assert.throws(() => verifySmokeApproval(copy, { ownerPublicKey, planDigest: digest, now }), { code: /APPROVAL_SIGNATURE_INVALID|APPROVAL_PLAN_MISMATCH/u })
    }
    reject({ ...good, extra: true }, "APPROVAL_MALFORMED")
    reject({ payload: good.payload }, "APPROVAL_MALFORMED")
    reject(good, "APPROVAL_EXPIRED", { now: now + MAX_APPROVAL_TTL_MS + 1000 })
    reject(good, "APPROVAL_NOT_YET_VALID", { now: now - 10 * 60 * 1000 })
    assert.throws(() => signSmokeApproval({ planDigest: digest, issuedAt: now, ttlMs: MAX_APPROVAL_TTL_MS + 1, ownerPublicKey }, f.owner.privateKey))
    // A signature for a different key fingerprint is refused even when the signature itself verifies.
    const otherOwner = generateKeyPairSync("ed25519")
    const wrongKey = signSmokeApproval({ planDigest: digest, issuedAt: now, ownerPublicKey: otherOwner.publicKey }, otherOwner.privateKey)
    reject(wrongKey, "APPROVAL_SIGNATURE_INVALID")
  })

  test("the sign-approval command produces a verifiable, owner-only approval and refuses long lifetimes", async () => {
    const f = fixture()
    const plan = await planFor(f)
    const keyFile = join(f.root, "owner.key")
    writeFileSync(keyFile, f.owner.privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 })
    const out = join(f.root, "signed-approval.json")
    const signed = run(["sign-approval", "--plan-digest", plan.planDigestToApprove, "--private-key", keyFile, "--out", out])
    assert.equal(signed.status, 0, signed.stderr)
    const summary = JSON.parse(signed.stdout)
    assert.equal(summary.ownerKeyFingerprint, fingerprintOf(f.owner.publicKey))
    const record = JSON.parse(readFileSync(out, "utf8"))
    assert.equal(verifySmokeApproval(record, { ownerPublicKey: f.owner.publicKey, planDigest: plan.planDigestToApprove, now: Date.now() }).approvalId, summary.approvalId)
    assert.equal(run(["sign-approval", "--plan-digest", plan.planDigestToApprove, "--private-key", keyFile, "--out", out]).status, 2, "never overwrites an approval")
    assert.equal(run(["sign-approval", "--plan-digest", plan.planDigestToApprove, "--private-key", keyFile, "--out", join(f.root, "long.json"), "--ttl-minutes", "600"]).status, 2)
  })

  test("a correctly signed approval still cannot run a counterfeit or non-pinned binary, and is not consumed by that refusal", async () => {
    const f = fixture()
    const plan = await planFor(f)
    const { path } = approvalFile(f, plan.planDigestToApprove)
    const outcome = await runSmoke({ codexBin: f.bin, codexHome: f.home, approvalFile: path, ownerKeyPath: f.ownerKeyPath, ledgerDir: f.ledger, ...asOwner })
    assert.equal(outcome.verdict, "BLOCKED")
    assert.match(outcome.details.reason, /pinned official release|No pinned official|requires macOS/u)
    assert.equal(invoked(f.log), "", "the version probe must not even run before identity is proven")
    assert.equal(existsSync(f.ledger), false, "a refusal before launch does not burn the approval")
  })

  test("an approval for another plan, a forged approval and a BOM-prefixed file are all refused before anything runs", async () => {
    const f = fixture()
    const plan = await planFor(f)
    const wrongPlan = approvalFile(f, "0".repeat(64))
    const stranger = generateKeyPairSync("ed25519")
    const forged = approvalFile(f, plan.planDigestToApprove, {}, stranger.privateKey)
    const good = approvalFile(f, plan.planDigestToApprove)
    const bom = join(f.root, "approval-bom.json")
    writeFileSync(bom, `﻿${readFileSync(good.path, "utf8")}`)
    for (const [file, code] of [[wrongPlan.path, "APPROVAL_PLAN_MISMATCH"], [forged.path, "APPROVAL_SIGNATURE_INVALID"], [bom, "APPROVAL_MALFORMED"]]) {
      const outcome = await runSmoke({ codexBin: f.bin, codexHome: f.home, approvalFile: file, ownerKeyPath: f.ownerKeyPath, ledgerDir: f.ledger, ...asOwner })
      assert.equal(outcome.verdict, "BLOCKED")
      assert.match(outcome.details.reason, new RegExp(code, "u"))
    }
    assert.equal(invoked(f.log), "")
  })

  test("a used approval is refused: single use is enforced by an exclusive ledger entry", async () => {
    const f = fixture()
    const plan = await planFor(f)
    const { path, record } = approvalFile(f, plan.planDigestToApprove)
    mkdirSync(f.ledger, { recursive: true })
    writeFileSync(join(f.ledger, `${record.payload.approvalId}.consumed`), "")
    const outcome = await runSmoke({ codexBin: f.bin, codexHome: f.home, approvalFile: path, ownerKeyPath: f.ownerKeyPath, ledgerDir: f.ledger, ...asOwner })
    assert.equal(outcome.verdict, "BLOCKED")
    assert.match(outcome.details.reason, /already used/u)
    assert.equal(invoked(f.log), "")
  })

  test("a ledger directory is mandatory", async () => {
    const f = fixture()
    const plan = await planFor(f)
    const { path } = approvalFile(f, plan.planDigestToApprove)
    const outcome = await runSmoke({ codexBin: f.bin, codexHome: f.home, approvalFile: path, ownerKeyPath: f.ownerKeyPath, ...asOwner })
    assert.equal(outcome.verdict, "BLOCKED")
    assert.match(outcome.details.reason, /--ledger/u)
  })

  test("the approval digest binds the task, binary, install directory, credential directory and budget", () => {
    const inputs = { codexBin: "/opt/c/codex", codexHome: "/opt/h", codexSha256: "a".repeat(64), installManifestSha256: "c".repeat(64) }
    const base = buildSmokePlan(inputs)
    assert.equal(base.digest, buildSmokePlan(inputs).digest)
    for (const changed of [
      { ...inputs, codexBin: "/opt/other/codex" },
      { ...inputs, codexHome: "/opt/other-home" },
      { ...inputs, codexSha256: "b".repeat(64) },
      { ...inputs, installManifestSha256: "d".repeat(64) }
    ]) {
      assert.notEqual(buildSmokePlan(changed).digest, base.digest)
    }
    assert.deepEqual(SMOKE_TASK.expectedChangedPaths, ["src/greeting.mjs"])
    assert.ok(Object.values(OFFICIAL_CODEX_RELEASES).every((hash) => /^[a-f0-9]{64}$/u.test(hash)))
    assert.equal(createHash("sha256").update("x").digest("hex").length, 64)
  })

  test("a home-directory child whose name merely begins with two dots is still inside the home (reviewer defect)", () => {
    assert.equal(insideDir("/home/u", "/home/u/..codex-pin/codex"), true)
    assert.equal(insideDir("/home/u", "/home/u/.codex-pin/codex"), true)
    assert.equal(insideDir("/home/u", "/home/u"), true)
    assert.equal(insideDir("/home/u", "/home/other/codex"), false)
    assert.equal(insideDir("/home/u", "/home/u/../other/codex"), false)
    assert.equal(insideDir("/home/u", "/opt/codex"), false)
  })

  test("rejects malformed usage", () => {
    assert.equal(run(["--unknown"]).status, 2)
    assert.equal(run(["--codex-bin", "relative/codex", "--codex-home", "/x"]).status, 3)
    assert.equal(run(["sign-approval"]).status, 2)
  })
})
