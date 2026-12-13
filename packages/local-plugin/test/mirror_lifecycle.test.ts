import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import { scopeOf } from '@deepseek-ai/dsh-scope'
import { apply } from '../src/index.ts'
import { harness, parent, child, parentSnapshot, descriptorSnapshot } from './mirror_fixture.ts'

async function mounted(children = false) {
  const test = harness()
  test.setRemote(children ? [parent, child] : [parent])
  test.setSnapshot(parent.sessionId, parentSnapshot(children ? [child.sessionId] : []))
  if (children) test.setSnapshot(child.sessionId, descriptorSnapshot())
  await test.service.start()
  const record = Object.values((await test.state()).sessions).find(record => record.remoteSessionId === parent.sessionId)!
  return { ...test, agent: test.liveAgents.get(record.localSessionId)! }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

describe('mirror Agent integration', () => {
  it('continues after a failed mirror and retries it without duplicating healthy sessions', async () => {
    const test = harness()
    const unavailable = { ...parent, sessionId: 'missing-snapshot' }
    test.setRemote([unavailable, parent])
    test.setSnapshot(parent.sessionId, parentSnapshot([]))
    try {
      await test.service.start()
      assert.equal(test.sessions.size, 1)
      const [id] = test.sessions.keys()
      test.setSnapshot(unavailable.sessionId, parentSnapshot([]))
      await test.service.sync()
      assert.equal(test.sessions.size, 2)
      assert.ok(test.sessions.has(id!))
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('keeps remote delivery receipts and out-of-window tool results out of local V4 logs', async () => {
    const test = harness()
    test.setRemote([parent])
    const receipt = { type: 'session-log-deepseek/delivery-accepted',
      data: { sessionId: parent.sessionId, sessionFormatVersion: 4, throughSeq: 100 } }
    test.setSnapshot(parent.sessionId, {
      cursor: 104, live: false, truncated: true,
      events: [
        { seq: 100, type: 'turn/start', data: { turn: 12 } },
        { seq: 101, ...receipt },
        { seq: 102, type: 'tool/result', data: { turn: 5, step: 2 } },
        { seq: 103, type: 'turn/end', data: { turn: 12 } },
      ],
    })
    try {
      await test.service.start()
      const [local] = test.sessions.values()
      assert.deepEqual(local!.snapshotEvents().map(e => e.type), ['turn/start', 'turn/end'])
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('records and forwards model choices without importing the unreleased AgentModel class', async () => {
    const test = await mounted()
    try {
      const choice = { provider: 'fixture', model: 'model', reasoningEffort: 'high' }
      test.agent.model.select(choice)
      choice.model = 'mutated-by-caller'
      assert.deepEqual(test.agent.model.current(), { provider: 'fixture', model: 'model', reasoningEffort: 'high' })
      test.agent.model.select({ provider: 'fixture', model: 'model', reasoningEffort: 'high' })
      assert.equal(test.selections.length, 1)
      test.agent.model.select({ provider: 'fixture', model: 'model' })
      assert.equal(test.selections.length, 2)
      assert.equal(test.agent.model.current().reasoningEffort, undefined)
      const read = test.agent.model.current()
      read.model = 'mutated-read'
      assert.equal(test.agent.model.current().model, 'model')
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('persists an explicit choice matching initial options and prefers recorded model state', async () => {
    const test = await mounted()
    try {
      const initial = test.agent.model.current()
      test.agent.model.select(initial)
      assert.equal(test.selections.length, 1)
      const recorded = { provider: 'remote-provider', model: 'remote-model' }
      test.ctx.provide('sessionProjections', { stateOf: () => ({ pending: null, lastUsed: recorded }) } as never)
      assert.deepEqual(test.agent.model.current(), recorded)
      test.agent.model.current().model = 'mutated-read'
      assert.equal(recorded.model, 'remote-model')
      test.agent.model.select(initial)
      assert.equal(test.selections.length, 2, 'an older log choice must not hide a different recorded model')
      await test.ctx.serial('agent/created' as never, { agent: test.agent } as never)
    } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('owns a real Agent scope and waits for asynchronous scope teardown', async () => {
    const test = await mounted()
    const gate = deferred()
    let disposing = false
    let finished = false
    try {
      assert.equal(scopeOf(test.agent.ctx), test.agent)
      test.agent.ctx.effect(() => async () => { disposing = true; await gate.promise; finished = true })
      let disposed = false
      const job = test.service.dispose().then(() => { disposed = true })
      await new Promise(setImmediate)
      assert.equal(disposing, true)
      assert.equal(disposed, false)
      gate.resolve()
      await job
      assert.equal(finished, true)
      assert.equal(test.liveAgents.size, 0)
    } finally { gate.resolve(); await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('awaits child scope teardown before archiving and forgetting a remote subagent', async () => {
    const test = await mounted(true)
    const gate = deferred()
    const disposing = deferred()
    try {
      test.liveAgents.get(child.sessionId).ctx.effect(() => async () => { disposing.resolve(); await gate.promise })
      test.setRemote([parent])
      const job = test.service.sync()
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('child teardown did not start')), 2_000)
        void disposing.promise.then(() => { clearTimeout(timer); resolve() })
      })
      assert.equal(test.archived.includes(child.sessionId), false)
      gate.resolve()
      await job
      assert.equal(test.archived.includes(child.sessionId), true)
      assert.equal(test.liveAgents.has(child.sessionId), false)
    } finally { gate.resolve(); await test.service.dispose(); await test.ctx.fiber.dispose() }
  })

  it('installs persisted-mirror ownership before the plugin entry awaits host startup', async () => {
    const test = harness()
    test.ctx.provide('connection', { fetch: { register: () => async () => {} } } as never)
    test.ctx.provide('credentials', { resolve: async () => undefined } as never)
    await writeFile(join(test.stateDir, 'mirrors.json'), JSON.stringify({ version: 1, sessions: {
      'host:remote': { hostId: 'host', remoteSessionId: 'remote', localSessionId: 'persisted-mirror' },
    }, workspaces: {}, testHidden: [] }))
    const starting = apply(test.ctx, { stateDir: test.stateDir, mirrorSessions: false, autoProvision: false, copyModelKey: false })
    try {
      await assert.rejects(test.ctx.serial('agent/created' as never, { agent: { id: 'persisted-mirror' } } as never), /remote mirror/i)
      await starting
    } finally { await starting; await test.ctx.fiber.dispose() }
  })

  it('blocks native resume for a persisted mirror from the beginning of startup', async () => {
    const test = harness()
    await writeFile(join(test.stateDir, 'mirrors.json'), JSON.stringify({ version: 1, sessions: {
      'host:remote': { hostId: 'host', remoteSessionId: 'remote', localSessionId: 'persisted-mirror' },
    }, workspaces: {}, testHidden: [] }))
    const starting = test.service.start()
    try {
      await assert.rejects(test.ctx.serial('agent/created' as never, { agent: { id: 'persisted-mirror' } } as never), /remote mirror/i)
      await starting
      await test.ctx.serial('agent/created' as never, { agent: { id: 'ordinary-local' } } as never)
    } finally { await starting; await test.service.dispose(); await test.ctx.fiber.dispose() }
  })
})

it('keeps a workspace session under one owner when the remote omits or changes cwd', async () => {
  const test = harness()
  test.setSnapshot(parent.sessionId, parentSnapshot([]))
  try {
    for (const cwd of [null, '/srv/project/subdir', '/srv/project']) {
      test.setRemote([{ ...parent, cwd }])
      await test.service.sync()
      const state = await test.state()
      assert.equal(Object.keys(state.sessions).length, 1)
      assert.equal(test.service.mirroredWorkspaces().length, 1)
      assert.equal(test.sessions.size, 1)
    }
  } finally {
    await test.service.dispose()
    await test.ctx.fiber.dispose()
  }
})

it('renumbers trimmed turns and only retains titles with mapped human prompts', async () => {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, {
    live: true, truncated: true, cursor: 108,
    events: [
      { seq: 100, type: 'turn/end', data: { turn: 8 } },
      { seq: 101, type: 'turn/start', data: { turn: 9 } },
      { seq: 102, type: 'user/message', data: { source: { kind: 'runtime' } } },
      { seq: 103, type: 'user/message', data: { source: { kind: 'user' } } },
      { seq: 104, type: 'session/title', data: { messageSeqs: [2] } },
      { seq: 105, type: 'session/title', data: { messageSeqs: [103] } },
      { seq: 106, type: 'turn/end', data: { turn: 9 } },
      { seq: 107, type: 'turn/start', data: { turn: 10 } },
    ],
  })
  try {
    await test.service.sync()
    const [local] = test.sessions.values()
    assert.deepEqual(local!.snapshotEvents().map(event => event.data), [
      { turn: 1 }, { source: { kind: 'user' } }, { messageSeqs: [1] }, { turn: 1 }, { turn: 2 },
    ])
  } finally {
    await test.service.dispose()
    await test.ctx.fiber.dispose()
  }
})

it('rebuilds references after skipped events and local resume markers', async () => {
  const test = harness()
  test.setRemote([parent])
  const events = [
    { seq: 100, type: 'turn/start', data: { turn: 9 } },
    { seq: 101, type: 'session/title', data: { messageSeqs: [5] } },
    { seq: 102, type: 'user/message', data: { id: 'prompt', source: { kind: 'user' } } },
    { seq: 103, type: 'turn/end', data: { turn: 9 } },
  ]
  test.setSnapshot(parent.sessionId, { live: true, truncated: true, cursor: 104, events })
  await test.service.start()
  await test.service.dispose()
  const [local] = test.sessions.values()
  local!.append('session/end-seed', {})
  const resumed = test.newService()
  test.setSnapshot(parent.sessionId, { live: true, truncated: true, cursor: 105, events: [
    ...events, { seq: 104, type: 'session/title', data: { messageSeqs: [102] } },
  ] })
  try {
    await resumed.start()
    assert.deepEqual(local!.snapshotEvents().at(-1)?.data, { messageSeqs: [1] })
  } finally { await resumed.dispose(); await test.ctx.fiber.dispose() }
})

it('remaps developer and command sources and discards inherited seed markers', async () => {
  const test = harness()
  test.setRemote([parent])
  test.setSnapshot(parent.sessionId, { live: true, truncated: true, cursor: 110, events: [
    { seq: 100, type: 'turn/start', data: { turn: 8 } },
    { seq: 101, type: 'session/end-seed', data: { inherited: true } },
    { seq: 102, type: 'request/header', data: {} },
    { seq: 103, type: 'developer/message', data: { headerSeq: 4 } },
    { seq: 104, type: 'developer/message', data: { headerSeq: 102 } },
    { seq: 105, type: 'command/done', data: { commandId: 'trimmed', kind: 'success' } },
    { seq: 106, type: 'command/run', data: { commandId: 'kept' } },
    { seq: 107, type: 'command/done', data: { commandId: 'kept', kind: 'success', sourceEventSeq: 104 } },
    { seq: 108, type: 'session/title', data: { messageSeqs: [104] } },
    { seq: 109, type: 'turn/end', data: { turn: 8 } },
  ] })
  try {
    await test.service.start()
    const [local] = test.sessions.values()
    assert.deepEqual(local!.snapshotEvents().map(e => e.data), [
      { turn: 1 }, {}, { headerSeq: 1 }, { commandId: 'kept' },
      { commandId: 'kept', kind: 'success', sourceEventSeq: 2 }, { turn: 1 },
    ])
  } finally { await test.service.dispose(); await test.ctx.fiber.dispose() }
})

for (const waitForStart of [false, true]) {
  it('balances an interrupted step and resumes contiguous turns after a gap, wait=' + waitForStart, async () => {
    const test = harness()
    test.setRemote([parent])
    test.setSnapshot(parent.sessionId, { live: true, truncated: false, cursor: 2, events: [
      { seq: 0, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    ] })
    await test.service.start()
    await test.service.dispose()
    const [local] = test.sessions.values()
    const events = [
      { seq: 98, type: 'step/end', data: { turn: 9, step: 4 } },
      { seq: 99, type: 'turn/end', data: { turn: 9 } },
      { seq: 100, type: 'turn/start', data: { turn: 10 } },
      { seq: 101, type: 'turn/end', data: { turn: 10 } },
    ]
    if (waitForStart) {
      const intermediate = test.newService()
      test.setSnapshot(parent.sessionId, { live: true, truncated: true, cursor: 100, events: events.slice(0, 2) })
      try { await intermediate.start() } finally { await intermediate.dispose() }
    }
    const resumed = test.newService()
    test.setSnapshot(parent.sessionId, { live: true, truncated: true, cursor: 102, events })
    try {
      await resumed.start()
      assert.deepEqual(local!.snapshotEvents().map(e => [e.type, (e.data as { turn: number }).turn]), [
        ['turn/start', 1], ['step/start', 1], ['step/end', 1], ['turn/end', 1],
        ['turn/start', 2], ['turn/end', 2],
      ])
    } finally { await resumed.dispose(); await test.ctx.fiber.dispose() }
  })
}

it('resumes a remote reply after DSH repaired a locally interrupted turn on reopen', async () => {
  const test = harness()
  test.setRemote([parent])
  const prefix = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 2, type: 'step/end', data: { turn: 1, step: 1 } },
    { seq: 3, type: 'step/start', data: { turn: 1, step: 2 } },
  ]
  test.setSnapshot(parent.sessionId, { live: true, truncated: false, cursor: 4, events: prefix })
  await test.service.start()
  await test.service.dispose()
  const [local] = test.sessions.values()
  local!.append('step/end', { turn: 1, step: 2 })
  local!.append('turn/end', { turn: 1, reason: { kind: 'interrupted' } })
  local!.append('session/end-seed', {})
  const resumed = test.newService()
  test.setSnapshot(parent.sessionId, { live: true, truncated: false, cursor: 9, events: [
    ...prefix,
    { seq: 4, type: 'assistant/message', data: { turn: 1, step: 2, message: { content: [] } } },
    { seq: 5, type: 'step/end', data: { turn: 1, step: 2 } },
    { seq: 6, type: 'turn/end', data: { turn: 1 } },
    { seq: 7, type: 'turn/start', data: { turn: 2 } },
    { seq: 8, type: 'turn/end', data: { turn: 2 } },
  ] })
  try {
    await resumed.start()
    assert.deepEqual(local!.snapshotEvents().slice(7).map(e => [e.type, e.data]), [
      ['turn/start', { turn: 2 }], ['step/start', { turn: 2, step: 1 }],
      ['assistant/message', { turn: 2, step: 1, message: { content: [] } }],
      ['step/end', { turn: 2, step: 1 }], ['turn/end', { turn: 2 }],
      ['turn/start', { turn: 3 }], ['turn/end', { turn: 3 }],
    ])
  } finally { await resumed.dispose(); await test.ctx.fiber.dispose() }
})
