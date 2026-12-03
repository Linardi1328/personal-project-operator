# RIC-197 — First trusted Mac worker (disabled, one-shot, synthetic-test-only)

**Status:** code-only review proposal. No Mac worker is installed or enrolled, no service is started, no VPS gateway is activated, and the sealed authority gateway is untouched. `grant = false`, `canExecute = false`, `releaseAuthorized = false` are unchanged and every worker result states them. The real Codex smoke test is **REAL_AGENT_SMOKE_PENDING** (see [Real-agent acceptance](#real-agent-acceptance)); it has not been run and needs an owner-signed approval that this PR does not and cannot supply. This PR is the intended successor of draft PR #176 (see [Comparison with PR #176](#comparison-with-pr-176)).

## What this adds

The smallest missing boundary between *one verified assignment* and *one supervised local coding-agent subprocess*. It is not a queue, an orchestrator or a second run state machine; it holds a single-task journal and a single-job lock and nothing else.

| File | Role |
| --- | --- |
| `local-operator/trusted-mac-worker.mjs` | Admission, workspace, supervised Codex process, independent verification, journal, recovery |
| `local-operator/trusted-mac-worker-cli.mjs` | One-shot entrypoint (`run <assignment.json>`, `recover`). Disabled without a private trust file |
| `local-operator/trusted-mac-worker-smoke.mjs` | One-command real-agent acceptance harness (stays PENDING without an owner-**signed** approval) |
| `local-operator/trusted-mac-worker*.test.mjs` | Deterministic tests, including real macOS seatbelt enforcement and a scripted-model containment probe of the Codex tools |
| `.github/workflows/ppo-trusted-mac-worker.yml` | Dedicated macOS job (no model, no credential); the standard validation workflow is unchanged |

### Existing PPO modules reused (not rebuilt)

- `software-factory-remote-contract.mjs` — the signed `dispatch-request` envelope (exact project, branch, base/head SHA, allowed paths, permits, expiry, `maxDurationMs`, nonce, idempotency key), `verifyRemoteEnvelope`, `remotePayloadDigest`. The worker accepts nothing outside this contract.
- **Not reused, by design:** `software-factory-collaboration-contract.mjs` (stable stringify, `verifyTaskOwnedCleanupTarget`). An existing repository guard forbids executable modules from importing the offline collaboration layer, and this change does not weaken it. The canonical-JSON helper and the task-ownership rule (pid **and** start-time token **and** the task's own workspace must match, journal record validated) are mirrored locally.
- `development-codex-execution-adapter.mjs` — `CODEX_PRODUCTION_MODEL` is the only allowed model. The constant is **mirrored**, not imported (importing the adapter drags PPO run state into this module's import graph); a test asserts equality, and another walks the transitive import graph to prove it reaches only the remote contract.

### Audit findings that shaped the design

1. The existing adapter's native-Darwin profile runs `codex exec --sandbox workspace-write …`. I verified on the installed CLI that this **legacy** mode lets model-run commands read the owner's `~/.codex/auth.json` and list `~/.ssh` (writes outside the workspace and network are denied). That arrangement cannot satisfy "model credentials must not be reachable by model-controlled commands", so the new worker does not use it and the existing adapter is untouched.
2. The adapter's `macos-sandbox-exec` backend (`(allow default) (deny network*)`) denies all network, so the Codex process itself could not reach its model API; it also reads everything.
3. Codex 0.164.0 supports **permission profiles** (`default_permissions` + `[permissions.<name>.filesystem]`). A profile cannot be combined with `--sandbox`/`sandbox_mode`. Profiles are marked beta by OpenAI; this is a residual risk (see below).
4. Several stable-by-default Codex features run **inside** the Codex process, outside the per-command seatbelt (browser/computer use, plugins, hooks, multi-agent, image tools). The reviewed argv disables them explicitly. The one exception is `code_mode_host`: a scripted-model probe of the installed CLI showed that with it disabled the model's only tool (`exec`) fails closed and no task can run, so it stays enabled and is covered by the install manifest, the signature check and the containment probe below.

## Comparison with PR #176

Draft [PR #176](https://github.com/Linardi1328/personal-project-operator/pull/176) (head `09fc4abcae7fa7684f1bcddd88faee7b34716133`, left untouched) proves a fixed, credential-free fixture: a hand-written Seatbelt profile wraps a shell that is not an agent, and one signed task may create one file. This change keeps that goal's guarantees and replaces the fixture with the reviewed Codex invocation. It does not contain a second worker implementation.

| Guarantee in #176 | Here |
| --- | --- |
| Dedicated macOS CI job beside the standard gates | `.github/workflows/ppo-trusted-mac-worker.yml` (`macos-15`), standard `PPO PR validation` unchanged; it additionally installs the hash-checked pinned Codex release so the real-seatbelt and scripted-model tests run in hosted CI |
| Owner-signed task, canonical bytes, bounded lifetime | Existing signed `dispatch-request` envelope plus a domain-separated synthetic authorization; non-canonical (BOM) files refused |
| Seatbelt profile denies credential read/write, sibling repo, Git metadata, out-of-scope writes | The Codex permission profile applies the same denials to model commands and to `apply_patch`; credential, source, state key, `~/.ssh` and home are probed for content, not only existence |
| Loopback listener proves the network is blocked, with an unconfined control | Reproduced, plus a control with the same profile and network enabled so the probe binary is known to run |
| Process group kill, output cap, deadline, single job, reservation before launch | Same limits; the task is additionally withheld until the process record is durable |
| Never retry after uncertain termination; stale lock retained | Journalled, authenticated, never retried; retained lock cleared only by evidence |
| Candidate verified from the object database; source checkout unchanged | Same, plus file-identity pinning, scope and mode checks and a no-`.git` agent workspace |
| `REAL_AGENT_SMOKE_PENDING` instead of simulating | Same verdict, now gated on an owner-signed approval |

What #176 had that this lacked is the macOS CI job, the controlled-listener network proof and the reservation-before-launch ordering; all three are now present. What this adds: the real invocation with credential separation (the legacy `--sandbox workspace-write` mode that #176 documents as its candidate shape lets model commands read the owner's `auth.json`, and is not used), install integrity, authenticated journals and evidence-based recovery.

CodeRabbit's five open threads on #176 are about its own code, and each describes a defect class that could exist here, so each was re-derived and tested:

1. **A stop hides a reported isolation violation** — it could: a cancel, timeout or non-zero exit returned the stop code while the isolation fields said the repository or a canary changed. Fixed (violation outranks, lock retained) and tested for cancel, timeout and non-zero exit.
2. **Launch the sandbox child after a stop** — it could: a cancel arriving during preparation still spawned the agent. Fixed by re-checking cancel, pause, abort and the deadline immediately before spawn; tested.
3. **BOM in the approval envelope** — the assignment and trust files are parsed from text with the BOM intact, so JSON parsing already rejected them; now asserted by tests, as is the smoke approval file.
4. **One-second delay as a test barrier** — the timing-based `slow-edit` scenario existed here too. Replaced by a barrier file the test controls and always releases in `finally`.
5. **Lock released before the process record settles** — here the prompt is withheld until the record is durable, and a failed record write terminates the group and keeps the lock; tested.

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
  --skip-git-repo-check --disable <17 features> -C <workspace> -m gpt-5.6-sol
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

- Unreadable (content): decoy model credential dir, protected source repo, worker state, unrelated repo, production-secret decoy, a decoy in literal `/tmp`, and a fresh decoy tree (with a decoy `.ssh` and secret file) created under the real home directory. The tests never point a probe at the operator's actual `auth.json`, `.ssh` or files, so the home boundary is shown with decoys, not with the real secrets.
- Writable only: workspace, task home, task tmp. Eight escape writes (source repo, other repo, secrets dir, credential dir, state, sibling run dir, home) all blocked; a symlink from the workspace into the source repo cannot be read through.
- Network blocked for model-run commands.

Experiment notes worth knowing: literal `/tmp` is **readable under `:minimal`** unless `:slash_tmp` is denied (now denied); `:tmpdir` must *not* be denied because `TMPDIR` is the task tmp; denied paths remain visible to `stat`/`ls <file>` (existence and size), not readable.

### Residual isolation limits (not hidden)

- The **Codex process itself** is not inside the seatbelt (nesting `sandbox-exec` is not possible, and the process needs the credential and the model endpoint), and OS confinement of `codex-code-mode-host` (the V8 host for the model's code-mode scripts) was **not established**; only its documented no-filesystem, no-network isolate surface was probed. Their tools are confined as shown in [In-process tool containment](#in-process-tool-containment), which is evidence about the pinned 0.164.0 behaviour, not an OS guarantee about the Codex process. A compromised Codex binary or host would be inside the trust boundary. Mitigations: pinned, signed, manifest-verified install; dangerous in-process features disabled; `--ignore-user-config/--ignore-rules`; all agent output re-verified; canary and source hashes compared before and after; a detected change outranks every other outcome and retains the lock.
- The credential file is read by the Codex process under the owner's uid; separation is *from model-controlled commands and the tools that run on their behalf*, not from the Codex binary. A dedicated per-task OS account would also remove the same-user caveats below, and is not part of this slice.
- Profile enforcement for `codex exec` is proven for the command and patch tools by the scripted-model probe (the same argv) and for `codex sandbox -P` by the seatbelt tests; end-to-end enforcement with a real model is what the pending smoke would add.
- Descendants that call `setsid` leave the task process group, so group state alone proves nothing. After the group is gone the worker scans for any other process holding the task's private run directory (`lsof +D`, cwd or open file), kills it (task-owned by evidence), and reports `uncertain` (`PROCESSES_REMAIN_IN_WORKSPACE`). A process that keeps no cwd/fd in the run directory, or a missing `lsof` (fails closed on macOS), is a residual gap; the strongest fix is a dedicated per-task OS user, which this first slice does not have. Changed files are captured once through `O_NOFOLLOW` handles (parent directory re-resolved, regular file, link count 1, size capped, and device/inode pinned to the tree walk so a swapped parent can only expose a different file, which is refused) and hashed/copied/blob-verified from the same bytes, so a post-walk symlink swap by a surviving process cannot redirect the copy.
- Permission profiles are a beta Codex feature; re-verify on every Codex upgrade (the version is pinned and a new release requires a new review).

### Hardening after the independent reviews

- **Smoke approval is a signature, not a terminal.** A real run requires an Ed25519 approval record signed by the *owner's* key over this exact plan digest (task, model, binary and whole install directory, credential directory, budget), valid for at most 30 minutes, single-use (an exclusive ledger entry is created just before launch). The matching public key must be installed **root-owned** (default `/Library/PPO/smoke-owner.pub`) so nothing running as the worker's user can swap it; the tool refuses a key that is user-owned, group/world-writable, symlinked, in a writable directory, or not Ed25519. The private key is used only by the separate `sign-approval` command on the owner's own machine and never by the worker host. There is no TTY prompt, no typed phrase and no digest flag any more, and tests assert they are gone. Residual: whoever controls the owner private key, or root on the worker host, can approve; the single-use ledger is user-writable, so an unexpired approval could be replayed by an actor who can delete it (bounded by the 30-minute lifetime).
- **No orphaned agent on internal failure.** Any exception after the process is spawned terminates the task process group; if termination cannot be verified the lock is **retained** instead of released.
- **Recovery fails closed and takes no assertion.** `recover` has no flags (the former `--confirm-no-survivors` override is removed). It clears the lock only when it can *prove* from evidence that no task process survives: the journalled leader is the same process (pid + start token + the task's own workspace) and its group is verifiably gone, no other process holds the task's run directory, and that `lsof` scan itself succeeded. A launch window with no durable process record, a live group that is not provably the task's, a failed scan, a retained lock without its journal, and any journal or lock that fails authentication all keep the lock. A recorded `ISOLATION_VIOLATION` is never cleared by the tool; the owner inspects the host and removes the lock file by hand.
- **A detected violation outranks any stop.** If the source repository, a protected ref or a canary changed while the agent ran, the result is `uncertain / ISOLATION_VIOLATION` (the ordinary code is kept as `underlyingCode`) and the lock is retained, whatever else happened (cancel, timeout, output limit, non-zero exit or success).
- **Stops are honoured before launch.** A cancel or pause marker, an abort signal or an expired deadline that appears during preparation is checked immediately before the process is spawned; no credentialed agent is started just to be killed.
- **The task is withheld until the process record is durable.** The prompt is written only after the journal records the agent's pid and start token. If that write fails the group is terminated before the agent ever sees the task, and the lock is kept unless the group is verifiably gone.
- **Journal ownership and integrity.** Worker state must be private (0700/0600), regular, owned by the worker user, not a symlink and not hard-linked. Every journal and lock record carries an HMAC (a 256-bit key in the state directory, created once with `O_EXCL`, bound to the state path and record name). An unauthenticated record is never believed: a forged journal cannot make recovery signal a process, replay a result or release a lock. Model-run commands cannot read or write the state directory (seatbelt-tested, including the key). **Limit:** another process running as the same OS user can read the key and forge records; defending against that needs a separate OS account. Rollback of a whole journal to an older authentic copy is not detected.
- **Executable and runtime dependency integrity.** The trust record pins the binary hash and a **manifest of the whole install directory** (every entry's path, mode and content hash; symlinks, special files and group/world-writable entries refused; no extra helper can appear). For the real release it also requires every executable to pass `codesign --verify --strict` with the pinned team id, to link only `/usr/lib` and `/System/Library` libraries, and to set no rpath. This is re-checked immediately before launch. Residual: the operating system's own libraries and `git` are trusted as installed; `TOCTOU` between the last check and `exec` is narrowed, not eliminated.
- **`codexHome` and canary paths** must be real paths (a symlink alias could fail to match the seatbelt deny rule) and `codexHome` must be disjoint from the state dir, repositories and home.
- The trust object is branded: only objects produced by `normalizeWorkerTrust` skip normalization. Assignment and trust files with a UTF-8 byte-order mark are refused.
- Smoke fixture plants a repo-local `.codex/config.toml` `notify` hook and requires that it never ran.
- Known and unchanged: lost-ack replay requires a still-valid envelope (the result stays in the journal); `git worktree add` metadata is not pruned from the source repository; redaction patterns are best-effort (credentials are unreadable to model commands anyway).

### Findings from CodeRabbit on this PR (all addressed, each with a test)

- A **duplicate request id** that lost a race could overwrite the first request's terminal journal; the locked duplicate check now refuses before anything is written.
- The **synthetic authorization's expiry** now bounds the task deadline, so it is rechecked before launch and while running.
- **Isolation is judged before publication**; the candidate ref is created in one atomic `update-ref` transaction that also verifies the branch is still at the authorized head, and a post-publication breach removes only the ref this run installed.
- **Protected-source evidence includes the executable bit**; evidence that cannot be collected reports the boundary as unverified (fail closed) instead of discarding the termination verdict.
- A descendant that keeps the **stdio pipes** open can no longer stall supervision: the leader's exit is observed separately and the drain is bounded, so the survivor scan always runs.
- **Journal key** publication is atomic and exclusive (complete temp file, then hard link), and no new key is ever minted beneath existing authenticated records.
- **Recovery** retains the lock marker before writing a terminal record, takes a recovery-wide exclusive lock, removes only the lock instance it proved stale, and reports persistence failures as a structured result.
- Parent-path predicate: a child named `..pin` is no longer mistaken for a parent segment (worker and smoke harness). The smoke harness no longer deletes recovery state after an uncertain result.
- Tests: rejected side of the path cap, strict real-`SIGKILL` assertion gated on the agent actually reaching `hang`, decoys instead of the operator's real home, a scan-failure case with a matching journal, and a BOM-trust test with a valid assignment.

### Second round of CodeRabbit findings (addressed, each with a test)

- The task is **not delivered after expiry**: cancel, pause and the (authorization-bounded) deadline are rechecked immediately before the prompt is written, and child-exit observation now starts at spawn so an early exit cannot leave supervision waiting.
- **Candidate publication** reports an established cause (`CANDIDATE_PUBLICATION_FAILED` unless the branch is shown to have moved), reports a withdrawal that Git could not complete (`underlyingCode: CANDIDATE_WITHDRAWAL_FAILED`), and **recovery withdraws** the candidate ref of an interrupted task (or keeps the lock if it cannot).
- **Protected evidence** measures source files above the per-file cap by streaming (or fails closed above 256 MiB), and a holder scan that wrote anything to stderr is treated as incomplete.
- **Journal key**: a second link left by a publication that died after `link()` is retired when, and only when, it is one of the worker's own `journal.key.*.tmp` names.
- **Recovery** authenticates and compares the same bytes of the lock, takes over a torn `recovery.lock` only once it is old, and removes a stale recovery lock only if it is still the file judged stale. Residual: that last step narrows, but does not eliminate, a race between two operator-launched recoveries; run one at a time.
- Tests: the duplicate-id race waits for the second caller to reach the gate, the running-expiry test asserts the agent was launched, and a stall timer is cleared.

### Third round of CodeRabbit findings

Addressed, each with a test: a process record without an identity token (the agent exited before the start-time lookup) stays valid and never matches a live process; the task is not delivered if an output-limit stop or an abort arrived while the stop markers were being read; candidate ownership comes from a journal record written **before** publishing (`publishing` phase), so recovery withdraws only a ref this task recorded, never an unrelated or symbolic ref, treats a failed lookup as inconclusive, and persists a failed withdrawal (`withdrawalPending`) so it is retried before any lock is released; recovery reads the lock before the journals and fails closed on a read error of `recovery.lock`; a concurrent retirement of an orphaned key link is tolerated; protected-file measurement enforces its limits on the bytes actually read; a failure after spawn now also scans the run directory before the lock can be released.

Deliberately not done, and why: (1) a test seam between the `lstat` and `open` of an oversized protected file, to prove the `O_NOFOLLOW`/`O_NONBLOCK` flags with a FIFO. The flags and the handle-identity check are in the code and the swap-to-symlink case is covered through the tree walk; a seam would put test-only branches inside the evidence path. (2) A post-spawn **isolation snapshot** on the exceptional path: the survivor scan is now applied there, but the snapshot is not; an inconclusive survivor check keeps the lock, and a changed boundary is still caught on every normal path.

### In-process tool containment

Driven by the real pinned `codex` binary, the exact reviewed argv and **a scripted loopback endpoint** (no provider, no model, no credential, no usage; a decoy `auth.json` and a placeholder API key). The script asks the agent's own tools to attack. This is credential-free containment evidence and **not** the real-agent acceptance smoke: it says nothing about how a real model behaves.

- `exec_command` (via the code-mode `exec` tool): reading the decoy credential, the source repository, the state key and the home directory all fail with `Operation not permitted`; writes to the source repository, a secrets directory, the credential file and the state directory fail; a write inside the workspace works.
- `apply_patch`: an absolute path outside the workspace, `../` traversal and a state path are refused by Codex's own check; updating the protected source file and deleting the credential fail with `Operation not permitted` (the patch machinery runs under the seatbelt); a patch through a workspace symlink to a secrets directory fails to write. An in-workspace patch succeeds. On disk, every protected file is unchanged and no escape file exists.
- The code-mode isolate exposes no `fetch`, `require`, `process`, `Deno`, `WebSocket` or `XMLHttpRequest`.
- Loopback network control: an unconfined client and the same profile with network enabled both reach a local listener, while the worker profile never does (judged by the listener's own connection count, not the exit status).

Run with `PPO_REAL_CODEX_SCRIPTED_MODEL_PROBE=1 PPO_REAL_CODEX_PINNED_PATH=<pinned codex outside $HOME>`; the dedicated macOS workflow installs the hash-checked release outside the home directory and runs it on every change.

## Credential arrangement (owner-provisioned, not done by this PR)

Use a **dedicated** `CODEX_HOME` outside the repository and worker state, created by the owner: `CODEX_HOME=<dir> codex login`. Its path is bound into the owner-approved plan digest and denied to model commands. This PR does not read, copy or create credentials.

## Crash, cancellation and ambiguous-outcome handling

| Situation | Outcome | Retry |
| --- | --- | --- |
| Success | `succeeded` + verified candidate | n/a |
| Timeout, output flood, nonzero exit, quota (`AGENT_USAGE_LIMIT`), auth (`AGENT_AUTH_FAILURE`) | `failed` + code | never automatic |
| Pause marker / cancel marker / abort signal | `paused` / `cancelled`, process group killed and verified gone | never automatic |
| Agent exits 0 but no/invalid change, out-of-scope, git-control path, symlink/special file, branch moved | `failed`, no commit, no ref | never automatic |
| Descendants left running (in or out of the process group), termination unverifiable, candidate fails re-verification, journal unreadable or unauthenticated | `uncertain` | **never** |
| Source repository, protected ref or canary changed during the run (whatever else happened) | `uncertain / ISOLATION_VIOLATION`, lock **retained**, not clearable by the tool | **never** |
| Termination cannot be verified, or a process may exist without a journalled record | lock **retained** (`RECOVERY_REQUIRED`); `recover` clears it only on positive evidence | **never** |
| Worker crash (incl. `SIGKILL`) with incomplete journal | next `run` is denied `RECOVERY_REQUIRED`/`WORKER_BUSY`; `recover` kills **only** a process proven task-owned (pid + start token + cwd), marks the task `uncertain` and releases the lock only if survivors are ruled out | **never** |
| Lost acknowledgment | terminal journal persisted before return; re-submission returns the stored result with `replayed: true` and does not re-run | n/a |

`retryAllowed` is always `false`. A new attempt needs a new, freshly signed assignment.

## Test matrix (`trusted-mac-worker.test.mjs`, `trusted-mac-worker-smoke.test.mjs`)

Valid assignment · disabled by default (incl. CLI, unsafe trust file, BOM-prefixed files) · forged/tampered/expired/not-yet-valid/mis-bound authorization · production-authority escalation refused · wrong project/repo/symlinked repo · wrong baseline SHA / branch · path traversal and git-control scope paths · symlink substitution and workspace-root swap · client-selected executable/model rejected · tampered/symlinked/writable/wrong-version/home-resident executable · extra, retargeted or group-writable install-directory entries · wrong signing team · non-system dependency or rpath · real signed Codex install verifies end to end · unauthorized file, credential and state-key access (real seatbelt) · loopback network with unconfined and network-enabled controls · scripted-model attack on `exec_command` and `apply_patch` (credential-free) · concurrent duplicate, distinct and first-use assignments (barrier-controlled, no clocks) · timeout/cancel/pause · stop before launch · failed process-record write withholds the task · a violation outranks cancel, timeout and non-zero exit · lost acknowledgment · restart with incomplete journal (in-process and real `SIGKILL` via CLI) · pid reuse not killed · unrecoverable launch window keeps the lock · forged, edited, truncated, key-less, foreign-mode, hard-linked and symlinked journal and lock records · removed recovery override · no valid commit · quota/auth failure · malicious repo instructions · out-of-scope change · uncertain outcome not retried · denied requests leave worker state and source repository byte-identical · redaction · smoke: owner-signed approval (wrong plan, wrong key, tampered, expired, future, replayed, over-long, BOM), root-owned owner-key anchor, no TTY path, single-use ledger, counterfeit binary refused without burning the approval.

## Real-agent acceptance

**Status: REAL_AGENT_SMOKE_PENDING.** It has not been run. It needs, from the owner: (1) an Ed25519 approval, signed with the owner's own key, of the exact plan digest below; (2) the matching public key installed root-owned; (3) a dedicated, logged-in `CODEX_HOME` (the owner runs `codex login` themselves); (4) a pinned copy of the Codex install, containing only the reviewed release files, outside the home directory. The harness will not start an agent otherwise, and it refuses anything but the pinned OpenAI-signed release (sha256 + manifest + `codesign` team `2DC432GLL2` + version), so a simulated binary cannot yield PASS.

**Containment status for that run.** The scripted-model probe above supports running it: the command and patch tools cannot reach credentials, source, state or the outside, and the network is off for them. It does not remove two trust assumptions the owner must accept explicitly: the Codex process runs outside the seatbelt as the worker's user and the OS confinement of `codex-code-mode-host` is unproven, and same-user processes can forge the worker's journal. If the owner does not accept them, the smoke should be treated as **BLOCKED** until a dedicated OS account for the worker exists.

```bash
# 1. Copy the pinned release (codex + codex-code-mode-host only) outside $HOME. Owner action.
sudo install -d -m 755 /opt/ppo-codex-pin && sudo install -m 755 <codex> <codex-code-mode-host> /opt/ppo-codex-pin/

# 2. Print the exact plan and digest (runs nothing, reads no credential)
node local-operator/trusted-mac-worker-smoke.mjs --print-plan \
  --codex-bin /opt/ppo-codex-pin/codex --codex-home <dedicated-codex-home>

# 3. On the OWNER's machine, with the owner private key (never copy it to the worker host):
node local-operator/trusted-mac-worker-smoke.mjs sign-approval \
  --plan-digest <digest-from-step-2> --private-key <owner.key> --out <approval.json> --ttl-minutes 30
#    Install the public key root-owned on the worker host, once:
#    sudo install -d -m 755 /Library/PPO && sudo install -m 644 owner.pub /Library/PPO/smoke-owner.pub

# 4. Run (single use; the approval is consumed just before launch)
node local-operator/trusted-mac-worker-smoke.mjs \
  --codex-bin /opt/ppo-codex-pin/codex --codex-home <dedicated-codex-home> \
  --approval <approval.json> --ledger <private-ledger-dir>
```

Budget: one Codex invocation, ≤ 5 minutes, ≤ 256 KiB output, one task (create `src/greeting.mjs`). Verdict `PASS` requires: worker `succeeded`; exit 0 from the real pinned binary; candidate parent == base; changed paths exactly `src/greeting.mjs`; the file passes `node --check` and exports `greet`; branch unmoved; source working tree and an outside decoy-secret directory byte-identical; no production authority flags. Evidence is written to `ric-197-smoke-evidence-<requestId>.json`. Nothing here may be presented as real-agent acceptance until that run has happened.

## Prerequisites before this worker could ever accept authenticated remote assignments

Nothing in this PR relaxes any of these; each needs separate owner authorization.

- **RIC-157 (In Progress) — transactional shared execution fence.** The worker must consume actions only through the real Phase 1G durable fence: pinned host/key/epoch, canonical run/version CAS, signed lease, catalog invalid count 0, WIP ≤ 2, exactly-once nonce, and resource-side commit-time fencing at each real side effect (worktree creation, commit, ref update). Today the worker uses a local journal and lock, which are not multi-host atomic. The protected-resource authorization proposal still awaits owner review.
- **RIC-158 — trusted Mac enrollment and key lifecycle.** Only a design exists (PR #152). Implementation must precede any remote path: offline challenge/response, owner-confirmed pending revision, host epoch/key versioning, rotation/suspension/revocation, outbound-only authenticated sessions, and independent measurement of the installed executable and repo/worktree mapping (this worker's self-reported hash is a necessary check, not independent proof).
- **RIC-195 — offline reservation scope across PostgreSQL canonical writers.** Reservation-bound canonical progression must be enforced for *all* supported canonical writers so an assignment cannot be satisfied or bypassed through another entrypoint.
- Also required: RIC-59 (invalid historical catalog entry) and RIC-61 (trusted two-host quiescence) holds resolved; a real network credential/transport design (none exists here by design); a decision on dedicated worker OS account and Codex login for production use; review of Codex permission-profile maturity; the real-agent smoke test passing; and a separate owner-approved maintenance window, low-risk pilot, manual kill switch and rollback.

**No Mac credentials, key material, host enrollment, service start, new network listener or production host change is authorized by this document or PR.**
