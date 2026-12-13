/** Pack the plugin and its remote agent. DSH supplies the terminal controller. */
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { npmInvocation } from './package-manager.mjs'

const root = resolve(import.meta.dirname, '..')
const pluginDir = join(root, 'packages', 'local-plugin')
const manifest = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'))
const version = manifest.version
const target = join(pluginDir, `dsh-remote-local-plugin-${version}.tgz`)

for (const required of [
  join(pluginDir, 'lib', 'index.js'),
  join(pluginDir, 'lib', 'client.js'),
  join(pluginDir, 'assets'),
]) {
  if (!existsSync(required)) throw new Error(`release-plugin: missing build output ${required}; run pnpm -r build first`)
}

const staging = mkdtempSync(join(tmpdir(), 'dsh-remote-release-'))
try {
  for (const entry of ['lib', 'assets', 'cordis.patch.yml', 'README.md']) {
    cpSync(join(pluginDir, entry), join(staging, entry), { recursive: true })
  }
  cpSync(join(root, 'LICENSE'), join(staging, 'LICENSE'))

  const published = {
    ...manifest,
    files: ['lib', 'assets', 'cordis.patch.yml', 'README.md', 'LICENSE'],
    scripts: {},
    devDependencies: undefined,
  }
  writeFileSync(join(staging, 'package.json'), `${JSON.stringify(published, null, 2)}\n`)

  const npm = npmInvocation()
  const packOutput = execFileSync(npm.command, [...npm.prefixArgs, 'pack', '--silent', '--pack-destination', staging], {
    cwd: staging,
    encoding: 'utf8',
  }).trim().split('\n').at(-1)
  if (packOutput === undefined || packOutput === '') throw new Error('release-plugin: npm pack produced no filename')
  const packed = join(staging, packOutput)
  if (!existsSync(packed)) throw new Error(`release-plugin: npm pack did not create ${packed}`)
  copyFileSync(packed, target)
  process.stdout.write(`${target}\n`)
} finally {
  rmSync(staging, { recursive: true, force: true })
}
