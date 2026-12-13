import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, it } from 'node:test'
import { AGENT_API_PREFIX, RemoteAgentClient, sessionArchivePath } from '@dsh-remote/protocol'
import { registerAgentRoutes } from '../src/http.ts'
import type { RemoteAgentService } from '../src/service.ts'
import { RemoteTerminalManager } from '../src/terminal.ts'

describe('agent HTTP file and terminal surface', () => {
  let server: Server
  let baseUrl: string
  let dir: string
  const manager = new RemoteTerminalManager()
  const token = 'http-test-token'
  const archiveCalls: Array<{ sessionId: string; stopActivity: boolean }> = []
  let allowPeer = true
  const service = {
    admitsPeer: () => allowPeer,
    token,
    terminals: manager,
    async archiveSession(sessionId: string, stopActivity: boolean) {
      archiveCalls.push({ sessionId, stopActivity })
      return { accepted: true }
    },
    async listPresets() {
      return {
        presets: [
          { id: 'standard', name: 'Standard mode', isDefault: true },
          { id: 'ptc', name: 'PTC mode', isDefault: false },
        ],
      }
    },
    async modelCatalog() {
      return {
        default: { provider: 'deepseek-official', model: 'deepseek-chat' },
        routableProviders: ['deepseek-official'],
        groups: [{
          id: 'deepseek-official',
          name: 'DeepSeek',
          models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
        }],
        failures: [],
      }
    },
  } as unknown as RemoteAgentService

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-agent-http-'))
    await writeFile(join(dir, 'a.txt'), 'one\ntwo\nthree\n')
    registerAgentRoutes({
      logger: { warn() {} },
      webServer: {
        register(route: { kind: string; auth: string; path: string; handler: RequestListener }) {
          assert.equal(route.kind, 'prefix')
          assert.equal(route.path, AGENT_API_PREFIX)
          assert.equal(route.auth, 'anonymous')
          server = createServer(route.handler)
          return () => {}
        },
      },
    } as never, service)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  after(async () => {
    manager.dispose()
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  })

  it('requires a loopback peer, agent token and protocol even without a browser session', async () => {
    const request = async (authorization: string, protocol = '1') =>
      (await fetch(`${baseUrl}${AGENT_API_PREFIX}/presets`, {
        headers: { authorization, 'x-dsh-remote-protocol': protocol },
      })).status
    assert.equal(await request(''), 401)
    assert.equal(await request('Bearer wrong'), 401)
    const bearer = `Bearer ${token}`
    assert.equal(await request(bearer, '999'), 409)
    allowPeer = false
    try { assert.equal(await request(bearer), 403) } finally { allowPeer = true }
    assert.equal(await request(bearer), 200)
  })

  it('serves file, directory, and watch requests', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const file = join(dir, 'a.txt')
    assert.equal((await client.fileStat(file)).bytes, 14)
    assert.equal((await client.fileRead(file, 2, 1)).text, 'two')
    assert.equal((await client.fileList(dir)).entries[0]?.name, 'a.txt')
    assert.equal((await client.listDirectories(dir)).entries.length, 0)
    const controller = new AbortController()
    const frames = []
    for await (const frame of client.followFileChanges(file, controller.signal)) {
      frames.push(frame)
      if (frames.length === 2) {
        controller.abort()
        break
      }
    }
    assert.equal(frames[0]?.kind, 'ready')
    assert.equal(frames[1]?.kind, 'change')
  })

  it('archives a session through the agent route', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    await client.archiveSession('s1')
    assert.deepEqual(archiveCalls, [{ sessionId: 's1', stopActivity: true }])
  })

  it('serves the remote model catalog', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const catalog = await client.modelCatalog()
    assert.deepEqual(catalog.routableProviders, ['deepseek-official'])
    assert.equal(catalog.groups[0]?.models[0]?.id, 'deepseek-chat')
  })

  it('serves the deployment agent-preset roster', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const presets = await client.listPresets()
    assert.deepEqual(presets.map(preset => [preset.id, preset.isDefault]), [['standard', true], ['ptc', false]])
  })

  it('rejects GET on the archive route', async () => {
    const response = await fetch(`${baseUrl}${sessionArchivePath('s1')}`, {
      headers: {
        authorization: `Bearer ${token}`,
        'x-dsh-remote-protocol': '1',
      },
    })
    assert.equal(response.status, 405)
  })

  it('serves terminal create, attach, input, list, and close', async () => {
    const client = new RemoteAgentClient({ baseUrl, token })
    const info = await client.createTerminal({ id: 'http-t1', cwd: dir, cols: 80, rows: 24 })
    assert.equal(info.state, 'running')
    const controller = new AbortController()
    const output: string[] = []
    const reader = (async () => {
      for await (const frame of client.attachTerminal('http-t1', controller.signal)) {
        if (frame.type === 'output') output.push(frame.data)
      }
    })()
    await new Promise(resolve => setTimeout(resolve, 300))
    await client.terminalInput('http-t1', { type: 'write', data: 'printf "agent-http-ok\\n"\n' })
    await new Promise(resolve => setTimeout(resolve, 700))
    assert.ok(output.join('').includes('agent-http-ok'))
    assert.equal((await client.listTerminals())[0]?.id, 'http-t1')
    await client.renameTerminal('http-t1', 'renamed')
    await client.closeTerminal('http-t1')
    await reader
  })
})
