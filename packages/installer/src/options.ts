/**
 * Installer options and argument parsing.
 *
 * @module @dsh-remote/installer/options
 */

import { existsSync } from 'node:fs'
import { posix, win32 } from 'node:path'

/** Supported subcommands. */
export type Command = 'install' | 'plan' | 'doctor' | 'discover' | 'tunnel' | 'pack' | 'help'

/** How the remote DSH Web host is supervised after installation. */
export type StartMode = 'systemd' | 'nohup' | 'none'

/** Fully resolved CLI options. */
export interface InstallerOptions {
  readonly command: Command
  readonly target: string | undefined
  readonly profile: string
  readonly port: number
  readonly installDir: string
  readonly dshHome: string
  readonly dshVersion: string
  readonly pnpmVersion: string
  readonly nodeVersion: string
  readonly autoInstallNode: boolean
  readonly start: StartMode
  readonly agentTarball: string | undefined
  /** Exact npm spec for the remote agent, when the caller wants npm-first installation. */
  readonly agentPackageSpec?: string
  readonly sshBinary: string
  /** scp binary used to upload the agent tarball; paired with {@link sshBinary}. */
  readonly scpBinary: string
  readonly strictHostKeyChecking: 'yes' | 'no' | 'ask' | 'accept-new'
  readonly timeoutMs: number
  readonly json: boolean
  readonly verbose: boolean
}

/** Raised for a usage error. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UsageError'
  }
}

// DSH 0.3 ships different Node engine constraints from the 0.2 line.
export function remoteNodeTarget(dshVersion: string) {
  return /^v?0\.2\./u.test(dshVersion)
    ? { version: '22.19.0', range: '>=22.19.0', predicate: 'major > 22 || (major === 22 && minor >= 19)' }
    : {
        version: '24.22.3',
        range: '^24.22.3 || >=26.13.1',
        predicate: '(major === 24 && atLeast(22, 3)) || major > 26 || (major === 26 && atLeast(13, 1))',
      }
}

/** Parse `process.argv.slice(2)`. */
export function parseArgs(argv: readonly string[]): InstallerOptions {
  let command: Command = 'install'
  const positional: string[] = []
  let target: string | undefined
  let profile = 'web'
  let port = 0
  let installDir = '$HOME/.local/share/dsh-remote'
  let dshHome = '$HOME/.dsh'
  let dshVersion = '0.2.2-rc.2'
  let pnpmVersion = '11.21.0'
  let nodeVersion: string | undefined
  let autoInstallNode = true
  let start: StartMode = 'systemd'
  let agentTarball: string | undefined
  let sshBinary = 'ssh'
  let scpBinary: string | undefined
  let strict: InstallerOptions['strictHostKeyChecking'] = 'accept-new'
  let timeoutMs = 30_000
  let json = false
  let verbose = false

  const first = argv[0]
  if (first !== undefined && !first.startsWith('-')) {
    const commands: readonly Command[] = ['install', 'plan', 'doctor', 'discover', 'tunnel', 'pack', 'help']
    if (commands.includes(first as Command)) command = first as Command
    else positional.push(first)
  }

  for (let index = first !== undefined && !first.startsWith('-') && command === first ? 1 : 0; index < argv.length; index += 1) {
    const arg = argv[index]!
    if (!arg.startsWith('-')) {
      positional.push(arg)
      continue
    }
    const [flag, inline] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined]
    const value = (): string => {
      if (inline !== undefined) return inline
      const next = argv[++index]
      if (next === undefined) throw new UsageError(`${flag} needs a value`)
      return next
    }
    switch (flag) {
      case '-h':
      case '--help':
        command = 'help'
        break
      case '--target':
      case '--host':
      case '-t':
        target = value()
        break
      case '--profile':
        profile = value()
        break
      case '--port':
        port = parseInteger(value(), '--port', 0, 65_535)
        break
      case '--install-dir':
        installDir = value()
        break
      case '--dsh-home':
        dshHome = value()
        break
      case '--dsh-version':
        dshVersion = value()
        break
      case '--pnpm-version':
        pnpmVersion = value()
        break
      case '--node-version':
        nodeVersion = value()
        break
      case '--no-auto-install-node':
        autoInstallNode = false
        break
      case '--start':
        start = parseStart(value())
        break
      case '--no-start':
        start = 'none'
        break
      case '--agent-tarball':
        agentTarball = value()
        break
      case '--ssh':
        sshBinary = value()
        break
      case '--scp':
        scpBinary = value()
        break
      case '--strict-host-key-checking':
        strict = parseStrict(value())
        break
      case '--timeout-ms':
        timeoutMs = parseInteger(value(), '--timeout-ms', 1_000, 600_000)
        break
      case '--json':
        json = true
        break
      case '-v':
      case '--verbose':
        verbose = true
        break
      case '--dry-run':
        start = 'none'
        command = 'plan'
        break
      default:
        throw new UsageError(`unknown option ${flag}`)
    }
  }

  if (target === undefined && positional.length > 0) target = positional[0]
  if ((command === 'install' || command === 'plan' || command === 'doctor' || command === 'discover' || command === 'tunnel') && target === undefined) {
    throw new UsageError(`${command} needs --target user@host[:port]`)
  }

  return {
    command,
    target,
    profile,
    port,
    installDir,
    dshHome,
    dshVersion,
    pnpmVersion,
    nodeVersion: nodeVersion ?? remoteNodeTarget(dshVersion).version,
    autoInstallNode,
    start,
    agentTarball,
    sshBinary,
    scpBinary: resolveScpBinary(sshBinary, scpBinary),
    strictHostKeyChecking: strict,
    timeoutMs,
    json,
    verbose,
  }
}

/**
 * Pair scp with the ssh binary the caller chose.
 *
 * An explicit `--scp` always wins. Otherwise a bare `ssh` keeps the bare `scp`
 * on PATH, and a path such as `/opt/bin/ssh` is paired with its sibling so a
 * custom OpenSSH build uploads with the matching scp instead of the system one.
 *
 * The sibling keeps the ssh extension (`ssh.exe` → `scp.exe`) and is used only
 * when it exists. A custom build that ships ssh alone falls back to the `scp`
 * on PATH, which is what the installer used before this pairing existed.
 *
 * @param sshBinary - SSH executable chosen by `--ssh` or the plugin config.
 * @param explicit - `--scp` value, when the caller supplied one.
 * @param exists - Filesystem probe, injectable for tests.
 */
export function resolveScpBinary(
  sshBinary: string,
  explicit: string | undefined,
  exists: (path: string) => boolean = existsSync,
): string {
  const chosen = explicit?.trim()
  if (chosen !== undefined && chosen !== '') return chosen
  const ssh = sshBinary.trim()
  if (!ssh.includes('/') && !ssh.includes('\\')) return 'scp'
  // A POSIX path may legitimately contain a backslash; only a drive letter or a
  // UNC prefix proves this is a Windows path when the host itself is POSIX.
  const windows = process.platform === 'win32'
    || /^[A-Za-z]:[\\/]/u.test(ssh)
    || ssh.startsWith('\\\\')
  const path = windows ? win32 : posix
  const dir = path.dirname(ssh)
  const extension = path.extname(ssh)
  // Windows accepts an extensionless path (CreateProcess appends .exe), so the
  // sibling may be either spelling.
  const names = windows && extension === '' ? ['scp.exe', 'scp'] : [`scp${extension}`]
  for (const name of names) {
    // Concatenate instead of path.join: join normalizes `a/../scp` to `scp`,
    // which exists() would resolve against the cwd while spawn() would search
    // PATH.
    const sibling = dir === '.' ? `.${path.sep}${name}` : `${dir}${path.sep}${name}`
    if (exists(sibling)) return sibling
  }
  return 'scp'
}

function parseInteger(raw: string, flag: string, min: number, max: number): number {
  if (!/^\d+$/.test(raw)) throw new UsageError(`${flag} must be an integer`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new UsageError(`${flag} must be between ${min} and ${max}`)
  }
  return value
}

function parseStart(raw: string): StartMode {
  if (raw === 'systemd' || raw === 'nohup' || raw === 'none') return raw
  throw new UsageError('--start must be systemd, nohup, or none')
}

function parseStrict(raw: string): InstallerOptions['strictHostKeyChecking'] {
  if (raw === 'yes' || raw === 'no' || raw === 'ask' || raw === 'accept-new') return raw
  throw new UsageError('--strict-host-key-checking must be yes, no, ask, or accept-new')
}

/** Help text shown by `dsh-remote-install help`. */
export const HELP = `dsh-remote-install — install dsh-remote-agent on an SSH host

Usage:
  dsh-remote-install install --target user@host [options]
  dsh-remote-install plan --target user@host
  dsh-remote-install doctor --target user@host
  dsh-remote-install discover --target user@host
  dsh-remote-install tunnel --target user@host
  dsh-remote-install pack

Options:
  --target, --host, -t     SSH destination (user@host[:port] or ssh config alias)
  --profile                Remote DSH profile (default: web)
  --port                   Remote DSH Web port, 0 lets the OS pick (default: 0)
  --install-dir            Remote install root (default: $HOME/.local/share/dsh-remote)
  --dsh-home               Remote DSH home (default: $HOME/.dsh)
  --dsh-version            @deepseek-ai/dsh version (default: 0.2.2-rc.2)
  --pnpm-version           pnpm version installed into --install-dir (default: 11.21.0)
  --node-version           Node.js version to install when none is usable (default: selected by DSH version)
  --no-auto-install-node   Fail instead of downloading Node.js
  --start                  systemd | nohup | none (default: systemd)
  --no-start               Same as --start none
  --agent-tarball          Use an existing dsh-remote-agent .tgz
  --ssh                    SSH binary (default: ssh)
  --scp                    scp binary (default: scp beside --ssh, else scp on PATH)
  --strict-host-key-checking  yes | no | ask | accept-new (default: accept-new)
  --timeout-ms             SSH command timeout (default: 30000)
  --json                   Machine-readable output where supported
  -v, --verbose            Stream remote output
  --dry-run                Print the bootstrap script (same as plan)
  -h, --help               Show this help

The remote host needs npm and Node.js compatible with the selected DSH version. The installer installs pnpm and
DSH into --install-dir when they are not already available, adds
dsh-remote-agent to the chosen profile, and starts \`dsh web\` on 127.0.0.1.

Model credentials are configured by the local plugin, not by this CLI. Settings
has global defaults for "Use local credential proxy" and "Copy model API key to
remote hosts"; each host can override either choice, and the host setting wins.

  direct + copy      Write the locally resolved DEEPSEEK_API_KEY into the
                     remote dsh web environment so a new host works immediately.
  direct, no copy    Keep the key local; the remote host needs its own
                     credentials.
  proxy              Keep the key local and proxy requests through a reverse
                     SSH tunnel (credentialProxy). A missing local key fails
                     the connect; choose direct or configure the key.

This CLI never resolves a credential itself; a manual CLI install does not
configure model credentials. The plugin applies the effective choice when it
connects or reinstalls a host.
`
