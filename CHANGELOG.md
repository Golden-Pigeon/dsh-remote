# Changelog

## 0.8.24

- Support DSH `0.3.0-rc.1` alongside the `0.2.2` line. On Desktop, use
  **Install → Enable now** to load the plugin without restarting DSH.
  Main sessions and subagents are mirrored. DSH 0.3 side conversations
  remain on the remote host ([#43](https://github.com/Golden-Pigeon/dsh-remote/pull/43)).
- Reopen mirrored histories after a plugin reload or interrupted turn.
  Preserve valid message references when a remote log is truncated, and
  resume syncing subagents that temporarily disappear from the remote list.
- Keep queued prompts in order during session creation and avoid reporting
  a successful send as cancelled when the stream beats the HTTP response.
- Use DSH's native terminal controller and handle PTY stream resets during
  teardown ([733efea](https://github.com/Golden-Pigeon/dsh-remote/commit/733efeaac09eba398c9772bfd510c4d8ee2873e7)).
- Bundle remote agent `0.2.15`. The installer checks Node.js compatibility
  with the DSH runtime it will launch. DSH 0.3 requires Node.js
  `^24.22.3 || >=26.13.1`.

## 0.8.23

- Give mirrored Sessions a remote-only model catalog: the composer lists only
  the providers and models the remote Host advertises, routes remote picks
  through the mirror bridge, and reports an explicit
  `session/model-unavailable` error instead of replacing the model silently.
  The remote agent serves `llm.catalog` and ships as `0.2.14`
  ([#32](https://github.com/Golden-Pigeon/dsh-remote/issues/32),
  [#42](https://github.com/Golden-Pigeon/dsh-remote/pull/42)).
- Discover concrete hosts from `~/.ssh/config`, including nested `Include`
  files, wildcard directories and bracket classes. Keep wildcard patterns out
  of the selector and keep distinct aliases distinct. Accept full `ssh ...`
  commands while preserving extra SSH options and translating ssh-only options
  for scp
  ([#33](https://github.com/Golden-Pigeon/dsh-remote/issues/33),
  [#42](https://github.com/Golden-Pigeon/dsh-remote/pull/42)).
- Keep Settings host cards compact by default, with a content-width divider,
  collapsible model settings, and the existing status, update, and action
  controls visible.
- Add unit and Playwright coverage for the remote model menu, SSH discovery,
  Escape handling, and compact host cards.

## 0.8.22

- Show only Agent presets the remote host declares when starting a new remote
  Session. The remote agent serves a new `GET /presets` route; a mirrored
  blank starts on a preset the host declares, an unknown preset is dropped
  before the remote Session is created, and the new-session menu lists the
  presets both deployments declare. Hosts without the route keep the previous
  behavior
  ([#38](https://github.com/Golden-Pigeon/dsh-remote/pull/38)).
- Ship remote agent `0.2.13`.

## 0.8.21

- Provision new remote hosts with the local DSH runtime version by default.
  `remoteDshVersion` still supports pinning a specific remote version, and the
  Settings "Update remote DSH" action still upgrades existing hosts; no remote
  is upgraded automatically
  ([#29](https://github.com/Golden-Pigeon/dsh-remote/pull/29)).
- Test and document DSH 0.2.2-rc.3 for the desktop client and remote runtime,
  including the Playwright suite.

## 0.8.20

- Support DSH 0.2.2-rc.2 only: require `>=0.2.2-rc.2 <0.3.0-0` through
  `engines.dsh`, align peer ranges, runtime defaults, CI, and docs, and drop
  older DSH support.
- Rebuild the terminal-controller fork client from the rc.2 artifact, route the
  rc.2 `watch`/roster face for mirrored Sessions, and keep mirror retain streams
  open so rc.2 no longer reports "This terminal no longer exists".
- Use the remote account's login shell for mirrored terminals (passwd shell,
  fallback `$SHELL`, then `/bin/bash`); the bundled remote agent is `0.2.12`.
- Add mirrored-terminal and install/upgrade Playwright coverage plus
  login-shell and client-bundle unit tests
  ([#28](https://github.com/Golden-Pigeon/dsh-remote/pull/28)).

## 0.8.19

- Keep first-time remote provisioning running on hosts without Node or nvm.
  The nvm probe no longer aborts the bootstrap before the configured Node
  auto-install step; verified on an isolated host with no Node
  ([#20](https://github.com/Golden-Pigeon/dsh-remote/issues/20),
  [#24](https://github.com/Golden-Pigeon/dsh-remote/pull/24)).
  Thanks [@Solaris136](https://github.com/Solaris136)!
- Browse mirrored workspaces from Windows clients. Remote POSIX roots stay
  POSIX while the local anchor keeps Windows paths, so `/home/ubuntu` is no
  longer sent to the remote agent as `C:\home\ubuntu`
  ([#21](https://github.com/Golden-Pigeon/dsh-remote/issues/21),
  [#25](https://github.com/Golden-Pigeon/dsh-remote/pull/25)).
  Thanks [@Solaris136](https://github.com/Solaris136)!
- Show mirrored approvals instead of answering them unavailable before the user
  can see them. Approval requests wait until the mirror runtime exists and a
  client is showing the Session, then use the native approval UI. Replayed
  requests are deduplicated, and a two-client E2E test covers one client
  answering while the other dismisses
  ([#22](https://github.com/Golden-Pigeon/dsh-remote/issues/22),
  [#27](https://github.com/Golden-Pigeon/dsh-remote/pull/27)).
  Thanks [@Solaris136](https://github.com/Solaris136)!
- Restore gateway terminal endpoints for third-party clients when the
  terminal-controller fork replaces the stock row. The fork now exports its own
  Typert host face and routes gateway terminals for mirrored Sessions through
  the remote PTY; the bundled terminal-controller is `0.1.3`
  ([#23](https://github.com/Golden-Pigeon/dsh-remote/issues/23),
  [#26](https://github.com/Golden-Pigeon/dsh-remote/pull/26)).
  Thanks [@simonsysun](https://github.com/simonsysun)!

## 0.8.18

- Replace the private DSH current-session field with the public
  `uiSession` current binding, so the claim focus guard does not depend on
  private workspace UI state
  ([#19](https://github.com/Golden-Pigeon/dsh-remote/pull/19)).
- Archive remote Sessions left behind when a native draft promotion or blank
  materialization fails before its local mirror exists. The remote agent now
  exposes an archive route, filters archived Sessions from workspace/session
  lists, and ships as `0.2.11`
  ([#19](https://github.com/Golden-Pigeon/dsh-remote/pull/19)).
- Add protocol, agent HTTP, mirror lifecycle, and client bundle coverage for the
  archive and focus-guard paths
  ([#19](https://github.com/Golden-Pigeon/dsh-remote/pull/19)).

## 0.8.17

- Support DSH 0.2.2-rc.1: align the Cordis dependency line, adapt the branded
  reasoning-effort type, and test both DSH 0.2.1-rc.5 and 0.2.2-rc.1 in CI
  ([#18](https://github.com/Golden-Pigeon/dsh-remote/pull/18)).
- Provision remote DSH 0.2.2-rc.1 by default. The updated agent was verified on
  two real remote hosts, including workspace discovery, session creation, and a
  first prompt through an isolated local profile
  ([#18](https://github.com/Golden-Pigeon/dsh-remote/pull/18)).
- Update the Playwright harness and testkit fixtures for the current DSH package
  line ([#18](https://github.com/Golden-Pigeon/dsh-remote/pull/18)).

## 0.8.16

- Restore native mode and model selection for new remote sessions. Mirrored
  workspaces now open a process-local Lazy draft in DSH's native blank surface;
  the first prompt creates the remote Session and forwards the selected preset,
  model, and prompt content. Failed promotion retries reuse the same remote
  Session and never silently fall back to local execution
  ([#17](https://github.com/Golden-Pigeon/dsh-remote/pull/17)).
- Keep workspace `+`, global New Session, local-workspace fallback, workspace
  add/delete, host-disconnected failure, and two-window claim behavior covered by
  Playwright E2E tests. Add testkit failure controls and fake directory listings
  ([#17](https://github.com/Golden-Pigeon/dsh-remote/pull/17)).

## 0.8.15

- Route remote files, directories, and terminals through the remote agent's authenticated APIs
  over the existing single SSH tunnel. Remove per-operation SSH file/terminal/directory fallbacks
  and ControlMaster plumbing; older agents must be reinstalled to expose the new capabilities
  ([#15](https://github.com/Golden-Pigeon/dsh-remote/pull/15)).
- Localize host detail/status and error messages with stable codes and parameters, and avoid
  reporting a remote workspace creation as failed while its local mirror is still settling
  ([#15](https://github.com/Golden-Pigeon/dsh-remote/pull/15)).
- Verify the installed remote agent version during provisioning, avoid false version-mismatch
  failures while the agent process is restarting, and validate deterministic prerelease
  packaging before release ([#15](https://github.com/Golden-Pigeon/dsh-remote/pull/15)).

## 0.8.14

- Restore native model selection and remote-mirror lifecycle ownership for persisted mirrors:
  implement the façade model operations, assign Agent scopes, await teardown, and block native
  resume until persisted mirror mappings load. CI now verifies both DSH rc.2 and rc.3
  ([#13](https://github.com/Golden-Pigeon/dsh-remote/pull/13)).
- Keep locally removed mirrored remote workspaces removed across discovery, restart, and reconnect.
  Local Sessions are archived instead of appearing under Ungrouped, remote execution and approvals
  continue, and an explicit re-add restores local history, including when the remote workspace id
  changes ([#14](https://github.com/Golden-Pigeon/dsh-remote/pull/14)).
- Correct the native workspace-delete description for mirrored workspaces so it says Sessions are
  archived locally rather than moved to Ungrouped
  ([#14](https://github.com/Golden-Pigeon/dsh-remote/pull/14)).
  Thanks [@samwei12](https://github.com/samwei12)!

## 0.8.13

- Detect an outdated remote DSH runtime and offer a manual, non-blocking update from Settings.
  The installer replaces the remote runtime, restarts the service, and reconnects
  ([#12](https://github.com/Golden-Pigeon/dsh-remote/pull/12)).
- Show the retry attempt, countdown, and failing stage during reconnects, and keep transient host
  API failures from overwriting the install/connect status
  ([#12](https://github.com/Golden-Pigeon/dsh-remote/pull/12)).

## 0.8.12

- Tolerate approval-stream heartbeat events and recover a mirrored turn abandoned by a remote host
  restart, so approvals keep reaching the local UI after reconnects
  ([#1](https://github.com/Golden-Pigeon/dsh-remote/issues/1),
  [#2](https://github.com/Golden-Pigeon/dsh-remote/issues/2),
  [#3](https://github.com/Golden-Pigeon/dsh-remote/pull/3)).
  Thanks [@XuHuaiyu](https://github.com/XuHuaiyu)!
- Coalesce concurrent mirror creation per remote Session, preventing duplicate local rows for one
  remote Session
  ([#4](https://github.com/Golden-Pigeon/dsh-remote/issues/4),
  [#5](https://github.com/Golden-Pigeon/dsh-remote/pull/5)).
  Thanks [@XuHuaiyu](https://github.com/XuHuaiyu)!
- Mirror remote subagent Sessions as local subagent children of their mirrored parent instead of
  hiding them. A mirrored parent transcript carries the remote `subagent/catalog`, so opening one of
  its subagent conversations previously failed with `subagent/not-found`. Children keep the remote
  Session id, never attach to a Workspaces row, and are pruned only when the remote stops reporting
  them. A child whose mirror window lost its `subagent/descriptor` is skipped with a warning
  ([#8](https://github.com/Golden-Pigeon/dsh-remote/issues/8),
  [#9](https://github.com/Golden-Pigeon/dsh-remote/pull/9)).
  Thanks [@NoidLiu](https://github.com/NoidLiu)!

## 0.8.11

- Stop mirroring internal remote context messages (`compact-checkpoint`, `agent-instructions`,
  `runtime-context`, `skill-catalog`) as if they were user prompts. A large checkpoint previously
  stalled the local mirror and left the live transcript behind.
- Drop late Assistant stream chunks once the matching durable `assistant/message` has been appended.
  The poll and stream channels can arrive out of order; injecting a late transient chunk after the
  durable message made the client conversation assembler fail with `non-appended Match` and stop its
  live event feed until the user switched Sessions.
- Renumber forwarded Assistant chunks and their terminal index so the client's `nextIndex` matches
  the end frame after transient `tool-call-delta` chunks are omitted.
- Remove the turn-end synthetic Assistant settlement; durable step/turn boundaries are authoritative.

## 0.8.10

- Support mirroring remote Sessions longer than the remote snapshot window by seeding from the first
  complete turn in the available tail. Local history starts from that turn; older remote history stays
  in the remote Session.
- Treat remote surface replacement events as local appends, both during seed and live mirroring. A
  replacement range refers to the remote log and can target a node omitted from the local mirror,
  which previously poisoned the local surface projection and made history fail to load.
- When a poll finds the remote log has advanced past the mirror window, skip to the available tail and
  continue mirroring instead of stopping the mirror.

## 0.8.9

- Forward image attachments from a mirrored prompt to the remote Session, including ordered text
  and image content. The remote agent admits the images through the remote DSH attachment store.
- Allow the remote file adapter to open any absolute remote path, not only paths under the mirrored
  workspace; remote transcript links and editor paths can now read arbitrary host files.
- Increase the remote prompt request body bound for normalized image payloads.
- Publish the mirror Agent as running as soon as a remote `turn/start` arrives, so a session opened
  while its remote turn is active exposes steering instead of a disabled submit control.
- Start the remote workspace folder picker at the account's home directory (`~`) instead of the
  remote DSH home (`.dsh`).
- Keep a typed trailing slash in the workspace folder picker while navigating into a subdirectory.
- Publish a local `agent/error` when a mirrored prompt cannot reach the remote host instead of only
  logging the failure.
- Never fall back to creating a local Session when the native New Session action targets a
  mirrored remote workspace and the host is unavailable; show an error instead.
- Read normalized image metadata from the attachment reference returned by `readImage` (`ref.mediaType`),
  fixing remote image prompts being rejected as an invalid content part.
- Map Assistant stream `startedAfterSeq` from remote to local sequence numbers instead of dropping it;
  the client needs the local boundary to settle the final Assistant message.
- Remap `developer/message.headerSeq` from remote to local sequence numbers; a stale header reference
  previously stopped the mirror mid-turn and left the UI waiting forever.
- Keep queued/steer messages in the mirror Agent's local pending inbox while a remote turn is
  running. Pressing Enter no longer forwards them immediately; edit/delete and the steer arrow are
  resolved by the local inbox, and queued next-turn messages are forwarded when the remote turn
  completes. Aborting a turn clears the pending inbox.
- Preserve each remote Session's original `createdAt` when recreating its local mirror Session after a
  restart, so the sidebar no longer shows every restored remote session as "now" and time ordering
  remains stable.

## 0.8.8

- Forward a mirrored Session's `sandbox/mode` change to its remote Session instead of only updating
  the local projection, so switching a remote Session to `danger-full-access` takes effect on the
  remote Bash/filesystem sandbox.
- On reattach, compare the local and remote sandbox modes and repair a previously unsynchronized
  mode once.
- Add the remote agent `POST /sessions/:id/sandbox` endpoint with strict mode validation.

## 0.8.7

- Hide remote subagent Sessions from the Workspaces sidebar and remote session picker. The remote
  agent now projects `origin: "subagent"` / `parentSession`, and the local mirror archives any
  subagent sessions created by earlier releases. Remote subagent data and logs are left intact.

## 0.8.6

- Automatically migrate a legacy `dsh-remote-agent` entry out of the remote DSH profile during
  Reinstall. The installer backs up `package.json` and the stale lockfile, removes the old dependency
  and bundle entry, then installs the scoped npm agent. Existing remote plugins such as `dsh-mnemon`
  are preserved; no manual SSH profile editing is required.

## 0.8.5

- Add a **Restart remote DSH** host action and `remote_host_restart` agent tool. It restarts the
  installer-owned systemd unit, waits for the agent state file, and reconnects without reinstalling
  DSH or overwriting the remote profile. Nohup deployments still use Reinstall or a manual restart.
- Publish the remote agent as `@goldenpigeon/dsh-remote-agent` and install it from npm before falling
  back to the bundled tarball.
- Keep the bundled agent artifact under the installer's persistent artifacts directory instead of a
  temporary `/tmp` path, so later plugin installations cannot break on a missing file dependency.
- Retain remote-only plugins such as `dsh-mnemon` when updating the remote agent.
- Hide remote subagent Sessions from mirrored workspaces and the remote session picker; existing
  subagent mirrors are archived during the next sync.

## 0.8.4

- Keep mirrored Session identity stable across plugin reloads and ended turns; reattach the runtime
  instead of recreating the local Session, stopping sidebar flicker.
- Stream remote Session events over SSE and forward dense Assistant start/chunk/end frames into the
  local Agent stream for token-level reasoning and text output.
- Suppress incomplete transient tool-call cards; durable tool results own the final card state.
- Publish `agent/status` transitions so the Stop control reflects the mirrored Agent's running state.
- Read the per-session model selection from the local projection/default and forward provider, model,
  and reasoning effort to the remote Session.
- Remap `sourceEventSeqs` and surface ranges from remote to local Session sequence numbers.
- Normalize remote absolute file paths and abort cancelled remote file reads.
- Propagate the remote proxy into the systemd/nohup runtime environment for model requests.

## 0.8.3

- Detect the remote installer proxy through the account's actual login shell, including zsh, fish,
  and other shell-specific login/interactive startup files, instead of hard-coding bash.
- Propagate the detected proxy into the remote systemd unit (and nohup process) so model calls use it
  after installation, not only package downloads.

## 0.8.2

- Use a remote-visible HTTP(S) proxy for installer downloads. The bootstrap reads
  `HTTPS_PROXY`/`HTTP_PROXY` from the remote login and interactive shells, and supports explicit
  `remoteInstallProxy`/`remoteInstallNoProxy` configuration.
- Include the last bootstrap stderr lines in provisioning failures.
- Show staged remote-install progress across upload, proxy, Node.js, pnpm, DSH, agent, service,
  state-file, tunnel, and health phases.

## 0.8.1

- Show staged remote-install progress in the host card: upload, Node.js, pnpm, DSH, agent,
  service start, state-file wait, tunnel, and health checks.
- Stream installer output into the local progress callback without exposing raw logs.

## 0.8.0

- Publish one installable `dsh-remote-local-plugin` package.
- Bundle `dsh-remote-terminal-controller` inside the plugin and merge its bundle patch.
- Add the DSH plugin-page installation path.
- Add online metadata, CI, release workflow, and release documentation.
- Harden systemd unit permissions, credential-proxy authentication, terminal fallback, approval
  gating, and remote file/terminal resource limits.

## 0.7.16

- Truncate oversized remote text lines and bound remote file page sizes.

## 0.7.15

- Use mode `0600` for the remote systemd unit that may contain a model key.
- Add per-host credential-proxy tokens and model-key fingerprint reconciliation.
- Refuse to fall back to a local terminal when a mirrored remote terminal fails.
- Bound terminal output queues and clean up aborted terminal waiters.
- Serialize mirror state writes.
- Bound installer output and handle stdin errors.
- Require approval for agent host-write tools.

## 0.7.14

- Add automatic remote Node.js discovery/install with checksum verification.

## 0.7.13

- Add live remote folder filtering and native local directory selection.

## 0.7.12

- Follow the DSH locale service with English/Chinese client copy.

## 0.7.11

- Add unified workspace creation and remote directory browsing.
