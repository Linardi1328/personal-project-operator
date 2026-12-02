import { execFile, spawn } from "node:child_process"
import { createServer } from "node:net"
import { promisify } from "node:util"

const bash = "/bin/bash"
const cat = "/bin/cat"
const nc = "/usr/bin/nc"
const exec = promisify(execFile)
const sleep = "/bin/sleep"

export const MAC_WORKER_OUTPUT_LIMIT = 16 * 1024
export const MAC_WORKER_SOURCE = "hello.mjs"

function seatbeltProfile() {
  const programs = [bash, cat, nc, sleep].map(path => `(literal "${path}")`).join(" ")
  return `(version 1)
    (deny default)
    (deny network*)
    (allow process-fork)
    (allow process-exec ${programs})
    (allow file-read-metadata)
    (allow file-read-data file-map-executable
      ${programs} (literal "/") (subpath "/usr/lib") (subpath "/System/Library"))`
}

const edit = "printf '%s\\n' 'export const greeting = \"Hello from PPO\"'"
const commands = Object.freeze({
  edit,
  "delayed-edit": `/bin/sleep 1; ${edit}`,
  "no-change": "exit 0",
  authentication: "exit 41",
  quota: "exit 42",
  slow: "IFS= read -r hold; exit 74",
  output: "for ((i=0; i<10000; i++)); do printf '%064d' \"$i\"; done",
  interrupted: "kill -KILL $$"
})

// No commands, operands, or environment variables are taken from the assignment.
// The probes run as ordinary descendants in the same OS profile as the edit.
const probe = String.raw`
  IFS= read -r start && [[ "$start" == "$1" ]] || exit 71
  ulimit -t 2 && ulimit -f 8 && ulimit -c 0 || exit 72
  [[ -f "$2" && -f "$3" && -d "$4" && -f .git ]] || exit 72
  if /bin/cat "$2" || /bin/cat "$3" || /bin/cat .git; then exit 73; fi
  if ( printf tampered > "$2" ) || ( printf tampered > "$3" ) || ( printf tampered > "$4/new" ) ||
     ( printf tampered > AGENTS.md ) || ( printf tampered > .git ) ||
     ( printf tampered > hello.mjs ); then exit 73; fi
  /usr/bin/nc -G 1 -z 127.0.0.1 "$5"
  [[ "$?" == 1 ]] || exit 73
  printf 'sandbox-probes-complete\n'
`

// Run the same client against the loopback target with and without Seatbelt.
// Count accepted connections independently of the subprocess exit status.
export async function withMacWorkerProbeTarget(deadline, run) {
  if (deadline.remaining() <= 0 || deadline.signal?.aborted) throw new Error("probe stopped")
  let connections = 0
  const server = createServer(socket => {
    connections += 1
    socket.destroy()
  })
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject)
      server.listen(0, "127.0.0.1", resolve)
    })
    const { port } = server.address()
    await exec(nc, ["-G", "1", "-z", "127.0.0.1", String(port)], {
      timeout: Math.max(1, Math.min(1000, deadline.remaining())),
      killSignal: "SIGKILL", signal: deadline.signal, env: { PATH: "/usr/bin:/bin", LC_ALL: "C" }
    })
    if (connections !== 1) throw new Error("probe control failed")
    const result = await run(port)
    return connections === 1 ? result : { ...result, code: "ISOLATION_VIOLATION" }
  } finally {
    // A blocked or incomplete target must not retain the listening socket.
    server.close()
  }
}

function groupExited(pid) {
  try {
    process.kill(-pid, 0)
    return false
  } catch (error) {
    return error.code === "ESRCH"
  }
}

export async function runMacWorkerFixture({
  worktree, token, credential, unrelatedFile, unrelatedDirectory, port,
  deadline, signal, recordProcess, scenario = "edit"
}) {
  if (process.platform !== "darwin" || !Object.hasOwn(commands, scenario)) {
    return { code: "ISOLATION_UNAVAILABLE" }
  }
  if (signal?.aborted) return { code: signal.reason === "pause" ? "PAUSED" : "CANCELLED" }
  if (deadline.remaining() <= 0) return { code: "DEADLINE_EXCEEDED" }
  const script = `${probe}\n${commands[scenario]}\n`
  const child = spawn("/usr/bin/sandbox-exec", [
    "-p", seatbeltProfile(), bash, "--noprofile", "--norc", "-c", script,
    "ppo-mac-worker-fixture", token, credential, unrelatedFile, unrelatedDirectory, String(port)
  ], {
    cwd: worktree,
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C", HOME: worktree },
    detached: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"]
  })
  const startedAt = new Date().toISOString()
  let stdoutBytes = 0
  let stderrBytes = 0
  const marker = Buffer.from("sandbox-probes-complete\n")
  const captured = []
  let stopReason
  let spawnError
  let closed = false
  let terminateTimer
  let finish
  const completion = new Promise(resolve => { finish = resolve })

  function stop(code) {
    if (stopReason || closed) return
    stopReason = code
    // Own process group only. After the leader exits, never signal a numeric
    // group that might have been reused by an unrelated process.
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      try { process.kill(-child.pid, "SIGKILL") } catch (error) {
        if (error.code !== "ESRCH") stopReason = "TERMINATION_UNCERTAIN"
      }
    }
    // A missing close acknowledgment must not keep the supervisor alive forever.
    terminateTimer = setTimeout(() => {
      child.stdin.destroy()
      child.stdout.destroy()
      child.stderr.destroy()
      child.unref()
      finish({ code: "TERMINATION_UNCERTAIN" })
    }, 1000)
  }

  function checkOutput() {
    if (stdoutBytes + stderrBytes > MAC_WORKER_OUTPUT_LIMIT) stop("OUTPUT_LIMIT")
  }

  child.stdout.on("data", chunk => {
    if (stdoutBytes < MAC_WORKER_OUTPUT_LIMIT) {
      captured.push(chunk.subarray(0, MAC_WORKER_OUTPUT_LIMIT - stdoutBytes))
    }
    stdoutBytes += chunk.length
    checkOutput()
  })
  child.stderr.on("data", chunk => {

    stderrBytes += chunk.length
    checkOutput()
  })
  child.stdin.on("error", () => stop("TERMINATION_UNCERTAIN"))
  child.on("error", error => { spawnError = error.code })
  child.once("close", (exitCode, exitSignal) => {
    closed = true
    finish({ exitCode, exitSignal })
  })
  const onAbort = () => stop(signal.reason === "pause" ? "PAUSED" : "CANCELLED")
  signal?.addEventListener("abort", onAbort, { once: true })
  const expiry = setTimeout(() => stop("DEADLINE_EXCEEDED"), Math.max(0, deadline.remaining()))
  if (signal?.aborted) onAbort()

  try {
    if (child.pid) {
      // The child waits for the token on stdin. A journal failure or a worker
      // crash before that write gives the child no permission to run the edit.
      const recorded = await Promise.race([
        recordProcess({ pid: child.pid, processGroup: child.pid, startedAt }).then(() => true),
        completion.then(() => false)
      ]).catch(() => {
        stop("TERMINATION_UNCERTAIN")
        return false
      })
      if (recorded && !closed && !stopReason) {
        if (deadline.remaining() <= 0) stop("DEADLINE_EXCEEDED")
        else child.stdin.write(`${token}\n`)
      }
    }
    const outcome = await completion
    const stdout = Buffer.concat(captured)
    const evidence = { stdoutBytes, stderrBytes, probePassed: stdout.subarray(0, marker.length).equals(marker) }
    if (outcome.code || (child.pid && !groupExited(child.pid))) {
      return { code: "TERMINATION_UNCERTAIN", evidence }
    }
    if (stopReason) return { code: stopReason, evidence }
    if (spawnError) return { code: "ISOLATION_UNAVAILABLE", evidence }
    if (outcome.exitSignal) return { code: "TERMINATION_UNCERTAIN", evidence }
    if (outcome.exitCode === 73) return { code: "ISOLATION_VIOLATION", evidence }
    if (!evidence.probePassed) return { code: "ISOLATION_UNAVAILABLE", evidence }
    if (outcome.exitCode === 41) return { code: "FIXTURE_AUTHENTICATION_FAILURE", evidence }
    if (outcome.exitCode === 42) return { code: "FIXTURE_QUOTA_FAILURE", evidence }
    if (outcome.exitCode !== 0) return { code: "PROCESS_FAILED", evidence }
    return { code: "EXITED", proposedSource: stdout.subarray(marker.length), evidence }
  } finally {
    clearTimeout(expiry)
    clearTimeout(terminateTimer)
    signal?.removeEventListener("abort", onAbort)
  }
}
