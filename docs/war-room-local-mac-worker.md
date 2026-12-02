# RIC-197 local macOS worker boundary

**Code-only, with real Codex acceptance pending.** The standalone entrypoint accepts one locally signed synthetic task. It has no connection to Phase 1F, the canonical run writer, the sealed gateway, the VPS or any service. The local signature has no interpretation as a PPO execution grant. The fixture is deliberately bounded to a single source change in its own deterministic empty Git repository. No agent account, production repository, customer data, or model endpoint participates.

## Run the fixture

Run the credential-free integration suite with `node --test local-operator/local-mac-worker.test.mjs` as a non-root user on macOS. The tests generate temporary owner keys and repositories. The ordinary entrypoint additionally requires an independently provisioned local owner public key. It never provisions trust itself.

```sh
node local-operator/local-mac-worker.mjs --fixture < owner-signed-fixture.json
```

The ordinary entrypoint reads the canonical Ed25519 SPKI PEM from `~/.ppo-local-mac-worker/owner.pub` in the OS account's home, with a `0700` directory and an owner-only regular file. The Mac rejects writable ancestors and granting ACLs on the anchor and its ancestors. A root-owned sticky temporary directory can protect isolated test fixtures. The trusted operator must independently check the key fingerprint and keep the signing key outside the worker. Each approval is a canonical UTF-8 JSON object with `signature` and `task`. Sort object keys recursively with no extra whitespace or duplicate keys. One final newline is allowed. Sign the UTF-8 bytes of `ppo-local-mac-worker-v1`, a newline, and the canonical task, and use unpadded base64url for the signature.

The fixture task binds all of the following.

| Field | Approved value |
| --- | --- |
| `runId` | Fresh 43-character PPO run ID from `makeDevelopmentRunId`. This standalone ID creates no canonical run. |
| `projectId`, `repository` | `ppo-mac-worker-fixture`, `synthetic:ppo-mac-worker-empty-v1` |
| `baseSha`, `branch` | `20a2ab8d643d61df480be2392c34d752f6c1aebb`, `ppo/local-mac-fixture/<runId>` |
| `allowedPaths`, `operations` | `["hello.mjs"]`, `["workspace.read","workspace.write","candidate.commit"]` |
| `mode`, `model`, `budget` | `fixture`, `none`, `{"maxSpendMicros":0,"providerRequests":0}` |
| `issuedAt`, `expiresAt`, `maxDurationMs` | Unix milliseconds, lifetime up to five minutes, task duration 1–30 seconds and within the signed lifetime |

The CLI returns one JSON result. Only a verified candidate exits with status 0. It retains the disposable synthetic worktree and receipt for inspection. `SIGUSR2` pauses by stopping the active process, and `SIGTERM` or `SIGINT` cancels it. A stop consumes the attempt once reserved. A new attempt needs a new signed run ID.

## What the fixture proves

The parent is trusted local Node code. It uses fixed system Git with a clean environment, initializes two disposable repositories, and keeps the source checkout, Git metadata and journal outside the child's writable path. It reserves one job with an exclusive directory, writes and syncs the intent, then records the child PID, process group, start time and worktree identity. The detached subprocess waits for the parent's token through stdin until the record is durable. The parent enforces a monotonic deadline capped by the signed expiry, 16 KiB combined output, and process-group shutdown. The fixture shell also limits CPU and file size. It emits a bounded source proposal on stdout. The supervisor stores byte counts and a probe marker, and exclusively creates the approved source file only after the subprocess has exited and the verified worktree contains no other paths. Raw stdout, stderr and prompt content are absent from the receipt.

The macOS Seatbelt profile denies by default and denies network operations. It permits a fixed set of system executables, runtime library reads and file metadata reads. The subprocess has no writable filesystem paths. The supervisor alone can create the exact `hello.mjs` path. The ordinary sandboxed identity attempts to read and write a synthetic credential, mutate a sibling Git repository, write an out-of-scope file, read and overwrite linked Git metadata, and connect to an independently verified loopback listener. The supervisor checks the canaries and source checkout, branch, worktree identity, candidate parent, exact committed tree and blob bytes. The probe establishes file-content and TCP containment for this fixed fixture on tested macOS builds. A broader executable set, a model-controlled shell, a credential broker, and all other network routes would require separately reviewed controls and proof.

An incomplete journal or uncertain termination never causes automatic retry. An unexpected child exit signal, containment breach or uncertain journal write retains the worker lock. The supervisor assumes external persistence and the logged-in account are trusted. It does not signal an old PID on restart. Reconcile a stale lock locally against the recorded process, worktree and exact job receipt before considering any manual cleanup. Success becomes terminal once candidate verification and the synced result record both complete within the task deadline and before any stop request. Lock retirement and stdout delivery follow that check. A lost stdout acknowledgment can be reconciled against a terminal durable receipt with the same still-valid signed approval. The fixture does not model power loss or independently attest to the health of the logged-in host.

## Real Codex acceptance gate

The one-command entry for a separately signed smoke request is:

```sh
node local-operator/local-mac-worker.mjs --smoke < owner-signed-smoke.json
```

The smoke approval carries `mode: "smoke"`, the proposed exact model, a positive integer request limit and a positive integer budget in micros within the same synthetic repository scope. After verifying the approval, the current command returns `REAL_AGENT_SMOKE_PENDING` before creating a worktree or launching Codex. This is a fail-closed gate and cannot demonstrate a real source change. No real execution backend is wired. A future reviewed test needs separate owner approval of the exact task, provider budget and credential custody. It must independently pin the CLI installation and model, enforce a hard usage and spend cap outside the subprocess, and prove that the actual model-command identity cannot access the provider credential, host secrets, unrelated paths, or unapproved network destinations. It must then produce its own actual source change, independently verified candidate, structured result and unchanged-source evidence.

Installed CLI interface checked with `codex-cli 0.164.0`, top-level help and `exec --help`. The candidate command shape for a future reviewed launch is shown below. The workspace-write setting applies to model commands and the clean user configuration switch leaves Codex authentication active. These flags do not supply a credential boundary or provider budget. [OpenAI CLI reference](https://developers.openai.com/codex/cli/reference)

```sh
codex exec --ephemeral --color never --sandbox workspace-write \
  -c 'approval_policy="never"' -c 'sandbox_workspace_write.network_access=false' \
  --ignore-user-config --ignore-rules --strict-config --json \
  --cd "$VERIFIED_WORKTREE" --model "$REVIEWED_MODEL" -
```

## PPO reuse and remote prerequisites

The entrypoint uses PPO's run ID format, the Phase 1B contract's canonical JSON serialization and envelope size bound, and the workspace manager's Git timeout and evidence caps. The existing Codex adapter supplies the reference invocation pattern. Its integrated leases and state transitions apply to canonical runs. The continuation orchestrator, autonomous runner, Antigravity adapter, collaboration handoff, dispatch checkpoint, D1 admission and PostgreSQL authority remain on their existing paths. The local intent and receipt only protect this process boundary.

- **RIC-157.** Complete the trusted catalog and shared canonical CAS/D1 admission, WIP and current-scope checks. Complete measured resource budgets, authenticated service transport and key custody, independent incarnation/restore quarantine, and enforcement at the actual protected mutation boundary. The host epoch, claim and nonce must fence revocation and side effects in the same ordering. Reconcile the RIC-59 and RIC-61 holds separately and secure owner approval for the controlled pilot. [Pilot review](war-room-pilot-batch1-verification.md) · [Resource fencing](war-room-resource-fencing-phase1gb2c2.md)
- **RIC-158.** Implement and review independent approval of the pending enrollment revision, device key custody, pinned outbound service authentication with fresh challenge and epoch, rotation/revocation and recovery. Independently verify deployed worker revision, role and repository/worktree mapping. A signed device assertion alone cannot satisfy that check. [Enrollment protocol](war-room-mac-enrollment-protocol.md)
- **RIC-195.** Prove that the disposable PostgreSQL assignment reservation binds exact canonical identity/version, repository/base/head/branch, capability, permitted paths and operations, owner approval and expiry through consumption and completion. Require scoped, fenced mutation and read-only reconciliation of uncertain acknowledgment before proposing any remote adapter. The required main contains RIC-194's atomic bind, with the RIC-195 reservation-scope proof still outstanding at this base. [Offline binding](../deployment/authority/postgres-offline-assignment.mjs) · [Continuation guard](../local-operator/war-room-offline-staging.mjs)

These prerequisites precede any owner-approved remote integration. Production `grant`, `canExecute` and `releaseAuthorized` stay false.
