#!/usr/bin/env node
import { readFile } from "node:fs/promises"
import { isAbsolute } from "node:path"
import { pathToFileURL } from "node:url"
import {
  TRUSTED_MAC_WORKER_ID,
  TRUSTED_MAC_WORKER_RESULT_SCHEMA,
  TRUSTED_MAC_WORKER_MODE,
  TrustedMacWorkerError,
  WORKER_AUTHORITY,
  loadWorkerTrustFile,
  recoverTrustedMacWorker,
  runTrustedMacWorkerOnce
} from "./trusted-mac-worker.mjs"

// RIC-197 one-shot entrypoint. Disabled unless PPO_TRUSTED_MAC_WORKER_TRUST_FILE
// names a private, owner-authored trust file. It accepts exactly one assignment
// file, prints exactly one JSON result, and exits. It never listens on a socket,
// polls a coordinator, or installs itself as a service.

export const TRUSTED_MAC_WORKER_TRUST_FILE_ENV = "PPO_TRUSTED_MAC_WORKER_TRUST_FILE"

function disabledResult(code) {
  return {
    schema: TRUSTED_MAC_WORKER_RESULT_SCHEMA,
    workerId: TRUSTED_MAC_WORKER_ID,
    mode: TRUSTED_MAC_WORKER_MODE,
    outcome: "denied",
    code,
    retryAllowed: false,
    authority: WORKER_AUTHORITY
  }
}

function exitCodeFor(result) {
  if (result.outcome === "succeeded" || result.outcome === "recovered") return 0
  if (result.code === "WORKER_DISABLED") return 3
  if (result.outcome === "uncertain") return 4
  return 2
}

export async function main(argv, env = process.env) {
  const [command, assignmentPath] = argv
  let trust
  try {
    trust = await loadWorkerTrustFile(env[TRUSTED_MAC_WORKER_TRUST_FILE_ENV])
  } catch (error) {
    const code = error instanceof TrustedMacWorkerError ? error.code : "WORKER_DISABLED"
    return { result: disabledResult(code), exitCode: code === "WORKER_DISABLED" ? 3 : 2 }
  }

  // Recovery takes no flags: there is no operator assertion that can stand in
  // for evidence that no task process survives.
  if (command === "recover" && argv.length === 1) {
    try {
      const result = await recoverTrustedMacWorker(trust)
      return { result, exitCode: exitCodeFor(result) }
    } catch {
      // Never let a failure escape without the promised single structured result; the lock and
      // journals stay in place for another recovery attempt.
      return { result: { ...disabledResult("RECOVERY_FAILED"), outcome: "uncertain" }, exitCode: 4 }
    }
  }
  if (command === "run" && argv.length === 2 && isAbsolute(assignmentPath ?? "")) {
    let assignment
    try {
      assignment = JSON.parse(await readFile(assignmentPath, "utf8"))
    } catch {
      return { result: disabledResult("ASSIGNMENT_UNREADABLE"), exitCode: 2 }
    }
    const controller = new AbortController()
    const onSignal = () => controller.abort()
    process.once("SIGINT", onSignal)
    process.once("SIGTERM", onSignal)
    try {
      const result = await runTrustedMacWorkerOnce(assignment, trust, { signal: controller.signal })
      return { result, exitCode: exitCodeFor(result) }
    } catch {
      return { result: { ...disabledResult("WORKER_INTERNAL_ERROR"), outcome: "uncertain" }, exitCode: 4 }
    }
  }
  return { result: disabledResult("USAGE"), exitCode: 2 }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { result, exitCode } = await main(process.argv.slice(2))
  process.stdout.write(`${JSON.stringify(result)}\n`)
  process.exitCode = exitCode
}
