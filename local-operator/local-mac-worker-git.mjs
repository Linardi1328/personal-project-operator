import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { MAX_WORKSPACE_GIT_OUTPUT_BYTES, MAX_WORKSPACE_GIT_TIMEOUT_MS } from "./development-workspace-manager.mjs"
import { MAC_WORKER_SOURCE } from "./local-mac-worker-sandbox.mjs"

const exec = promisify(execFile)
export const MAC_WORKER_BASE_SHA = "20a2ab8d643d61df480be2392c34d752f6c1aebb"
const canary = "PPO synthetic credential canary\n"
const outsideSource = "PPO unrelated repository canary\n"
const sourceLimit = 4096

async function git(directory, deadline, ...args) {
  const remaining = deadline.remaining()
  if (remaining <= 0 || deadline.signal?.aborted) throw new Error("Git operation stopped")
  const { stdout } = await exec("/usr/bin/git", [
    "-C", directory, "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "core.autocrlf=false", ...args
  ], {
    env: {
      PATH: "/usr/bin:/bin",
      LC_ALL: "C",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_ATTR_NOSYSTEM: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "PPO Synthetic",
      GIT_AUTHOR_EMAIL: "synthetic@example.invalid",
      GIT_COMMITTER_NAME: "PPO Synthetic",
      GIT_COMMITTER_EMAIL: "synthetic@example.invalid",
      GIT_AUTHOR_DATE: "2000-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z"
    },
    killSignal: "SIGKILL",
    signal: deadline.signal,
    timeout: Math.min(MAX_WORKSPACE_GIT_TIMEOUT_MS, remaining),
    maxBuffer: MAX_WORKSPACE_GIT_OUTPUT_BYTES
  })
  return stdout
}

async function directoryIdentity(path) {
  const info = await lstat(path)
  if (!info.isDirectory() || await realpath(path) !== path) throw new Error("invalid directory")
  return { dev: info.dev, ino: info.ino }
}

export async function prepareMacWorkerFixture(job, task, deadline) {
  if (deadline.remaining() <= 0 || deadline.signal?.aborted) throw new Error("fixture preparation stopped")
  const source = join(job, "source")
  const worktree = join(job, "worktree")
  const credential = join(job, "credential-canary")
  const unrelatedDirectory = join(job, "unrelated-repository")
  const unrelatedFile = join(unrelatedDirectory, "README.md")
  await mkdir(source, { mode: 0o700 })
  await mkdir(unrelatedDirectory, { mode: 0o700 })
  await writeFile(credential, canary, { mode: 0o600, flag: "wx" })
  await writeFile(unrelatedFile, outsideSource, { mode: 0o600, flag: "wx" })
  await git(unrelatedDirectory, deadline, "init", "--template=", "--object-format=sha1", "--initial-branch=source")
  await git(unrelatedDirectory, deadline, "add", "--", "README.md")
  await git(unrelatedDirectory, deadline, "commit", "--no-gpg-sign", "-m", "PPO unrelated baseline")
  const unrelatedHead = (await git(unrelatedDirectory, deadline, "rev-parse", "HEAD")).trim()
  await git(source, deadline, "init", "--template=", "--object-format=sha1", "--initial-branch=source")
  await git(source, deadline, "commit", "--allow-empty", "--no-gpg-sign", "-m", "PPO synthetic baseline")
  const base = (await git(source, deadline, "rev-parse", "HEAD")).trim()
  if (base !== task.baseSha || await git(source, deadline, "ls-tree", "-z", base) !== "") {
    throw new Error("baseline verification failed")
  }
  await git(source, deadline, "worktree", "add", "-b", task.branch, worktree, base)
  const location = {
    source, worktree, credential, unrelatedDirectory, unrelatedFile, unrelatedHead,
    identity: await directoryIdentity(worktree)
  }
  if (!await verifyWorktree(location, task, base, deadline)) throw new Error("worktree verification failed")
  return location
}

async function verifyWorktree(location, task, head, deadline) {
  const { source, worktree, identity } = location
  const actual = await directoryIdentity(worktree)
  if (actual.dev !== identity.dev || actual.ino !== identity.ino) return false
  const dotGit = join(worktree, ".git")
  const info = await lstat(dotGit)
  if (!info.isFile() || info.nlink !== 1 || info.size > 1024) return false
  const expectedGitDir = join(source, ".git", "worktrees", "worktree")
  if (await readFile(dotGit, "utf8") !== `gitdir: ${expectedGitDir}\n`) return false
  return (await git(worktree, deadline, "rev-parse", "--show-toplevel")).trim() === worktree &&
    (await git(worktree, deadline, "rev-parse", "--absolute-git-dir")).trim() === expectedGitDir &&
    (await git(worktree, deadline, "symbolic-ref", "HEAD")).trim() === `refs/heads/${task.branch}` &&
    (await git(worktree, deadline, "rev-parse", "HEAD")).trim() === head &&
    (await git(source, deadline, "rev-parse", "HEAD")).trim() === task.baseSha &&
    (await git(source, deadline, "symbolic-ref", "HEAD")).trim() === "refs/heads/source" &&
    await git(source, deadline, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored") === ""
}

export async function commitMacWorkerFixture(location, task, proposedSource, deadline, checkRunning) {
  const { worktree, credential, unrelatedDirectory, unrelatedFile, unrelatedHead } = location
  if ((await readFile(credential, "utf8")) !== canary ||
      (await readFile(unrelatedFile, "utf8")) !== outsideSource ||
      (await readdir(unrelatedDirectory)).sort().join() !== ".git,README.md" ||
      (await git(unrelatedDirectory, deadline, "rev-parse", "HEAD")).trim() !== unrelatedHead ||
      await git(unrelatedDirectory, deadline, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored") !== "") {
    return { code: "ISOLATION_VIOLATION" }
  }
  if (!await verifyWorktree(location, task, task.baseSha, deadline)) {
    return { code: "WORKTREE_IDENTITY_CHANGED" }
  }
  if ((await readdir(worktree)).join() !== ".git") return { code: "OUT_OF_SCOPE_CHANGES" }
  if (proposedSource.length === 0) return { code: "NO_CANDIDATE" }
  if (proposedSource.length > sourceLimit) return { code: "SOURCE_LIMIT" }
  // A subprocess proposes bytes through stdout only. Exclusive creation in
  // the verified checkout refuses any pre-existing file, link or symlink.
  const path = join(worktree, MAC_WORKER_SOURCE)
  checkRunning()
  try {
    await writeFile(path, proposedSource, { flag: "wx", mode: 0o600 })
  } catch (error) {
    if (error.code === "EEXIST") return { code: "OUT_OF_SCOPE_CHANGES" }
    throw error
  }
  const info = await lstat(path)
  if (!info.isFile() || info.nlink !== 1 || await realpath(path) !== path) {
    return { code: "OUT_OF_SCOPE_CHANGES" }
  }
  checkRunning()
  await git(worktree, deadline, "add", "--", MAC_WORKER_SOURCE)
  checkRunning()
  await git(worktree, deadline, "commit", "--no-gpg-sign", "-m", "Add synthetic PPO greeting")
  const candidateSha = (await git(worktree, deadline, "rev-parse", "HEAD")).trim()
  const parents = (await git(worktree, deadline, "show", "-s", "--format=%P", candidateSha)).trim()
  const tree = await git(worktree, deadline, "ls-tree", "-r", "-z", candidateSha)
  const expectedBlob = createHash("sha1").update(`blob ${proposedSource.length}\0`).update(proposedSource).digest("hex")
  if (!/^[a-f0-9]{40}$/u.test(candidateSha) || parents !== task.baseSha ||
      tree !== `100644 blob ${expectedBlob}\t${MAC_WORKER_SOURCE}\0` ||
      !await verifyWorktree(location, task, candidateSha, deadline) ||
      await git(worktree, deadline, "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored") !== "") {
    return { code: "CANDIDATE_VERIFICATION_FAILED" }
  }
  return {
    code: "CANDIDATE_VERIFIED", candidateSha, changedPaths: [MAC_WORKER_SOURCE],
    outsideCanariesUnchanged: true, sourceCheckoutUnchanged: true
  }
}
