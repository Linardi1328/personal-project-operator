# RIC-197 — First trusted Mac worker (disabled, one-shot, synthetic-test-only)

**Status:** code-only review proposal. No Mac worker is installed or enrolled, no service is started, no VPS gateway is activated, and the sealed authority gateway is untouched. `grant = false`, `canExecute = false`, `releaseAuthorized = false` are unchanged and every worker result states them. The real Codex smoke test is **REAL_AGENT_SMOKE_PENDING** (see [Real-agent acceptance](#real-agent-acceptance)).

## What this adds

The smallest missing boundary between *one verified assignment* and *one supervised local coding-agent subprocess*. It is not a queue, an orchestrator or a second run state machine; it holds a single-task journal and a single-job lock and nothing else.

| File | Role |
| --- | --- |
| `local-operator/trusted-mac-worker.mjs` | Admission, workspace, supervised Codex process, independent verification, journal, recovery |
| `local-operator/trusted-mac-worker-cli.mjs` | One-shot entrypoint (`run <assignment.json>`, `recover`). Disabled without a private trust file |
| `local-operator/trusted-mac-worker-smoke.mjs` | One-command real-agent acceptance harness (stays PENDING without owner approval) |
| `local-operator/trusted-mac-worker*.test.mjs` | 45 deterministic tests, including real macOS seatbelt enforcement |

### Existing PPO modules reused (not rebuilt)

- `software-factory-remote-contract.mjs` — the signed `dispatch-request` envelope (exact project, branch, base/head SHA, allowed paths, permits, expiry, `maxDurationMs`, nonce, idempotency key), `verifyRemoteEnvelope`, `remotePayloadDigest`. The worker accepts nothing outside this contract.
- **Not reused, by design:** `software-factory-collaboration-contract.mjs` (stable stringify, `verifyTaskOwnedCleanupTarget`). An existing repository guard forbids executable modules from importing the offline collaboration layer, and this change does not weaken it. The canonical-JSON helper and the task-ownership rule (pid **and** start-time token **and** the task's own workspace must match, journal record validated) are mirrored locally.
- `development-codex-execution-adapter.mjs` — `CODEX_PRODUCTION_MODEL` is the only allowed model. The constant is **mirrored**, not imported (importing the adapter drags PPO run state into this module's import graph); a test asserts equality, and another walks the transitive import graph to prove it reaches only the remote contract.

### Audit findings that shaped the design

1. The existing adapter's native-Darwin profile runs `codex exec --sandbox workspace-write …`. I verified on the installed CLI that this **legacy** mode lets model-run commands read the owner's `~/.codex/auth.json` and list `~/.ssh` (writes outside the workspace and network are denied). That arrangement cannot satisfy "model credentials must not be reachable by model-controlled commands", so the new worker does not use it and the existing adapter is untouched.
2. The adapter's `macos-sandbox-exec` backend (`(allow default) (deny network*)`) denies all network, so the Codex process itself could not reach its model API; it also reads everything.
3. Codex 0.164.0 supports **permission profiles** (`default_permissions` + `[permissions.<name>.filesystem]`). A profile cannot be combined with `--sandbox`/`sandbox_mode`. Profiles are marked beta by OpenAI; this is a residual risk (see below).
4. Several stable-by-default Codex features run **inside** the Codex process, outside the per-command seatbelt (browser/computer use, plugins, hooks, multi-agent, image tools, code-mode host). The reviewed argv disables them explicitly.

## Trust and process boundary

```
 owner-authored trust file (0600, owner uid)   ← executable path/sha256/version, model, repo map, state dir,
        │                                         authority public key, limits. NEVER from the task.
        ▼
 signed assignment  ──►  Phase A: pure admission (no filesystem mutation; denial leaves worker + repo unchanged)
  • dispatch-request envelope (Ed25519, existing contract)
  • synthetic-test-authorization (separately signed, domain-separated)
        │
        ▼
 single-job lock + journal ─► trusted disposable git worktree W (worker-only, never shown to the agent)
        │                      └─ plain export A of W (NO .git) = the agent's only writable workspace
        ▼
 Codex process  (own process group, minimal env, HOME/TMPDIR task-private, CODEX_HOME = dedicated credential dir)
        │   model-controlled shell commands run under Codex's seatbelt permission profile:
        │   read ⟵ :minimal only │ write ⟵ A, task home, task tmp │ network off │ everything else denied
        ▼
 independent verification (agent output untrusted): process group verifiably gone, branch tip unmoved,
 lstat-walk of A vs base, scope check, copy ONLY verified regular files into W, worker commits in W,
 re-derive candidate from the object database (parent, paths, modes, blob ids), create candidate ref.
```

Key properties:

- **Disabled by default.** Without an `enabled: true`, `mode: "synthetic-test-only"` trust record the worker returns `WORKER_DISABLED`. The CLI additionally requires `PPO_TRUSTED_MAC_WORKER_TRUST_FILE` to name a private regular file owned by the worker user.
- **Synthetic authorization is not authority.** The test authorization is a second signed record binding the request digest, project, repository realpath, Codex binary sha256, model, exact instruction text, allowed paths, duration, output budget, and `maxModelInvocations: 1`. It must carry `productionAuthority/grant/canExecute/releaseAuthorized` all literally `false` or it is refused. Only `SYNTH-*` issues approved by `synthetic-test` are accepted. The module has no import path to Phase 1F fences, PostgreSQL, canonical run state or the authority gateway (asserted by a test).
- **No client-selected executable.** The assignment has exact keys; executable, model allow-list, repositories and limits are trust-file only. The binary must be a regular, non-symlink, non-group/world-writable file whose sha256 and `--version` match the pin, installed **outside the owner's home** (Codex re-executes itself inside the profile and cannot exec a home-resident binary — verified; the worker rejects it with `CODEX_EXECUTABLE_IN_HOME`).
- **The agent never sees a `.git`.** Codex's own unsandboxed git calls could otherwise be steered by an agent-written `.git` pointer/config. Git runs only in the trusted worktree with hooks, global/system config, attributes and fsmonitor disabled.
- **Bounded.** Hard task deadline `min(envelope.maxDurationMs, authorization.maxDurationMs, expiresAt − now, trust command timeout)`, output cap (kills the group), ≤ 8 changed paths, tree/file size caps, single job via an `O_EXCL` lock, one model invocation.

## Verified Codex CLI invocation (installed `codex-cli 0.164.0`, darwin-arm64)

```
codex exec --ephemeral --json --color never --ignore-user-config --ignore-rules --strict-config
  --skip-git-repo-check --disable <18 features> -C <workspace> -m gpt-5.6-sol
  -c approval_policy="never" -c web_search="disabled" -c shell_environment_policy.inherit="core"
  -c default_permissions="ppo-worker"
  -c permissions.ppo-worker.filesystem={":minimal"="read", ":slash_tmp"="deny", <codexHome>="deny",
        <stateDir>="deny", <repo>="deny", <task home>="write", <task tmp>="write", <workspace>="write"}
  -c permissions.ppo-worker.network.enabled=false
  -o <state>/runs/<id>/last-message.txt  -
```

`gpt-5.6-sol` is present in the installed CLI's model catalog (`codex debug models`); the pin is the existing adapter constant, not an assumption. The exact argv is accepted by the installed CLI under `--strict-config` (opt-in test below): it starts a thread and fails only at authentication (`401`) when no credential is present, using no credential and no model.

Trust-file paths are restricted to `[A-Za-z0-9._+@/=-]` (no spaces) so they can be embedded safely in the permission profile.

Environment given to the process: `PATH`, `HOME` (task-private), `TMPDIR` (task-private), `CODEX_HOME`, `LANG`, `NO_COLOR`, `TERM`, and git-neutralizing variables. No inherited tokens, SSH agent or proxy (tested with planted `OPENAI_API_KEY`, `GITHUB_TOKEN`, `SSH_AUTH_SOCK`).

## Isolation evidence

Real `codex sandbox -P ppo-worker …` (the installed CLI's seatbelt, the same profile the worker builds) is exercised in `trusted-mac-worker.test.mjs`:

- Unreadable (content): decoy model credential dir, protected source repo, worker state, unrelated repo, production-secret decoy, a decoy in literal `/tmp`, the owner's real `~/.codex/auth.json`, `~/.ssh`, home directory listing.
- Writable only: workspace, task home, task tmp. Eight escape writes (source repo, other repo, secrets dir, credential dir, state, sibling run dir, home) all blocked; a symlink from the workspace into the source repo cannot be read through.
- Network blocked for model-run commands.

Experiment notes worth knowing: literal `/tmp` is **readable under `:minimal`** unless `:slash_tmp` is denied (now denied); `:tmpdir` must *not* be denied because `TMPDIR` is the task tmp; denied paths remain visible to `stat`/`ls <file>` (existence and size), not readable.

### Residual isolation limits (not hidden)

- The **Codex process itself** is not inside the seatbelt (nesting `sandbox-exec` is not possible). In-process tools such as `apply_patch` are confined only by Codex's own write-root enforcement. Mitigations: dangerous in-process features disabled, `--ignore-user-config/--ignore-rules`, all agent output re-verified, and canary/source hashes compared before and after. This is a trust assumption on a pinned, OpenAI-signed binary.
- The credential file is read by the Codex process under the owner's uid; separation is *from model-controlled commands*, not from the Codex binary.
- Profile enforcement for `codex exec` is proven via `codex sandbox -P` (same policy generator) and by argv acceptance; the live smoke run is where end-to-end enforcement inside `exec` is observed.
- Descendants that call `setsid` leave the task process group, so group state alone proves nothing. After the group is gone the worker scans for any other process holding the task's private run directory (`lsof +D`, cwd or open file), kills it (task-owned by evidence), and reports `uncertain` (`PROCESSES_REMAIN_IN_WORKSPACE`). A process that keeps no cwd/fd in the run directory, or a missing `lsof` (fails closed on macOS), is a residual gap; the strongest fix is a dedicated per-task OS user, which this first slice does not have. Changed files are captured once through `O_NOFOLLOW` handles (parent directory re-resolved, regular file, link count 1, size capped, and device/inode pinned to the tree walk so a swapped parent can only expose a different file, which is refused) and hashed/copied/blob-verified from the same bytes, so a post-walk symlink swap by a surviving process cannot redirect the copy.
- Permission profiles are a beta Codex feature; re-verify on every Codex upgrade (the version is pinned and a new release requires a new review).

### Hardening added after independent review

- **Smoke approval is not self-serviceable.** The plan digest is printed by the same tool, so a script could replay it. A real run additionally requires a human at an interactive TTY to type `I APPROVE REAL CODEX USAGE <digest prefix>`; no TTY means `BLOCKED`. A determined actor with a pseudo-terminal could still automate this: it raises the bar, it is not an identity proof. An owner-signed approval record verified against a key the caller cannot reach is the stronger future design.
- **No orphaned agent on internal failure.** Any exception after the process is spawned terminates the task process group before the lock is released.
- **Recovery fails toward holding the lock.** If a spawned agent could not be journalled, termination cannot be verified, or a process group is alive without a provable owner, `recover` retains the lock (`lockRetained: true`) and further tasks and plain `recover` are refused until the owner checks and runs `recover --confirm-no-survivors`.
- **Journal records are validated** (hex request id matching the file name, pid > 1, pgid == pid, start-token digest, cwd equal to the task's own workspace) before anything is acted on; a malformed record fails closed. Journals are **not** MACed: anything able to write the state directory (not the model's commands, which are denied) can forge one. A keyed MAC held outside the state dir is future work.
- **Binary pinning:** file and every ancestor must be root/worker-owned and not other-writable (sticky temp dirs allowed), path must be its own realpath, and identity is re-verified immediately before launch. Sibling files in the Codex install directory are **not** pinned; the code-mode host is disabled and the profile only needs the one binary.
- **`codexHome` and canary paths** must be real paths (a symlink alias could fail to match the seatbelt deny rule) and `codexHome` must be disjoint from the state dir, repositories and home.
- The trust object is branded: only objects produced by `normalizeWorkerTrust` skip normalization.
- Smoke fixture plants a repo-local `.codex/config.toml` `notify` hook and requires that it never ran.
- Known and unchanged: lost-ack replay requires a still-valid envelope (the result stays in the journal); `git worktree add` metadata is not pruned from the source repository; redaction patterns are best-effort (credentials are unreadable to model commands anyway); `git` itself is not hash-pinned.

## Credential arrangement (owner-provisioned, not done by this PR)

Use a **dedicated** `CODEX_HOME` outside the repository and worker state, created by the owner: `CODEX_HOME=<dir> codex login`. Its path is bound into the owner-approved plan digest and denied to model commands. This PR does not read, copy or create credentials.

## Crash, cancellation and ambiguous-outcome handling

| Situation | Outcome | Retry |
| --- | --- | --- |
| Success | `succeeded` + verified candidate | n/a |
| Timeout, output flood, nonzero exit, quota (`AGENT_USAGE_LIMIT`), auth (`AGENT_AUTH_FAILURE`) | `failed` + code | never automatic |
| Pause marker / cancel marker / abort signal | `paused` / `cancelled`, process group killed and verified gone | never automatic |
| Agent exits 0 but no/invalid change, out-of-scope, git-control path, symlink/special file, branch moved | `failed`, no commit, no ref | never automatic |
| Descendants left running (in or out of the process group), termination unverifiable, candidate fails re-verification, journal unreadable | `uncertain` | **never** |
| Worker crash (incl. `SIGKILL`) with incomplete journal | next `run` is denied `RECOVERY_REQUIRED`/`WORKER_BUSY`; `recover` kills **only** a process proven task-owned (pid + start token + cwd) and marks the task `uncertain` | **never** |
| Lost acknowledgment | terminal journal persisted before return; re-submission returns the stored result with `replayed: true` and does not re-run | n/a |

`retryAllowed` is always `false`. A new attempt needs a new, freshly signed assignment.

## Test matrix (all in `trusted-mac-worker.test.mjs`)

Valid assignment · disabled by default (incl. CLI + unsafe trust file) · forged/tampered/expired/not-yet-valid/mis-bound authorization · production-authority escalation refused · wrong project/repo/symlinked repo · wrong baseline SHA / branch · path traversal and git-control scope paths · symlink substitution and workspace-root swap · client-selected executable/model rejected · tampered/symlinked/writable/wrong-version/home-resident executable · unauthorized file & credential access (real seatbelt) · concurrent duplicate and concurrent distinct assignments · timeout/cancel/pause · lost acknowledgment · restart with incomplete journal (in-process and real `SIGKILL` via CLI) · pid reuse not killed · no valid commit · quota/auth failure · malicious repo instructions · out-of-scope change · uncertain outcome not retried · denied requests leave worker state and source repository byte-identical · redaction.

## Real-agent acceptance

**Status: REAL_AGENT_SMOKE_PENDING.** It needs, from the owner: (1) approval of the exact plan below, (2) a dedicated, logged-in `CODEX_HOME`, (3) a pinned copy of the Codex install outside the home directory. The harness will not start an agent otherwise, and it refuses anything but the pinned OpenAI-signed release (sha256 + `codesign` team `2DC432GLL2` + version), so a simulated binary cannot yield PASS.

```bash
# 1. Copy the pinned release outside $HOME (owner action; example path)
sudo mkdir -p /Users/Shared/ppo-worker && sudo cp -R ~/.codex/packages/standalone/releases/0.164.0-aarch64-apple-darwin/bin /Users/Shared/ppo-worker/codex-0.164.0

# 2. Print the exact plan and its digest (runs nothing)
node local-operator/trusted-mac-worker-smoke.mjs --print-plan \
  --codex-bin /Users/Shared/ppo-worker/codex-0.164.0/codex --codex-home <dedicated-codex-home>

# 3. Only after the owner approves that digest:
node local-operator/trusted-mac-worker-smoke.mjs \
  --codex-bin /Users/Shared/ppo-worker/codex-0.164.0/codex --codex-home <dedicated-codex-home> \
  --approved-plan-digest <digest-from-step-2>
```

Budget: one Codex invocation, ≤ 5 minutes, ≤ 256 KiB output, one task (create `src/greeting.mjs`). Verdict `PASS` requires: worker `succeeded`; exit 0 from the real pinned binary; candidate parent == base; changed paths exactly `src/greeting.mjs`; the file passes `node --check` and exports `greet`; branch unmoved; source working tree and an outside decoy-secret directory byte-identical; no production authority flags. Evidence is written to `ric-197-smoke-evidence-<requestId>.json`.

## Prerequisites before this worker could ever accept authenticated remote assignments

Nothing in this PR relaxes any of these; each needs separate owner authorization.

- **RIC-157 (In Progress) — transactional shared execution fence.** The worker must consume actions only through the real Phase 1G durable fence: pinned host/key/epoch, canonical run/version CAS, signed lease, catalog invalid count 0, WIP ≤ 2, exactly-once nonce, and resource-side commit-time fencing at each real side effect (worktree creation, commit, ref update). Today the worker uses a local journal and lock, which are not multi-host atomic. The protected-resource authorization proposal still awaits owner review.
- **RIC-158 — trusted Mac enrollment and key lifecycle.** Only a design exists (PR #152). Implementation must precede any remote path: offline challenge/response, owner-confirmed pending revision, host epoch/key versioning, rotation/suspension/revocation, outbound-only authenticated sessions, and independent measurement of the installed executable and repo/worktree mapping (this worker's self-reported hash is a necessary check, not independent proof).
- **RIC-195 — offline reservation scope across PostgreSQL canonical writers.** Reservation-bound canonical progression must be enforced for *all* supported canonical writers so an assignment cannot be satisfied or bypassed through another entrypoint.
- Also required: RIC-59 (invalid historical catalog entry) and RIC-61 (trusted two-host quiescence) holds resolved; a real network credential/transport design (none exists here by design); a decision on dedicated worker OS account and Codex login for production use; review of Codex permission-profile maturity; the real-agent smoke test passing; and a separate owner-approved maintenance window, low-risk pilot, manual kill switch and rollback.

**No Mac credentials, key material, host enrollment, service start, new network listener or production host change is authorized by this document or PR.**
