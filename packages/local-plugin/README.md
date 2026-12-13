# dsh-remote-local-plugin

Remote development that appears as ordinary local sessions.

## Supported environment

The plugin supports the official [DSH 0.3.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.1)
runtime and the 0.2.2 line. CI covers `0.2.2-rc.2`, `0.2.2-rc.5` and `0.3.0-rc.1`.
The 0.3 UI tests use the Web interface served by the Desktop app's CLI.

- [Plugin `0.8.24`](https://www.npmjs.com/package/dsh-remote-local-plugin) includes remote agent `0.2.15`.
- New remote installs follow the local DSH runtime unless you set `remoteDshVersion`.
  Use **Reinstall** to update the agent on an existing host.
- Linux and macOS hosts need Node.js `^24.22.3 || >=26.13.1` for DSH 0.3 or `>=22.19.0`
  for 0.2. Leave `remoteNodeVersion` empty for automatic selection.
- The mirror supports main sessions and subagents. DSH 0.3 side conversations are omitted.

## What it does

- Durable host registry at `$DSH_HOME/remote/hosts.json` (mode `0600`).
- SSH discovery of the remote agent's private state file.
- **Plugin-owned provisioning**: uploads the bundled `dsh-remote-agent` tarball, installs pnpm/DSH
  when missing, starts remote `dsh web`, waits for it, and connects. No separate installer command.
- One loopback SSH tunnel per host, health checks, exponential backoff, manual reconnect.
- Default direct key mode: the resolved local key is copied into the remote service environment.
- Optional reverse SSH forward and **local model credential proxy** for key-local deployments.
- **Native session mirror**: remote workspaces/sessions become local workspaces and Sessions in the
  ordinary sidebar. A small custom Agent façade routes prompts and cancellation to the remote agent
  while the normal Conversation UI renders the mirrored events.
- `+ 新会话` creates the remote session, creates its local mirror, and opens it through
  `uiWorkspace.openSession` — not a popup.
- Sidebar **+** menu to create a workspace locally (native flow) or on a connected remote host.
- Agent-backed remote workspace file listing/preview over the SSH tunnel.
- Automatic remote Node.js discovery/install (nvm, Volta, fnm, Bun, asdf, mise, Nix, Homebrew, login shell; verified Node tarball fallback).
- Chinese / English client copy follows the DSH locale service.
- Remote agent PTY terminals for mirror Sessions over the SSH tunnel; local Sessions keep the local terminal.
- Remote approval questions bridged into the normal local approval UI.
- Model tools for every operation.
- Authenticated host API at `/api/dsh-remote` through DSH Connection's Fetch route.

## Install

### From the DSH plugin page

Open **Plugins → Add plugin** and enter:

```text
dsh-remote-local-plugin
```

On DSH 0.3 Desktop, choose **Install → Enable now** and open **Settings → Remote development**.

If npmjs.com resolves an older `latest` tag for a newly published release, install the exact current
version instead:

```text
dsh-remote-local-plugin@0.8.24
```

### From a source checkout

To update a running DSH 0.3 Desktop, build the tarball from the repository root.

```sh
cd ../..
pnpm install
pnpm -r build
node scripts/release-plugin.mjs
```

Paste the printed `.tgz` path into **Plugins → Add plugin** and choose **Install → Enable now**.
To reload the same version, toggle the plugin off and on. For CLI installation, open Desktop
once to initialize its profile, then fully quit it before running `./scripts/install-local.sh`.
Use `./scripts/install-local.sh --profile web` for a Web profile and restart that Web process.

## Use

1. **Settings → 远程开发**
2. Enter an SSH target (`my-host`) and click **保存并连接**.
3. Wait for `已连接` (first use installs the remote side).
4. Use **Workspaces +** to create a workspace; local folders use the native picker, remote folders
   use the SSH browser.
5. Create a session from the workspace row or Settings. The mirrored session opens in the normal
   Conversation UI.
6. Continue prompting. **Workspace files** and **New terminal** follow the selected Session.

## Boundaries

- The remote browser UI is intentionally not exposed by default; the remote API-remotes carrier is
  disabled so approvals reach the native local UI.
- Long sessions start at the first turn boundary within the last `mirrorMaxEvents` events.
- On DSH 0.3, the plugin reopens the local mirror log and applies new events after a restart.

## Tools

`remote_hosts_list`, `remote_host_add`, `remote_host_connect`, `remote_host_provision`,
`remote_workspace_add`, `remote_workspaces_list`, `remote_session_create`, `remote_sessions_list`,
`remote_session_prompt`, `remote_session_snapshot`, `remote_session_cancel`.

## Configuration

See [`cordis.patch.yml`](cordis.patch.yml) and
[`examples/local-plugin.patch.yml`](../../examples/local-plugin.patch.yml).

## Security

The token stays local and is never returned to the browser. The browser uses DSH's authenticated
`/api` route. Settings has global defaults for **Use local credential proxy** and **Copy model API
key to remote hosts**. Each host can override either choice; the host setting wins. Turn copying off
to keep the key local (the remote then needs its own credentials), or enable the local proxy to keep
it local and inject it through the reverse-tunnel proxy. See the
[root README](../../README.md#security).
