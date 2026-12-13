# Test workspace visibility

This repository uses a **test-only manifest** to keep development workspaces out of the desktop
sidebar. It is not a Settings option and not an agent tool.

The manifest lives only in the test DSH home:

```text
$DSH_HOME/remote/test-visibility.json
```

```json
{
  "hiddenPaths": ["/tmp/dsh-remote-tests"],
  "hiddenWorkspaceIds": ["remote-workspace-id"]
}
```

The local plugin reads it during mirror reconciliation.

## Which form to use

- **Backend/API/protocol tests that do not need the desktop UI**
  - Write the path under `hiddenPaths` before creating the remote workspace.
  - The remote workspace and its sessions still exist; no local workspace or mirror session is
    registered, so nothing appears in the sidebar.

- **UI/end-to-end tests that must see the session**
  - Create the workspace normally and run the test.
  - Afterward add its remote workspace id (or exact path) to the manifest.
  - The plugin archives the local mirror sessions and removes the local workspace row. Remote data and
    local session logs are retained for later review.

## Restore for review

Remove the path/id from the manifest. On the next sync the plugin unarchives the local mirror sessions
and recreates the local workspace from the remote log.

No UI control and no agent tool is involved. The manifest is only present in test profiles; a normal
profile has no manifest and mirrors remote workspaces normally.

## Mirror regression checks

After `pnpm -r build`, run the focused checks from the repository root:

```sh
pnpm --filter dsh-remote-local-plugin exec node --import tsx --test test/mirror_lifecycle.test.ts test/mirror-subagents.test.ts test/client_workspace_loading.test.ts
```

The mirror fixture uses real Cordis contexts and scope disposal with in-memory remote services. It covers model selection and forwarding, explicit choices matching deployment defaults, recorded-model precedence, asynchronous shutdown and subagent pruning, and native resume attempted before persisted mirror mappings finish loading. Ordinary local Agents and the remote façade remain admissible.

The client tests render the built Settings component with React's test renderer. They keep a workspace request pending while host polling rerenders the component, then exercise completion, failure, reopening the host, and creating a workspace while an older listing is pending. A request limit makes a reintroduced render loop fail instead of hanging the suite.

CI uses the frozen `0.2.2-rc.2` baseline plus `0.2.2-rc.5` and `0.3.0-rc.1` dependency overrides.
The 0.3 job runs with Node.js 24.22.3 and Cordis 4.2. The mirror store checks cover seed flush,
publication, shutdown, failed registration and exclusive writer ownership.

On macOS with Chrome installed, run `pnpm test:e2e` to test the built plugin against the Desktop
app’s Web CLI in isolated profiles. The default target is `0.3.0-rc.1`. To test another version,
set both `DSH_REMOTE_E2E_BIN` and `DSH_REMOTE_E2E_DSH_VERSION`. These tests use a fake SSH
transport and agent. They retain their local profiles and hide test workspaces at teardown.

### Local workspace removal regressions

`workspace_removal.test.ts` covers persistent removal, restart/reconnect discovery, explicit re-add,
in-flight snapshots/polls/stream frames, unregistered session directories, subagent placement,
host isolation, and rejection before remote session creation. It asserts that local removal never
cancels remote work or deletes cached Sessions. It also covers approvals arriving during or after
removal, legacy test-hidden mappings, and explicit re-add with a new remote id at the same path.

`workspace_removal_native.test.ts` runs the published DSH workspace registry and storage domain over
an isolated in-memory backend. It exercises durable deletion, rollback of a failed delete, and a
plugin starting during a pending delete. No primary local or remote profile is used.
