#!/usr/bin/env node
import { execFile } from "node:child_process"
import { createPublicKey, randomBytes, verify } from "node:crypto"
import { constants } from "node:fs"
import { lstat, mkdir, open, realpath, rmdir } from "node:fs/promises"
import { tmpdir, userInfo } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { promisify } from "node:util"
import { normalizeDevelopmentRunId } from "./development-run-state.mjs"
import { collaborationSha256, collaborationStableStringify } from "./software-factory-collaboration-contract.mjs"
import { SOFTWARE_FACTORY_REMOTE_MAX_ENVELOPE_BYTES } from "./software-factory-remote-contract.mjs"
import { MAC_WORKER_BASE_SHA, commitMacWorkerFixture, prepareMacWorkerFixture } from "./local-mac-worker-git.mjs"
import { MAC_WORKER_SOURCE, runMacWorkerFixture, withMacWorkerProbeTarget } from "./local-mac-worker-sandbox.mjs"

const protocol = "ppo-local-mac-worker-v1"
const fixtureModel = "none"
const maxDurationMs = 30000
const maxApprovalAgeMs = 5 * 60 * 1000
const sha256 = /^[0-9a-f]{64}$/u
const safeRoot = /^\/[A-Za-z0-9_./ -]+$/u
const status = (code, outcome = "blocked") => ({ protocol, status: outcome, code })
const canonical = collaborationStableStringify
const exec = promisify(execFile)

function exactKeys(value, keys) {
  return value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).sort().join(",") === keys
}

function parseApproval(input, ownerKey, mode) {
  if (typeof input !== "string" || Buffer.byteLength(input) > SOFTWARE_FACTORY_REMOTE_MAX_ENVELOPE_BYTES) {
    throw new Error("invalid approval")
  }
  const envelope = JSON.parse(input)
  if (!exactKeys(envelope, "signature,task") ||
      (input !== canonical(envelope) && input !== `${canonical(envelope)}\n`)) {
    throw new Error("invalid approval encoding")
  }
  const { signature, task } = envelope
  if (typeof signature !== "string" || !/^[A-Za-z0-9_-]{86}$/u.test(signature)) throw new Error("invalid signature")
  const bytes = Buffer.from(signature, "base64url")
  if (bytes.toString("base64url") !== signature ||
      !verify(null, Buffer.from(`${protocol}\n${canonical(task)}`), ownerKey, bytes)) {
    throw new Error("signature verification failed")
  }
  if (!exactKeys(task, "allowedPaths,baseSha,branch,budget,expiresAt,issuedAt,maxDurationMs,mode,model,operations,projectId,repository,runId") ||
      typeof task.runId !== "string" || normalizeDevelopmentRunId(task.runId) !== task.runId ||
      task.projectId !== "ppo-mac-worker-fixture" || task.repository !== "synthetic:ppo-mac-worker-empty-v1" ||
      task.branch !== `ppo/local-mac-fixture/${task.runId}` || task.baseSha !== MAC_WORKER_BASE_SHA ||
      task.mode !== mode || canonical(task.allowedPaths) !== canonical([MAC_WORKER_SOURCE]) ||
      canonical(task.operations) !== canonical(["workspace.read", "workspace.write", "candidate.commit"]) ||
      !Number.isSafeInteger(task.maxDurationMs) || task.maxDurationMs < 1000 || task.maxDurationMs > maxDurationMs ||
      !exactKeys(task.budget, "maxSpendMicros,providerRequests")) throw new Error("invalid scope")
  const fixture = mode === "fixture"
  const { maxSpendMicros, providerRequests } = task.budget
  if (fixture ? (task.model !== fixtureModel || maxSpendMicros !== 0 || providerRequests !== 0) :
    (typeof task.model !== "string" || !/^[a-z0-9][a-z0-9.-]{0,63}$/u.test(task.model) ||
    !Number.isSafeInteger(maxSpendMicros) || maxSpendMicros <= 0 ||
    !Number.isSafeInteger(providerRequests) || providerRequests <= 0)) throw new Error("invalid budget or model")
  const now = Date.now()
  if (!Number.isSafeInteger(task.issuedAt) || !Number.isSafeInteger(task.expiresAt) ||
      task.issuedAt > now || task.expiresAt <= now || task.expiresAt - task.issuedAt > maxApprovalAgeMs ||
      task.expiresAt - task.issuedAt < task.maxDurationMs) throw new Error("invalid approval lifetime")
  return task
}

async function readPrivateFile(path, limit) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid() || info.mode & 0o077 ||
        info.size === 0 || info.size > limit) throw new Error("unsafe private file")
    const data = Buffer.alloc(limit + 1)
    const { bytesRead } = await handle.read(data, 0, data.length, 0)
    if (bytesRead !== info.size) throw new Error("file changed during read")
    return data.subarray(0, bytesRead).toString("utf8")
  } finally {
    await handle.close()
  }
}

async function checkMacTrustPath(root, anchor) {
  const paths = [anchor]
  for (let path = root; ; path = dirname(path)) {
    const info = await lstat(path)
    const rootSticky = info.uid === 0 && Boolean(info.mode & 0o1000)
    if (!info.isDirectory() || ![0, process.getuid()].includes(info.uid) ||
        ((info.mode & 0o022) && !rootSticky)) throw new Error("unsafe trust ancestor")
    paths.push(path)
    if (path === "/") break
  }
  // macOS may show an xattr marker even when a granting ACL is also present.
  // Inspect ACL entry lines, including on the ancestors of the trust root.
  const { stdout } = await exec("/bin/ls", ["-lden", ...paths], {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }, timeout: 1000, killSignal: "SIGKILL", maxBuffer: 8192
  })
  for (const line of stdout.split("\n")) {
    if (/^\s+\d+:/u.test(line) && !/^\s+\d+: \S+ deny [^\n]+$/u.test(line)) {
      throw new Error("untrusted access control entry")
    }
  }
}

async function trustedOwner(root) {
  if (process.getuid?.() === undefined || process.getuid() === 0 ||
      !safeRoot.test(root) || resolve(root) !== root || await realpath(root) !== root) throw new Error("invalid root")
  // Pin the trust anchor and journal beneath the logged-in worker's private
  // directory. No task, environment variable, or CLI flag selects this path.
  const dir = await lstat(root)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || dir.mode & 0o077) throw new Error("unsafe root")
  const anchor = join(root, "owner.pub")
  if (process.platform === "darwin") await checkMacTrustPath(root, anchor)
  const pem = await readPrivateFile(anchor, 256)
  if (!pem.startsWith("-----BEGIN PUBLIC KEY-----\n")) throw new Error("invalid trust anchor")
  const key = createPublicKey(pem)
  if (key.asymmetricKeyType !== "ed25519" ||
      key.export({ format: "pem", type: "spki" }).toString() !== pem) throw new Error("invalid trust anchor")
  return key
}

async function syncDirectory(path) {
  const handle = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
  try { await handle.sync() } finally { await handle.close() }
}

async function writeRecord(dir, filename, record) {
  const handle = await open(join(dir, filename), "wx", 0o600)
  try {
    await handle.writeFile(`${canonical(record)}\n`)
    await handle.sync()
  } finally {
    await handle.close()
  }
  await syncDirectory(dir)
}

async function lookupJournal(root, job, requestHash, ownsLock = false) {
  try {
    const info = await lstat(job)
    if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) {
      return status("RECEIPT_UNCERTAIN", "uncertain")
    }
  } catch (error) {
    if (error.code === "ENOENT") return null
    throw error
  }

  try {
    const raw = await readPrivateFile(join(job, "result.json"), 4096)
    const receipt = JSON.parse(raw)
    if (raw !== `${canonical(receipt)}\n` || receipt.protocol !== protocol ||
        !sha256.test(receipt.requestHash) || receipt.status === "uncertain") {
      return status("RECEIPT_UNCERTAIN", "uncertain")
    }
    if (!ownsLock) {
      try {
        await lstat(join(root, "active"))
        return status("RECEIPT_UNCERTAIN", "uncertain")
      } catch (error) {
        if (error.code !== "ENOENT") throw error
      }
    }
    return receipt.requestHash === requestHash
      ? { ...status("ALREADY_PROCESSED"), receipt }
      : status("RUN_ID_ALREADY_USED")
  } catch {
    return status("RECEIPT_UNCERTAIN", "uncertain")
  }
}

function taskDeadline(task) {
  const expires = performance.now() + Math.max(0, Math.min(task.maxDurationMs, task.expiresAt - Date.now()))
  return {
    remaining: () => Math.floor(Math.min(expires - performance.now(), task.expiresAt - Date.now()))
  }
}

function stopReason(deadline, signal) {
  if (signal?.aborted) return signal.reason === "pause" ? "PAUSED" : "CANCELLED"
  return deadline.remaining() <= 0 ? "DEADLINE_EXCEEDED" : null
}

async function executeFixture(root, job, task, requestHash, { signal, scenario }) {
  const deadline = taskDeadline(task)
  const active = join(root, "active")
  try {
    await mkdir(active, { mode: 0o700 })
  } catch (error) {
    if (error.code === "EEXIST") return status("WORKER_BUSY_OR_UNCERTAIN")
    throw error
  }

  let release = false
  try {
    const replay = await lookupJournal(root, job, requestHash, true)
    if (replay) {
      release = true
      return replay
    }
    const earlyStop = stopReason(deadline, signal)
    if (earlyStop) {
      release = true
      return status(earlyStop)
    }
    await syncDirectory(root)
    await mkdir(job, { mode: 0o700 })
    await syncDirectory(root)
    await writeRecord(job, "intent.json", {
      protocol, requestHash, runId: task.runId, workerPid: process.pid,
      startedAt: new Date().toISOString(), worktree: join(job, "worktree"), expiresAt: task.expiresAt
    })
    const location = await prepareMacWorkerFixture(job, task, deadline)
    let processEvidence
    const token = randomBytes(32).toString("hex")
    const proc = await withMacWorkerProbeTarget(port => runMacWorkerFixture({
      ...location, port, token, deadline, signal, scenario,
      recordProcess: async identity => {
        processEvidence = { ...identity, worktree: location.worktree, worktreeIdentity: location.identity }
        await writeRecord(job, "process.json", { requestHash, ...processEvidence })
      }
    }))
    let candidate = { code: stopReason(deadline, signal) || proc.code }
    // An unacknowledged stop takes precedence over elapsed time or cancellation.
    if (proc.code === "TERMINATION_UNCERTAIN" || proc.code === "ISOLATION_VIOLATION") candidate = { code: proc.code }
    if (candidate.code === "EXITED") {
      candidate = await commitMacWorkerFixture(location, task, proc.proposedSource, deadline, () => {
        if (stopReason(deadline, signal)) throw new Error("commit interrupted")
      })
    }

    const uncertain = ["TERMINATION_UNCERTAIN", "ISOLATION_VIOLATION"].includes(candidate.code)
    const stopped = stopReason(deadline, signal)
    if (!uncertain && stopped) candidate = { code: stopped }
    const result = {
      ...status(candidate.code, uncertain ? "uncertain" : candidate.code === "CANDIDATE_VERIFIED" ? "success" : "failed"),
      requestHash, runId: task.runId, execution: "synthetic-fixture", providerRequests: 0,
      baseSha: task.baseSha, branch: task.branch,
      evidence: { process: processEvidence ?? null, output: proc.evidence ?? null },
      ...candidate
    }
    await writeRecord(job, "result.json", result)
    // A candidate could have been recorded locally just as the deadline passed.
    // Keep the lock latched and withhold success if completion is ambiguous.
    if (result.status === "success" && stopReason(deadline, signal)) {
      return status("FINAL_ACKNOWLEDGMENT_UNCERTAIN", "uncertain")
    }
    release = !uncertain
    return result
  } finally {
    if (release) {
      await rmdir(active)
      await syncDirectory(root)
    }
  }
}

async function runLocalMacWorker(input, { root, mode, signal, scenario } = {}) {
  if (!["fixture", "smoke"].includes(mode)) return status("REQUEST_INVALID")
  let ownerKey
  try { ownerKey = await trustedOwner(root) } catch { return status("DISABLED_NO_OWNER_TRUST") }
  let task
  try { task = parseApproval(input, ownerKey, mode) } catch { return status("AUTHORIZATION_DENIED") }
  // A scoped signature alone cannot establish safe credential custody, network
  // separation, or a provider-enforced hard usage cap.
  if (mode === "smoke") return status("REAL_AGENT_SMOKE_PENDING")
  if (process.platform !== "darwin") return status("ISOLATION_UNAVAILABLE")
  const requestHash = collaborationSha256(`${protocol}\n${canonical(task)}`)
  const job = join(root, `job-${task.runId}`)
  try {
    const replay = await lookupJournal(root, job, requestHash)
    return replay ?? await executeFixture(root, job, task, requestHash, { signal, scenario })
  } catch {
    return status("JOURNAL_OR_WORKTREE_UNCERTAIN", "uncertain")
  }
}

// Exercise the same supervisor against throwaway trust anchors in node:test.
export async function runLocalMacWorkerForTest(input, options) {
  if (!process.env.NODE_TEST_CONTEXT ||
      dirname(options.root) !== await realpath(tmpdir()) ||
      !/^ppo-mac-worker-[a-zA-Z0-9]{6}$/u.test(basename(options.root))) return status("TEST_ENTRY_DENIED")
  return runLocalMacWorker(input, options)
}

async function readApprovalStdin(signal) {
  const chunks = []
  let count = 0
  const stop = () => process.stdin.destroy()
  const timer = setTimeout(stop, 5000)
  signal.addEventListener("abort", stop, { once: true })
  try {
    for await (const chunk of process.stdin) {
      count += chunk.length
      if (count > SOFTWARE_FACTORY_REMOTE_MAX_ENVELOPE_BYTES) throw new Error("oversized approval")
      chunks.push(chunk)
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
  } finally {
    clearTimeout(timer)
    signal.removeEventListener("abort", stop)
  }
}

async function main() {
  const [argument, extra] = process.argv.slice(2)
  if (extra !== undefined || !["--fixture", "--smoke"].includes(argument)) return status("REQUEST_INVALID")
  const control = new AbortController()
  for (const event of ["SIGINT", "SIGTERM", "SIGUSR2"]) {
    process.once(event, () => control.abort(event === "SIGUSR2" ? "pause" : "cancel"))
  }
  const root = join(userInfo().homedir, ".ppo-local-mac-worker")
  let input
  try { input = await readApprovalStdin(control.signal) } catch { return status("REQUEST_INVALID") }
  return runLocalMacWorker(input, { root, mode: argument.slice(2), signal: control.signal })
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const result = await main().catch(() => status("WORKER_UNCERTAIN", "uncertain"))
  process.stdout.on("error", () => { process.exitCode = 2 })
  process.stdout.write(`${JSON.stringify(result)}\n`)
  process.exitCode = result.status === "success" ? 0 : 2
}
