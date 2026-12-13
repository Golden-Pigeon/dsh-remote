# Releasing

## Prerequisites

- npm account with publish access to `dsh-remote-local-plugin`
- GitHub repository write access
- `NPM_TOKEN` stored as a GitHub Actions secret for automated releases

## Build the installable bundle

```sh
pnpm install --frozen-lockfile
pnpm -r build
node scripts/release-plugin.mjs
```

`release-plugin.mjs` packages the local host, client, profile patch and remote agent together.
DSH supplies its native terminal controller.

## Publish automatically

The normal path is tag-driven:

1. Bump `packages/local-plugin/package.json` to the next version.
2. Commit and push `main`.
3. Create and push the matching tag:

```sh
git tag v<version>
git push origin v<version>
```

The `Release` workflow uses the `NPM_TOKEN` repository secret to **stage** the bundled tarball with
`npm stage publish`. Stage-only tokens are intentional: they cannot publish directly, so CI does not
need 2FA. The final publish requires a maintainer with 2FA:

```sh
npm stage list dsh-remote-local-plugin
npm stage approve <stage-id>
```

The workflow also attaches the tarball to the GitHub release. The token is stored in
`.secret/npm_token` locally; `.secret/` is ignored and must never be committed.

Manual publish is only a fallback:

```sh
npm publish packages/local-plugin/dsh-remote-local-plugin-<version>.tgz --access public
```

Then verify in a clean DSH profile:

```text
Plugins → Add plugin → dsh-remote-local-plugin → Install → Enable now
```

## Release through GitHub Actions

1. Add the `NPM_TOKEN` repository secret.
2. Update the version in `packages/local-plugin/package.json`.
3. Commit and push.
4. Tag and push:

```sh
git tag v<version>
git push origin v<version>
```

The `Release` workflow builds the workspace, creates the bundled tarball, stages it with npm, and
attaches the tarball to the GitHub release. A maintainer must approve the staged version with 2FA
before it becomes live on npm.

## Compatibility

Keep `engines.dsh` aligned with the DSH releases exercised by `pnpm -r test`; DSH's compatibility
gate reads it before `@deepseek-ai/dsh*` peer ranges, and `dsh.compatibility.dsh` is metadata only.
The compatibility matrix covers the official DSH runtimes `0.2.2-rc.2`, `0.2.2-rc.5` and
`0.3.0-rc.1`. Check both host and agent metadata when adding a new prerelease.
