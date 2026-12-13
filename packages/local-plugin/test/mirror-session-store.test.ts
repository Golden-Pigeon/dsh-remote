import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { MirrorSessions } from '../src/mirror/session-store.ts'

const id = 'session-mirror' as SessionId

function fixture(failure?: 'missing' | 'busy' | 'announce' | 'flush') {
  const calls: string[] = []
  const writer = {
    async flush() {
      calls.push('flush')
      if (failure === 'flush') throw new Error('flush failed')
    },
    async close() { calls.push('close') },
  }
  const services = {
    sessionPersistence: { async stat() { return failure === 'missing' ? undefined : {} } },
    sessionData: {
      async create(key: string, meta: object, options: object) {
        assert.deepEqual([key, meta, options], [id, { cwd: '/mirror' }, { seed: [] }])
        calls.push('create')
        return writer
      },
      async open(key: string, options: object) {
        assert.deepEqual([key, options], [id, { mode: 'write' }])
        calls.push('open')
        if (failure === 'busy') throw new Error('busy')
        return writer
      },
    },
    sessions: {
      prepare(data: unknown, { mode }: { mode: string }) {
        assert.equal(data, writer)
        calls.push('prepare ' + mode)
        return { id }
      },
      enter() { calls.push('enter'); return () => calls.push('detach') },
      announce() {
        calls.push('announce')
        if (failure === 'announce') throw new Error('announce failed')
      },
    },
  }
  const store = new MirrorSessions({ get: (key: keyof typeof services) => services[key] } as never)
  return { calls, store }
}

describe('DSH 0.3 mirror session ownership', () => {
  it('flushes the seed before publication and releases once', async () => {
    const { calls, store } = fixture()
    const session = await store.create(id, { meta: { cwd: '/mirror' }, seed: [] })
    await store.release(session)
    await store.dispose()
    assert.deepEqual(calls, ['create', 'prepare create', 'flush', 'enter', 'announce', 'detach', 'close'])
  })

  it('reopens an existing log for writes and closes it on shutdown', async () => {
    const { calls, store } = fixture()
    assert.equal((await store.restore(id))?.id, id)
    await store.dispose()
    assert.deepEqual(calls, ['open', 'prepare restore', 'flush', 'enter', 'announce', 'detach', 'close'])
  })

  it('only allows reseeding if the log is missing', async () => {
    const missing = fixture('missing')
    assert.equal(await missing.store.restore(id), undefined)
    assert.deepEqual(missing.calls, [])
    const busy = fixture('busy')
    await assert.rejects(busy.store.restore(id), /busy/)
    assert.deepEqual(busy.calls, ['open'])
  })

  it('closes unregistered writers and detaches partially published sessions', async () => {
    const flush = fixture('flush')
    await assert.rejects(flush.store.restore(id), /flush failed/)
    assert.deepEqual(flush.calls, ['open', 'prepare restore', 'flush', 'close'])
    const announce = fixture('announce')
    await assert.rejects(announce.store.restore(id), /announce failed/)
    assert.deepEqual(announce.calls.slice(-3), ['announce', 'detach', 'close'])
  })

  it('does not register a session if shutdown races preparation', async () => {
    const { calls, store } = fixture()
    const pending = store.create(id, { meta: { cwd: '/mirror' }, seed: [] })
    await store.dispose()
    assert.equal(calls.at(-1), 'close')
    await assert.rejects(pending, /disposed/)
    assert.deepEqual(calls, ['create', 'prepare create', 'flush', 'close'])
  })

  it('does not open fresh writers after disposal', async () => {
    const { calls, store } = fixture()
    await store.dispose()
    await assert.rejects(store.restore(id), /disposed/)
    await assert.rejects(store.create(id, { meta: {} }), /disposed/)
    assert.deepEqual(calls, [])
  })
})
