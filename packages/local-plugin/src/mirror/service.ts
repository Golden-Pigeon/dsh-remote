/**
 * Native remote-session mirror.
 *
 * A remote DSH session is replayed into a local Session and registered with a
 * custom Agent. The existing local client therefore lists it beside local
 * workspaces and renders it with the ordinary Conversation UI, while prompts
 * and cancellation are routed back to the remote agent.
 *
 * This is a mirror, not a second agent loop: the local Session is a durable
 * projection of the remote log, and the remote DSH remains the execution owner.
 *
 * @module dsh-remote-local/mirror
 */

import { createHash, randomUUID } from 'node:crypto'
import { realpathSync } from 'node:fs'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { createScope, scopeTarget, type Scope } from '@deepseek-ai/dsh-scope'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller/types'
import { interruptedTurnClosers, type Session, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import type { Workspace, WorkspaceId, WorkspaceDomainState } from '@deepseek-ai/dsh-workspace'
import type {
  ApprovalOutcome,
  RemoteAgentPreset,
  RemoteApprovalRequest,
  RemoteAssistantFrame,
  RemoteSessionEvent,
  RemoteSessionSummary,
  SessionSnapshot,
  RemoteWorkspace,
  PromptContentPart,
  PromptDeliveryMode,
} from '@dsh-remote/protocol'
import type { ResolvedConfig } from '../config.ts'
import { singleFlight } from './inflight.ts'
import { MirrorSessions } from './session-store.ts'
import { isTestHidden, loadTestVisibility, type TestVisibility } from './test-visibility.ts'
import { abandonedTurnEnd, lastTurnBoundary } from './recovery.ts'
import { isMirrorNoise, remapRemoteEvent, restoreReferences } from './replay.ts'
import type { HostView } from '../hosts/types.ts'
import type { RemoteHostsService } from '../service.ts'


const MIRROR_VERSION = 1
/** How long a client's last visible-Session report keeps approvals eligible to dispatch. */
const VISIBLE_SESSION_TTL_MS = 5_000
const SURFACE_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

interface MirrorRecord {
  readonly hostId: string
  readonly remoteSessionId: string
  localSessionId: string
  readonly remoteWorkspaceId: string | null
  readonly anchor: string
  /** Local parent Session id when this record mirrors a remote subagent child. */
  readonly parentSessionId?: string
  lastSeq: number
  /** V4 numbers local turns from 1. Null waits for the first intact turn. */
  turnOffset?: number | null
  updatedAt: string
}

/** Local placement for one mirror; a subagent child shares its parent's anchor. */
interface MirrorTarget {
  /** Workspace row a top-level mirror attaches to; a subagent child stays unattached. */
  readonly workspace?: Workspace
  readonly anchor: string
}

interface WorkspaceRecord {
  readonly hostId: string
  readonly remoteWorkspaceId: string | null
  localWorkspaceId?: string
  /** A native local removal pauses discovery until an explicit remote workspace add. */
  removed?: boolean
  readonly anchor: string
  remoteRoot?: string
  readonly title: string
  readonly updatedAt: string
}

interface MirrorState {
  readonly version: number
  sessions: Record<string, MirrorRecord>
  /** Preserve the cursor for archived children whose fixed ids may return. */
  archivedChildren?: Record<string, MirrorRecord>
  workspaces: Record<string, WorkspaceRecord>
  /** Mirror keys hidden by the test-only manifest; used to restore on unhide. */
  testHidden: string[]
}

interface PendingUser {
  readonly message: unknown
  localSeq: number
}

/** Structural view of the optional Agent-preset registry on the local host. */
interface LocalPresetRegistry {
  readonly defaultId?: string
  list?(): Promise<readonly {
    readonly id: string
    readonly name?: string
    readonly description?: string
    readonly broken?: string
  }[]>
}

interface MirrorRuntime {
  readonly record: MirrorRecord
  readonly agent: MirrorAgent
  readonly session: Session
  timer: NodeJS.Timeout | undefined
  stream: AbortController | undefined
  assistant: AbortController | undefined
  remoteToLocalSeq: Map<number, number>
  pendingAssistantEnds: Map<number, RemoteAssistantFrame>
  assistantAttempt: { attemptId: string; revision: number; turn: number; step: number; index: number; ended: boolean; settled: boolean; emitted: boolean } | undefined
  durableAssistantSteps: Set<string>
  latestTurn: number
  /** DSH can repair an open local tail before the remote turn has ended. */
  repairedTail: boolean
  stepOffset: number
  awaitingTurn: number | null
  awaitingStarted: boolean
  applyingRemote: boolean
  running: boolean
  stopped: boolean
  lastError: string | null
  pendingUsers: PendingUser[]
  waiters: Array<() => void>
}

type ReasoningEffort = NonNullable<ModelSelection['reasoningEffort']>

interface MirrorModelSelection {
  provider: string
  model: string
  reasoningEffort?: string
}

interface MirrorAgent {
  readonly id: SessionId
  readonly session: Session
  readonly options: MirrorModelSelection
  readonly model: {
    current(): MirrorModelSelection | undefined
    select(selection: MirrorModelSelection): void
  }
  readonly ctx: Context
  readonly inbox: MirrorInbox
  readonly status: 'idle' | 'running'
  cancel(cause?: unknown): void
  whenIdle(): Promise<void>
  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T>
  send(message: unknown, target?: unknown, wakeup?: boolean): void
  followup(message: unknown): void
  steer(message: unknown): void
  inject(message: unknown): void
}

/** In-flight promotion state for a native draft, retained across a failed retry. */
interface PromotionState {
  readonly hostId: string
  readonly remoteWorkspaceId: string
  remoteSessionId?: string
  mirrorLocalId?: string
  readonly sentMessageIds: Set<string>
}

/** A locally-created blank Session whose remote counterpart is created on the first prompt. */
interface PendingBlankSession {
  readonly hostId: string
  readonly localSessionId: string
  readonly localWorkspaceId: string
  readonly remoteWorkspaceId: string
  readonly remoteRoot: string
  readonly anchor: string
  readonly workspace: Workspace
  readonly session: Session
  agent: LazyRemoteMirrorAgent
  remoteSessionId?: string
  delegate?: RemoteMirrorAgent
  materializing?: Promise<RemoteMirrorAgent>
}

interface MirrorInbox {
  readonly 'next-turn': unknown[]
  readonly 'next-step': unknown[]
  readonly nextTurn: unknown[]
  readonly nextStep: unknown[]
  readonly hasPending: boolean
  remove(id: unknown): boolean
  replace(id: unknown, message: unknown): boolean
  splice(target: string, start: number, deleteCount: number, inserted: unknown[]): unknown[]
  clear(): void
}

function messageIdentity(message: unknown): unknown {
  return typeof message === 'object' && message !== null ? (message as { id?: unknown }).id : undefined
}

function createMirrorInbox(session: Session): MirrorInbox {
  const nextTurn: unknown[] = []
  const nextStep: unknown[] = []
  const locate = (id: unknown): { target: 'next-turn' | 'next-step'; index: number } | undefined => {
    for (const target of ['next-turn', 'next-step'] as const) {
      const list = target === 'next-turn' ? nextTurn : nextStep
      const index = list.findIndex(message => messageIdentity(message) === id)
      if (index >= 0) return { target, index }
    }
    return undefined
  }
  const append = (target: 'next-turn' | 'next-step', start: number, inserted: unknown[], removedCount = 0): void => {
    try {
      ;(session as unknown as { append(type: string, data: unknown): unknown }).append('agent/inbox/spliced', {
        target,
        start,
        ...removedCount === 0 ? {} : { removedCount },
        inserted,
      })
    } catch {
      // The local Session may be disposing; the in-memory queue remains usable.
    }
  }
  const inbox: MirrorInbox = {
    'next-turn': nextTurn,
    'next-step': nextStep,
    nextTurn,
    nextStep,
    get hasPending() { return nextTurn.length > 0 || nextStep.length > 0 },
    remove(id) {
      const found = locate(id)
      if (found === undefined) return false
      const list = found.target === 'next-turn' ? nextTurn : nextStep
      list.splice(found.index, 1)
      append(found.target, found.index, [], 1)
      return true
    },
    replace(id, message) {
      const found = locate(id)
      if (found === undefined) return false
      const list = found.target === 'next-turn' ? nextTurn : nextStep
      list.splice(found.index, 1, message)
      append(found.target, found.index, [message], 1)
      return true
    },
    splice(target, start, deleteCount, inserted) {
      const list = target === 'next-turn' ? nextTurn : nextStep
      const removed = list.splice(start, deleteCount, ...inserted)
      append(target === 'next-turn' ? 'next-turn' : 'next-step', start, inserted, removed.length)
      return removed
    },
    clear() {
      if (nextStep.length > 0) {
        const count = nextStep.length
        nextStep.length = 0
        append('next-step', 0, [], count)
      }
      if (nextTurn.length > 0) {
        const count = nextTurn.length
        nextTurn.length = 0
        append('next-turn', 0, [], count)
      }
    },
  }
  return inbox
}

/** One custom Agent façade backed by the remote agent's session. */
class RemoteMirrorAgent implements MirrorAgent {
  readonly id: SessionId
  readonly session: Session
  readonly options: MirrorAgent['options']
  readonly scope: Scope
  readonly ctx: Context
  readonly inbox: MirrorInbox
  #runtime: MirrorRuntime
  #mirror: RemoteMirrorService

  constructor(mirror: RemoteMirrorService, runtime: MirrorRuntime, ctx: Context, options: MirrorAgent['options']) {
    this.#mirror = mirror
    this.#runtime = runtime
    this.id = runtime.session.id
    this.session = runtime.session
    this.scope = createScope(ctx, this)
    this.ctx = this.scope.ctx
    this.options = options
    this.inbox = createMirrorInbox(runtime.session)
  }

  // Record choices in the mirror log so the existing bridge forwards them to the remote.
  readonly model = {
    current: (): MirrorModelSelection | undefined => this.#mirror.selectionFor(this.#runtime),
    select: (selection: MirrorModelSelection): void => {
      const previous = this.#mirror.selectionFor(this.#runtime, false)
      if (previous?.provider === selection.provider && previous.model === selection.model
        && previous.reasoningEffort === selection.reasoningEffort) return
      this.session.append('model/selection', {
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort as ReasoningEffort },
      })
    },
  }

  get status(): 'idle' | 'running' {
    return this.#runtime.running ? 'running' : 'idle'
  }

  cancel(): void {
    this.inbox.clear()
    this.#mirror.cancel(this.#runtime)
  }

  whenIdle(): Promise<void> {
    if (!this.#runtime.running) return Promise.resolve()
    return new Promise(resolve => { this.#runtime.waiters.push(resolve) })
  }

  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return task(new AbortController().signal)
  }

  send(message: unknown, _target?: unknown, wakeup = false): void {
    if (wakeup || this.#runtime.running) this.followup(message)
    else this.#mirror.prompt(this.#runtime, message, 'queue')
  }

  followup(message: unknown): void {
    if (this.#runtime.running) {
      this.inbox.splice('next-turn', this.inbox.nextTurn.length, 0, [message])
      return
    }
    this.#mirror.prompt(this.#runtime, message, 'queue')
  }

  steer(message: unknown): void {
    this.#mirror.prompt(this.#runtime, message, 'steer')
  }

  inject(): void {
    // Remote context injection is not part of the mirror protocol yet.
  }
}

/** A blank local Agent that creates its remote Session on the first prompt. */
class LazyRemoteMirrorAgent implements MirrorAgent {
  readonly id: SessionId
  readonly session: Session
  readonly options: MirrorModelSelection
  readonly scope: Scope
  readonly ctx: Context
  readonly inbox: MirrorInbox
  #mirror: RemoteMirrorService
  #pending: PendingBlankSession
  #delegate: RemoteMirrorAgent | undefined
  #materializing: Promise<RemoteMirrorAgent> | undefined

  constructor(mirror: RemoteMirrorService, pending: PendingBlankSession, ctx: Context, options: MirrorModelSelection) {
    this.#mirror = mirror
    this.#pending = pending
    this.id = pending.session.id
    this.session = pending.session
    this.options = options
    this.scope = createScope(ctx, this)
    this.ctx = this.scope.ctx
    this.inbox = createMirrorInbox(pending.session)
    this.#delegate = pending.delegate
  }

  /** The preset is selected by the native blank-session surface, not here. */
  readonly model = {
    current: (): MirrorModelSelection | undefined => this.#mirror.selectionForBlank(this.session),
    select: (selection: MirrorModelSelection): void => {
      const previous = this.#mirror.selectionForBlank(this.session)
      if (previous?.provider === selection.provider && previous.model === selection.model
        && previous.reasoningEffort === selection.reasoningEffort) return
      this.session.append('model/selection', {
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort as ReasoningEffort },
      })
    },
  }

  get status(): 'idle' | 'running' {
    return this.#delegate?.status ?? 'idle'
  }

  cancel(): void {
    if (this.#delegate !== undefined) {
      this.#delegate.cancel()
      return
    }
    this.inbox.clear()
  }

  whenIdle(): Promise<void> {
    return this.#delegate?.whenIdle() ?? Promise.resolve()
  }

  runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.#delegate !== undefined) return this.#delegate.runMaintenance(task)
    return task(new AbortController().signal)
  }

  send(message: unknown, target?: unknown, wakeup = false): void {
    void this.#deliver('send', message, target, wakeup).catch(error => {
      this.#mirror.reportBlankFailure(this, error)
    })
  }

  followup(message: unknown): void {
    void this.#deliver('followup', message).catch(error => {
      this.#mirror.reportBlankFailure(this, error)
    })
  }

  steer(message: unknown): void {
    void this.#deliver('steer', message).catch(error => {
      this.#mirror.reportBlankFailure(this, error)
    })
  }

  inject(): void {}

  async #deliver(kind: 'send' | 'followup' | 'steer', message: unknown, target?: unknown, wakeup = false): Promise<void> {
    const delegate = await this.#ensure()
    if (kind === 'send') delegate.send(message, target, wakeup)
    else if (kind === 'followup') delegate.followup(message)
    else delegate.steer(message)
  }

  async #ensure(): Promise<RemoteMirrorAgent> {
    if (this.#delegate !== undefined) return this.#delegate
    if (this.#materializing !== undefined) return this.#materializing
    const operation = this.#mirror.materializeBlank(this.#pending)
    this.#materializing = operation
    try {
      const delegate = await operation
      this.#delegate = delegate
      this.#pending.delegate = delegate
      return delegate
    } finally {
      if (this.#materializing === operation) this.#materializing = undefined
    }
  }
}

/** Mirror remote sessions into local Sessions and custom Agents. */
export class RemoteMirrorService {
  get #sessions(): Context['sessions'] {
    const value = this.#ctx.get('sessions')
    if (value === undefined) throw new Error('dsh-remote-local: sessions service is unavailable')
    return value
  }

  get #workspaceRegistry(): Context['workspaceRegistry'] {
    const value = this.#ctx.get('workspaceRegistry')
    if (value === undefined) throw new Error('dsh-remote-local: workspaceRegistry service is unavailable')
    return value
  }

  get #agents(): Context['agents'] {
    const value = this.#ctx.get('agents')
    if (value === undefined) throw new Error('dsh-remote-local: agents service is unavailable')
    return value
  }

  #ctx: Context
  readonly #mirrorSessions: MirrorSessions
  #hosts: RemoteHostsService
  #config: ResolvedConfig
  #state: MirrorState = { version: MIRROR_VERSION, sessions: {}, workspaces: {}, testHidden: [] }
  #testVisibility: TestVisibility = { hiddenPaths: [], hiddenWorkspaceIds: [] }
  #runtimes = new Map<string, MirrorRuntime>()
  #pendingApprovals = new Map<string, RemoteApprovalRequest[]>()
  #approvingApprovals = new Set<string>()
  #visibleSessions = new Map<string, number>()
  #registrations = new Map<string, () => Promise<void>>()
  #approvalStreams = new Map<string, AbortController>()
  #mirrorsInFlight = new Map<string, Promise<MirrorRecord | undefined>>()
  #pendingBlanks = new Map<string, PendingBlankSession>()
  #pendingDisposedOff: (() => void) | undefined
  #openSessions: Array<{ localSessionId: string; sourceSessionId?: string; expiresAt: number }> = []
  #promotions = new Map<string, PromotionState>()
  #blankInFlight = new Map<string, Promise<{ localSessionId: string }>>()
  #syncing = false
  #saveQueue: Promise<void> = Promise.resolve()
  #timer: NodeJS.Timeout | undefined
  #workspaceOff: Array<() => void> = []
  #internalWorkspaceDeletes = new Set<string>()
  #pendingWorkspaceDeletion: string | undefined
  #selectionOff: (() => void) | undefined
  #disposed = false

  constructor(ctx: Context, hosts: RemoteHostsService, config: ResolvedConfig) {
    this.#ctx = ctx
    this.#mirrorSessions = new MirrorSessions(ctx)
    this.#hosts = hosts
    this.#config = config
  }

  /** Load mappings and begin periodic discovery. */
  async start(): Promise<void> {
    const loaded = this.#load()
    this.#workspaceOff.push(this.#ctx.on('domain/changed', change => {
      if (change.domain !== 'workspace') return
      if (change.table === '' && change.operation === 'put') {
        const pending = (change.value as { pendingMutation?: { operation?: string; workspaceId?: string } }).pendingMutation
        this.#pendingWorkspaceDeletion = pending?.operation === 'delete' ? pending.workspaceId : undefined
        return
      }
      if (change.table !== 'workspaces' || change.operation !== 'deleted') return
      if (this.#internalWorkspaceDeletes.has(change.key)) return
      for (const record of Object.values(this.#state.workspaces)) {
        if (record.localWorkspaceId !== change.key) continue
        void this.#retireWorkspace(record).catch(error => {
          this.#ctx.logger.warn('dsh-remote-local: could not persist workspace removal: %s', String(error))
        })
      }
    }))
    // The registry can already be midway through a delete when this plugin
    // starts. Its durable pending marker distinguishes that transient cache
    // miss from a workspace removed while the plugin was stopped.
    const workspaceState = this.#ctx.get('storageDomain')?.get('workspace')?.global.get() as WorkspaceDomainState | undefined
    const pending = workspaceState?.pendingMutation
    this.#pendingWorkspaceDeletion = pending?.operation === 'delete' ? pending.workspaceId : undefined
    this.#workspaceOff.push(this.#ctx.on('dsh-remote/workspace-added', (hostId, workspace) =>
      this.#restoreWorkspace(hostId, workspace)))
    const offCreated = this.#ctx.on('agent/created' as never, (async ({ agent }: {
      agent: { id: SessionId; session: Session; ctx: Context }
    }) => {
      // A resume must wait for persisted ownership before native queued work can be released.
      await loaded
      const mirrored = Object.values(this.#state.sessions).some(record => record.localSessionId === agent.id)
      const pendingBlank = this.#pendingBlanks.has(agent.id)
      if ((mirrored || pendingBlank) && !(agent instanceof RemoteMirrorAgent) && !(agent instanceof LazyRemoteMirrorAgent)) {
        throw new Error('Remote mirror is reconnecting; wait for the remote host before reopening this session.')
      }
    }) as never, { global: true, prepend: true } as never)
    const offDisposed = this.#ctx.on('agent/disposed', ({ agent }) => {
      const abandoned = this.#promotions.get(String(agent.id))
      this.#promotions.delete(String(agent.id))
      if (abandoned !== undefined) void this.#archiveAbandonedPromotion(abandoned)
      if (this.#disposed || !this.#pendingBlanks.has(String(agent.id))) return
      const pending = this.#pendingBlanks.get(String(agent.id))
      const hasMirror = pending !== undefined
        && (this.#runtimes.has(pending.localSessionId) || this.#registrations.has(pending.localSessionId))
      this.#pendingBlanks.delete(String(agent.id))
      this.#registrations.delete(String(agent.id))
      if (pending?.remoteSessionId !== undefined && !hasMirror) {
        void this.#archiveRemoteSession(pending.hostId, pending.remoteSessionId)
      }
    }, { global: true })
    const offPreStep = this.#ctx.on('agent/pre-step', async (payload, next) => {
      const agent = payload.agent
      if (agent instanceof RemoteMirrorAgent || agent instanceof LazyRemoteMirrorAgent) return next()
      if (agent.session.header.parentSession !== undefined) return next()
      const retry = this.#promotions.has(String(agent.id))
      if (!retry && (payload.turn !== 1 || payload.step !== 1)) return next()
      const userMessages = payload.messages.filter(isUserPromptMessage)
      if (userMessages.length === 0) {
        if (retry) throw new Error('remote promotion retry has no user prompt')
        return next()
      }
      try {
        await loaded
        const target = this.#mirroredWorkspaceFor(agent.session)
        if (target === undefined) {
          if (retry) throw new Error('remote promotion target disappeared')
          return next()
        }
        await this.#promoteNativeDraft(agent, userMessages, target, payload.signal)
        return { kind: 'reject' as const }
      } catch (error) {
        this.#ctx.logger.warn('dsh-remote-local: could not promote native draft %s: %s', agent.id, String(error))
        throw error
      }
    }, { global: true })
    const offSelection = this.#ctx.on('session/event' as never, ((session: Session, event: SessionEvent) => {
      this.#onLocalSessionEvent(session, event)
    }) as never, { global: true } as never)
    this.#selectionOff = () => { offSelection(); offCreated(); offDisposed(); offPreStep() }
    await loaded
    if (this.#disposed) return
    await this.#archiveRemovedSessions()
    if (!this.#config.mirrorSessions) return
    // Catalog reconciliation is much less urgent than event delivery.
    this.#timer = setInterval(() => { void this.sync() }, Math.max(5_000, this.#config.mirrorPollMs * 4))
    await this.sync()
  }

  /** Stop mirrors and timers. */
  async dispose(): Promise<void> {
    this.#disposed = true
    if (this.#timer !== undefined) clearInterval(this.#timer)
    for (const off of this.#workspaceOff.splice(0)) off()
    this.#selectionOff?.()
    this.#selectionOff = undefined
    this.#openSessions = []
    const unfinishedPromotions = [...this.#promotions.entries()]
    this.#promotions.clear()
    for (const [sessionId, promotion] of unfinishedPromotions) {
      await this.#archive(sessionId as SessionId)
      await this.#archiveAbandonedPromotion(promotion)
    }
    for (const runtime of this.#runtimes.values()) {
      runtime.stopped = true
      if (runtime.timer !== undefined) clearTimeout(runtime.timer)
      runtime.stream?.abort()
      runtime.assistant?.abort()
    }
    for (const dispose of this.#registrations.values()) {
      try { await dispose() } catch (error) {
        this.#ctx.logger.warn('dsh-remote-local: agent cleanup failed: %s', String(error))
      }
    }
    this.#registrations.clear()
    for (const controller of this.#approvalStreams.values()) controller.abort()
    this.#approvalStreams.clear()
    this.#runtimes.clear()
    const pendingBlanks = [...this.#pendingBlanks.values()]
    this.#pendingBlanks.clear()
    for (const pending of pendingBlanks) {
      await this.#archive(pending.localSessionId as SessionId)
      if (pending.remoteSessionId !== undefined
        && !this.#runtimes.has(pending.localSessionId)
        && !this.#registrations.has(pending.localSessionId)) {
        await this.#archiveRemoteSession(pending.hostId, pending.remoteSessionId)
      }
    }
    try { await this.#mirrorSessions.dispose() } finally { await this.#save() }
  }

  /** Reconcile connected hosts with the local workspace/session catalog. */
  async sync(): Promise<void> {
    if (this.#disposed || this.#syncing) return
    this.#syncing = true
    try {
      this.#testVisibility = await loadTestVisibility(this.#config.stateDir)
      for (const host of this.#hosts.list()) {
        if (host.phase !== 'connected') continue
        try {
          await this.#syncHost(host)
        } catch (error) {
          this.#ctx.logger.warn('dsh-remote-local: mirror sync for %s failed: %s', host.id, String(error))
        }
      }
    } finally {
      this.#syncing = false
    }
  }

  /** Resolve a local workspace anchor to its remote filesystem context. */
  remoteFileContext(workspaceRoot: string): { hostId: string; remoteRoot: string; anchor: string } | undefined {
    const root = canonicalPath(workspaceRoot)
    for (const record of Object.values(this.#state.workspaces)) {
      if (record.remoteRoot === undefined || this.#workspaceRemoved(record)) continue
      const anchor = canonicalPath(record.anchor)
      if (root === anchor || root.startsWith(`${anchor}/`)) {
        return { hostId: record.hostId, remoteRoot: record.remoteRoot, anchor }
      }
    }
    return undefined
  }

  /** Record the local Session a client currently shows, refreshing its freshness window. */
  reportVisibleSession(sessionId: string | undefined): void {
    const now = Date.now()
    for (const [id, at] of this.#visibleSessions) {
      if (now - at > VISIBLE_SESSION_TTL_MS) this.#visibleSessions.delete(id)
    }
    if (sessionId === undefined) return
    this.#visibleSessions.set(sessionId, now)
    const runtime = [...this.#runtimes.values()].find(item => item.record.localSessionId === sessionId)
    if (runtime !== undefined) this.#flushPendingApprovals(runtime.record)
  }

  /** Whether a connected client reported this Session visible within the freshness window. */
  isSessionVisible(sessionId: string): boolean {
    const at = this.#visibleSessions.get(sessionId)
    return at !== undefined && Date.now() - at <= VISIBLE_SESSION_TTL_MS
  }

  /** Consume one mirror Session that should be revealed after promotion. */
  takeOpenSession(): { localSessionId?: string; sourceSessionId?: string } {
    const now = Date.now()
    while (this.#openSessions.length > 0 && (this.#openSessions[0]?.expiresAt ?? 0) <= now) this.#openSessions.shift()
    const claim = this.#openSessions.shift()
    return claim === undefined
      ? {}
      : { localSessionId: claim.localSessionId, ...claim.sourceSessionId === undefined ? {} : { sourceSessionId: claim.sourceSessionId } }
  }

  /** Consume only the mirror id, retained for small unit tests. */
  takeOpenSessionId(): string | undefined {
    return this.takeOpenSession().localSessionId
  }

  #queueOpenSession(localSessionId: string, sourceSessionId: string): void {
    const now = Date.now()
    this.#openSessions = this.#openSessions.filter(claim => claim.expiresAt > now)
    this.#openSessions.push({ localSessionId, sourceSessionId, expiresAt: now + 60_000 })
    if (this.#openSessions.length > 8) this.#openSessions.splice(0, this.#openSessions.length - 8)
  }

  /** Local workspace ids that represent remote workspaces. */
  localWorkspaceIds(): string[] {
    return this.mirroredWorkspaces().map(workspace => workspace.id)
  }

  /** Active mirrored workspaces with the titles shown in the local sidebar. */
  mirroredWorkspaces(): Array<{ id: string; hostId: string; title: string }> {
    return Object.values(this.#state.workspaces)
      .filter(workspace => workspace.localWorkspaceId !== undefined && !this.#workspaceRemoved(workspace))
      .map(workspace => ({ id: workspace.localWorkspaceId!, hostId: workspace.hostId, title: workspace.title }))
  }

  /** Whether the test-only manifest excludes this remote workspace from UI listings. */
  isTestHidden(remoteWorkspaceId: string, remotePath: string): boolean {
    return isTestHidden(remotePath, remoteWorkspaceId, this.#testVisibility)
  }

  /** Find the local mirror workspace for one remote workspace. */
  localWorkspaceId(hostId: string, remoteWorkspaceId: string): string | undefined {
    const record = this.#state.workspaces[key(hostId, remoteWorkspaceId)]
    return record === undefined || this.#workspaceRemoved(record) ? undefined : record.localWorkspaceId
  }

  /** A removed local workspace can only be resumed through an explicit add. */
  isWorkspaceRemoved(hostId: string, remoteWorkspaceId?: string, remoteRoot?: string): boolean {
    return Object.values(this.#state.workspaces).some(record => record.hostId === hostId
      && (remoteWorkspaceId !== undefined && record.remoteWorkspaceId === remoteWorkspaceId
        || remoteRoot !== undefined && record.remoteRoot === remoteRoot)
      && this.#workspaceRemoved(record))
  }

  /**
   * Whether a remote session belongs to a workspace that was removed locally.
   * Sessions may run in a subdirectory of their workspace, so cwd is matched by
   * path prefix rather than only by exact workspace root.
   */
  isSessionWorkspaceRemoved(hostId: string, remoteWorkspaceId?: string | null, cwd?: string | null): boolean {
    if (remoteWorkspaceId !== undefined && remoteWorkspaceId !== null
      && this.isWorkspaceRemoved(hostId, remoteWorkspaceId)) return true
    if (cwd === undefined || cwd === null) return false
    return Object.values(this.#state.workspaces).some(record => {
      if (record.hostId !== hostId || record.remoteRoot === undefined || !this.#workspaceRemoved(record)) return false
      const root = record.remoteRoot.endsWith('/') ? record.remoteRoot : `${record.remoteRoot}/`
      return cwd === record.remoteRoot || cwd.startsWith(root)
    })
  }

  #anchorRemoved(hostId: string, anchor: string): boolean {
    return Object.values(this.#state.workspaces).some(record =>
      record.hostId === hostId && record.anchor === anchor && this.#workspaceRemoved(record))
  }

  #workspaceRemoved(record: WorkspaceRecord): boolean {
    if (record.removed) return true
    // A deletion can happen while the plugin is offline. Never recreate that row
    // merely because the next remote catalog still contains its workspace.
    if (record.localWorkspaceId !== undefined
      && record.localWorkspaceId !== this.#pendingWorkspaceDeletion
      && this.#workspaceRegistry.get(record.localWorkspaceId as WorkspaceId) === undefined) {
      void this.#retireWorkspace(record).catch(error => {
        this.#ctx.logger.warn('dsh-remote-local: could not persist workspace removal: %s', String(error))
      })
      return true
    }
    return false
  }

  async #retireWorkspace(record: WorkspaceRecord): Promise<void> {
    record.removed = true
    const persistence = this.#save()
    // Stop locally before awaiting persistence. Do not archive with stopActivity:
    // that path invokes the mirror Agent's cancel and would stop the remote loop.
    const disposals: Array<Promise<unknown>> = []
    for (const [id, runtime] of this.#runtimes) {
      if (runtime.record.hostId !== record.hostId || runtime.record.anchor !== record.anchor) continue
      runtime.stopped = true
      if (runtime.timer !== undefined) clearTimeout(runtime.timer)
      runtime.stream?.abort()
      runtime.assistant?.abort()
      this.#setRunning(runtime, false)
      this.#runtimes.delete(id)
      const dispose = this.#registrations.get(id)
      this.#registrations.delete(id)
      if (dispose !== undefined) disposals.push(Promise.resolve().then(dispose))
    }
    let pendingChanged = false
    for (const [id, pending] of this.#pendingBlanks) {
      if (pending.hostId !== record.hostId || pending.anchor !== record.anchor) continue
      const dispose = this.#registrations.get(id)
      this.#registrations.delete(id)
      this.#pendingBlanks.delete(id)
      pendingChanged = true
      if (dispose !== undefined) disposals.push(Promise.resolve().then(dispose))
    }
    await Promise.all([persistence, ...disposals])
    if (pendingChanged) await this.#save()
    // Keep the local history but hide its rows from the sidebar. The workspace
    // row is already gone, so leaving these sessions active makes the browser
    // group them under the synthetic "ungrouped" bucket. Archive only after
    // the mirror agents are detached: stopActivity must not reach the remote.
    for (const session of Object.values(this.#state.sessions)) {
      if (session.hostId !== record.hostId || session.anchor !== record.anchor) continue
      await this.#archive(session.localSessionId as SessionId)
    }
  }

  async #restoreWorkspace(hostId: string, remote: RemoteWorkspace): Promise<void> {
    const ref = key(hostId, remote.workspaceId)
    const match = this.#state.workspaces[ref] ?? Object.values(this.#state.workspaces).find(record =>
      record.hostId === hostId && record.remoteRoot === remote.path
      && (record.remoteWorkspaceId === null || this.#workspaceRemoved(record)))
    if (match === undefined || !this.#workspaceRemoved(match)) return
    // Explicit add may register a cwd or replace a remote workspace id. Keep its
    // anchor and local Session ids, rather than duplicating history.
    const oldRef = Object.entries(this.#state.workspaces).find(([, record]) => record === match)?.[0]
    if (oldRef !== undefined && oldRef !== ref) delete this.#state.workspaces[oldRef]
    this.#state.workspaces[ref] = {
      ...match, remoteWorkspaceId: remote.workspaceId, remoteRoot: remote.path,
      localWorkspaceId: undefined, removed: false,
    }
    for (const [sessionRef, session] of Object.entries(this.#state.sessions)) {
      if (session.hostId === hostId && session.anchor === match.anchor) {
        this.#state.sessions[sessionRef] = { ...session, remoteWorkspaceId: remote.workspaceId }
        try {
          await this.#workspaceRegistry.unarchiveSession(session.localSessionId as SessionId)
        } catch {
          // The local Session may no longer exist; the next sync will skip it.
        }
      }
    }
    await this.#save()
    const host = this.#hosts.list().find(item => item.id === hostId && item.phase === 'connected')
    if (host !== undefined) await this.#ensureWorkspace(host, remote)
    await this.sync()
  }

  async #deleteLocalWorkspace(record: WorkspaceRecord): Promise<void> {
    const id = record.localWorkspaceId
    if (id === undefined) return
    this.#internalWorkspaceDeletes.add(id)
    try {
      await this.#workspaceRegistry.delete(id as WorkspaceId)
      record.localWorkspaceId = undefined
    } finally {
      this.#internalWorkspaceDeletes.delete(id)
    }
  }

  /** Find the local mirror for one remote session. */
  localSessionId(hostId: string, remoteSessionId: string): string | undefined {
    return this.#state.sessions[key(hostId, remoteSessionId)]?.localSessionId
  }

  /** Create a mirror on demand and return its local session id. */
  async ensureRemoteSession(hostId: string, remoteSessionId: string): Promise<string | undefined> {
    const host = this.#hosts.list().find(item => item.id === hostId)
    if (host === undefined || host.phase !== 'connected') return undefined
    const mapped = this.#state.sessions[key(hostId, remoteSessionId)]
    if (mapped !== undefined && this.#anchorRemoved(hostId, mapped.anchor)) return undefined
    const existing = this.localSessionId(hostId, remoteSessionId)
    if (existing !== undefined && this.#sessions.get(existing as SessionId) !== undefined) return existing
    const workspaces = await this.#hosts.workspaces(hostId)
    for (const workspace of workspaces) {
      if (isTestHidden(workspace.path, workspace.workspaceId, this.#testVisibility)) continue
      const sessions = await this.#hosts.sessions(hostId, workspace.workspaceId, true)
      const summary = sessions.sessions.find(item => item.sessionId === remoteSessionId)
      if (summary === undefined) continue
      const localWorkspace = await this.#ensureWorkspace(host, workspace)
      if (localWorkspace === undefined) return undefined
      const record = await this.#ensureMirror(host, summary, {
        workspace: localWorkspace,
        anchor: this.#anchorFor(localWorkspace),
      })
      return record?.localSessionId
    }
    const all = await this.#hosts.sessions(hostId, undefined, true)
    const summary = all.sessions.find(item => item.sessionId === remoteSessionId)
    if (summary === undefined) return undefined
    if (this.isSessionWorkspaceRemoved(hostId, summary.workspaceId, summary.cwd)) return undefined
    if (summary.cwd !== null && isTestHidden(summary.cwd, '', this.#testVisibility)) return undefined
    if (summary.origin === 'subagent' && summary.parentSession !== undefined) {
      // Children are only reachable through their mirrored parent's catalog.
      const parent = this.#state.sessions[key(hostId, summary.parentSession)]
      if (parent === undefined) return undefined
      return (await this.#ensureMirror(host, summary, { anchor: parent.anchor }, parent.localSessionId))?.localSessionId
    }
    // The global list can be newer than the per-workspace response above.
    // Never attach a known workspace's session to a synthetic second owner.
    if (summary.workspaceId !== null) {
      const owner = workspaces.find(item => item.workspaceId === summary.workspaceId)
      if (!owner || isTestHidden(owner.path, owner.workspaceId, this.#testVisibility)) return undefined
      const workspace = await this.#ensureWorkspace(host, owner)
      if (!workspace) return undefined
      return (await this.#ensureMirror(host, summary, { workspace, anchor: this.#anchorFor(workspace) }))?.localSessionId
    }
    const localWorkspace = await this.#ensureUngroupedWorkspace(host, summary.cwd ?? 'ungrouped')
    if (localWorkspace === undefined) return undefined
    return (await this.#ensureMirror(host, summary, {
      workspace: localWorkspace.workspace,
      anchor: localWorkspace.anchor,
    }))?.localSessionId
  }

  #detached(runtime: MirrorRuntime): boolean {
    return this.#disposed || this.#runtimes.get(runtime.record.localSessionId) !== runtime
      || this.#anchorRemoved(runtime.record.hostId, runtime.record.anchor)
  }

  /** Route one prompt from the local Agent façade to the remote session. */
  prompt(runtime: MirrorRuntime, message: unknown, mode: PromptDeliveryMode): void {
    if (this.#detached(runtime)) return
    if (promptParts(message).length === 0) return
    void this.#sendPrompt(runtime, message, mode).catch(error => {
      this.#reportPromptError(runtime, error)
    })
  }

  /** Awaitable prompt used by promotion, which must not archive before acceptance. */
  async #sendPrompt(runtime: MirrorRuntime, message: unknown, mode: PromptDeliveryMode): Promise<void> {
    if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
    if (promptParts(message).length === 0) throw new Error('prompt has no content')
    const pending: PendingUser = { message, localSeq: -1 }
    runtime.pendingUsers.push(pending)
    if (!runtime.running) {
      runtime.awaitingTurn = runtime.latestTurn + 1
      runtime.awaitingStarted = false
    } else {
      runtime.awaitingStarted = true
    }
    this.#setRunning(runtime, true)
    if (runtime.stopped || runtime.timer === undefined) {
      runtime.stopped = false
      runtime.lastError = null
      this.#schedule(runtime)
    }
    const selection = this.selectionFor(runtime)
    if (selection !== undefined) Object.assign(runtime.agent.options, selection)
    try {
      const { text, content } = await this.#promptContent(message)
      if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
      await this.#hosts.promptSession(
        runtime.record.hostId,
        runtime.record.remoteSessionId,
        text,
        mode,
        selection,
        content,
      )
      if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
      // The event stream can beat the HTTP acknowledgement. In that case
      // the user message is already committed with the local request id.
      if (!runtime.pendingUsers.includes(pending)) return
      const before = (runtime.session as unknown as { seq: number }).seq
      try {
        runtime.session.append('user/message', messageData(message) as never, { surfaceOp: 'append' } as never)
        pending.localSeq = (runtime.session as unknown as { seq: number }).seq > before
          ? (runtime.session as unknown as { seq: number }).seq - 1
          : -1
      } catch (error) {
        this.#ctx.logger.warn('dsh-remote-local: could not append accepted user message: %s', String(error))
      }
    } catch (error) {
      const index = runtime.pendingUsers.indexOf(pending)
      if (index < 0 && !this.#detached(runtime)) return
      runtime.lastError = error instanceof Error ? error.message : String(error)
      if (index >= 0) runtime.pendingUsers.splice(index, 1)
      this.#setRunning(runtime, false)
      throw error
    }
  }

  #reportPromptError(runtime: MirrorRuntime, error: unknown): void {
    runtime.lastError = error instanceof Error ? error.message : String(error)
    this.#ctx.logger.warn('dsh-remote-local: remote prompt failed: %s', runtime.lastError)
    try {
      const emit = this.#ctx.emit as unknown as (name: string, payload: unknown) => void
      emit.call(this.#ctx, 'agent/error', {
        agent: runtime.agent,
        error: error instanceof Error ? error : new Error(String(error)),
      })
    } catch (emitError) {
      this.#ctx.logger.warn('dsh-remote-local: prompt error notification failed: %s', String(emitError))
    }
  }

  async #promptContent(message: unknown): Promise<{ text: string; content: PromptContentPart[] }> {
    const content: PromptContentPart[] = []
    for (const part of promptParts(message)) {
      if (part.type === 'text') {
        content.push({ type: 'text', text: part.text })
        continue
      }
      const attachments = this.#ctx.get('attachments') as unknown as {
        readImage(ref: unknown): Promise<{
          data: Uint8Array
          mediaType?: unknown
          ref?: { mediaType?: unknown; name?: unknown }
        }>
      } | undefined
      if (attachments === undefined) throw new Error('本地附件服务不可用')
      const stored = await attachments.readImage(part.attachment)
      const mediaType = typeof stored.mediaType === 'string'
        ? stored.mediaType
        : typeof stored.ref?.mediaType === 'string' ? stored.ref.mediaType : undefined
      if (mediaType === undefined) throw new Error('图片缺少 mediaType')
      const name = part.name ?? (typeof stored.ref?.name === 'string' ? stored.ref.name : undefined)
      content.push({
        type: 'image',
        data: Buffer.from(stored.data).toString('base64'),
        mediaType,
        ...name === undefined ? {} : { name },
      })
    }
    const text = content
      .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
      .map(part => part.text)
      .join('\n')
      .trim()
    if (content.length === 0) throw new Error('消息内容为空')
    return { text, content }
  }

  /** Route cancellation to the remote session only after the remote accepts it. */
  cancel(runtime: MirrorRuntime): void {
    if (this.#detached(runtime)) return
    void this.#hosts.cancelSession(runtime.record.hostId, runtime.record.remoteSessionId).then(() => {
      runtime.awaitingTurn = null
      runtime.awaitingStarted = false
      this.#setRunning(runtime, false)
    }).catch(error => {
      runtime.lastError = error instanceof Error ? error.message : String(error)
      this.#ctx.logger.warn('dsh-remote-local: remote cancel failed: %s', runtime.lastError)
      // Keep the local Agent running so the UI can offer Stop again.
      this.#setRunning(runtime, true)
    })
  }

  /**
   * Create a blank local Session for a mirrored workspace. The native
   * new-task surface owns its Agent preset selector; the remote Session is
   * created only when the first prompt arrives.
   */
  async startBlankSession(
    hostId: string,
    request: { localWorkspaceId?: string; workspaceId?: string; agentPreset?: string },
  ): Promise<{ localSessionId: string }> {
    const host = this.#hosts.list().find(item => item.id === hostId && item.phase === 'connected')
    if (host === undefined) throw new Error('remote host is not connected')
    const record = Object.values(this.#state.workspaces).find(workspace => {
      if (workspace.hostId !== hostId || this.#workspaceRemoved(workspace)) return false
      if (request.localWorkspaceId !== undefined) return workspace.localWorkspaceId === request.localWorkspaceId
      return request.workspaceId !== undefined && workspace.remoteWorkspaceId === request.workspaceId
    })
    if (record === undefined || record.localWorkspaceId === undefined || record.remoteWorkspaceId === null) {
      throw new Error('mirrored workspace is not available')
    }
    // A remote Session can only compose a preset its host supplies; the blank
    // records that choice so the native chip opens on what the Session runs.
    const requestedPreset = await this.#blankPreset(hostId, request.agentPreset)
    for (const pending of this.#pendingBlanks.values()) {
      if (pending.hostId !== hostId || pending.localWorkspaceId !== record.localWorkspaceId) continue
      if (pending.materializing !== undefined || pending.delegate !== undefined || pending.remoteSessionId !== undefined) continue
      if (requestedPreset !== undefined && this.#agentPresetFor(pending.session) !== requestedPreset) continue
      return { localSessionId: pending.localSessionId }
    }
    return singleFlight(
      this.#blankInFlight,
      `${hostId}:${record.localWorkspaceId}`,
      () => this.#createBlankSession(host, record, requestedPreset),
    )
  }

  async #createBlankSession(
    host: HostView,
    record: WorkspaceRecord,
    requestedPreset: string | undefined,
  ): Promise<{ localSessionId: string }> {
    const localWorkspaceId = record.localWorkspaceId
    const remoteWorkspaceId = record.remoteWorkspaceId
    if (localWorkspaceId === undefined || remoteWorkspaceId === null) throw new Error('mirrored workspace is not available')
    const workspace = this.#workspaceRegistry.get(localWorkspaceId as WorkspaceId)
    if (workspace === undefined) throw new Error('mirrored workspace is not attached')
    await mkdir(record.anchor, { recursive: true })
    const localId = `session-${randomUUID()}`
    const session = await this.#mirrorSessions.create(localId as SessionId, {
      meta: {
        cwd: record.anchor,
        ...requestedPreset === undefined ? {} : { agentPreset: requestedPreset },
      },
    })
    await this.#attach(workspace, session.id)
    try {
      await this.#sessions.flush(session)
    } catch (error) {
      this.#ctx.logger.debug('dsh-remote-local: blank session flush failed: %s', String(error))
    }
    const options = this.#defaultSelection() ?? { provider: 'deepseek-official', model: 'deepseek-flash' }
    const pending = {
      hostId: host.id,
      localSessionId: localId,
      localWorkspaceId,
      remoteWorkspaceId,
      remoteRoot: record.remoteRoot ?? record.anchor,
      anchor: record.anchor,
      workspace,
      session,
    } as PendingBlankSession
    const agent = new LazyRemoteMirrorAgent(this, pending, this.#ctx, options)
    pending.agent = agent
    try {
      const detach = this.#agents.enter(agent as never)
      this.#registrations.set(localId, async () => { detach() })
      this.#pendingBlanks.set(localId, pending)
      await this.#save()
      return { localSessionId: localId }
    } catch (error) {
      const dispose = this.#registrations.get(localId)
      this.#registrations.delete(localId)
      this.#pendingBlanks.delete(localId)
      if (dispose !== undefined) {
        try {
          await dispose()
        } catch (disposeError) {
          this.#ctx.logger.debug('dsh-remote-local: blank rollback detach failed: %s', String(disposeError))
        }
      }
      await this.#archive(session.id)
      await this.#mirrorSessions.release(session)
      throw error
    }
  }

  /** Resolve the mirrored workspace containing a native draft Session. */
  #mirroredWorkspaceFor(session: Session): WorkspaceRecord | undefined {
    const cwd = session.header.cwd
    if (typeof cwd !== 'string') return undefined
    let root: string
    try {
      root = canonicalPath(cwd)
    } catch {
      return undefined
    }
    return Object.values(this.#state.workspaces).find(record => {
      if (record.remoteWorkspaceId === null || record.localWorkspaceId === undefined || this.#workspaceRemoved(record)) return false
      let anchor: string
      try {
        anchor = canonicalPath(record.anchor)
      } catch {
        return false
      }
      return root === anchor || root.startsWith(`${anchor}/`)
    })
  }

  /** Promote the first prompt of a native local draft into a fresh remote mirror. */
  async #promoteNativeDraft(
    agent: Pick<Agent, 'id' | 'session' | 'inbox'>,
    messages: readonly unknown[],
    target: WorkspaceRecord,
    signal: AbortSignal,
  ): Promise<void> {
    if (target.remoteWorkspaceId === null || target.localWorkspaceId === undefined) throw new Error('mirrored workspace is unavailable')
    const promotionKey = String(agent.id)
    let promotion = this.#promotions.get(promotionKey)
    if (promotion === undefined) {
      promotion = { hostId: target.hostId, remoteWorkspaceId: target.remoteWorkspaceId, sentMessageIds: new Set() }
      this.#promotions.set(promotionKey, promotion)
    } else if (promotion.hostId !== target.hostId || promotion.remoteWorkspaceId !== target.remoteWorkspaceId) {
      throw new Error('remote promotion target changed')
    }
    const host = this.#hosts.list().find(item => item.id === target.hostId && item.phase === 'connected')
    if (host === undefined) throw new Error('remote host is not connected')
    const workspace = this.#workspaceRegistry.get(target.localWorkspaceId as WorkspaceId)
    if (workspace === undefined) throw new Error('mirrored workspace is not attached')
    if (promotion.remoteSessionId === undefined) {
      const preset = await this.#forwardablePreset(target.hostId, this.#agentPresetFor(agent.session))
      const created = await this.#hosts.createSession(target.hostId, {
        workspaceId: target.remoteWorkspaceId,
        ...preset === undefined ? {} : { agentPreset: preset },
      })
      if (preset !== undefined && created.agentPreset !== preset) {
        throw new Error(`remote agent selected preset ${created.agentPreset ?? 'unknown'}, expected ${preset}`)
      }
      promotion.remoteSessionId = created.sessionId
    }
    const remoteSessionId = promotion.remoteSessionId
    const summary: RemoteSessionSummary = {
      sessionId: remoteSessionId,
      workspaceId: target.remoteWorkspaceId,
      cwd: target.remoteRoot ?? target.anchor,
      createdAt: new Date().toISOString(),
      live: true,
      eventCount: 0,
    }
    // The remote protocol has no delete-session route. If mirror creation
    // fails after createSession, the empty remote Session remains and the next
    // sync may adopt it; the native draft is intentionally left intact.
    const record = await this.#ensureMirror(host, summary, { workspace, anchor: target.anchor })
    if (record === undefined) throw new Error('could not create the remote mirror')
    promotion.mirrorLocalId = record.localSessionId
    const runtime = this.#runtimes.get(record.localSessionId)
    if (runtime === undefined) throw new Error('remote mirror Agent is unavailable')
    const selection = this.selectionForBlank(agent.session)
    if (selection !== undefined) {
      runtime.session.append('model/selection', {
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort as ReasoningEffort },
      })
      Object.assign(runtime.agent.options, selection)
    }
    for (const message of messages) {
      signal.throwIfAborted()
      const id = messageIdentityOf(message)
      if (id !== undefined && promotion.sentMessageIds.has(id)) continue
      await this.#sendPrompt(runtime, message, 'queue')
      if (id !== undefined) promotion.sentMessageIds.add(id)
    }
    // DSH 0.3 requeues a failed claim and takes only one next-turn item
    // per step. Transfer any follow-ups before blocking the native loop and
    // archiving its draft. A failed delivery must leave that item queued.
    const inbox = agent.inbox
    while (inbox) {
      const queued = inbox.nextStep.find(isUserPromptMessage) ?? inbox.nextTurn.find(isUserPromptMessage)
      if (!queued) break
      signal.throwIfAborted()
      if (!promotion.sentMessageIds.has(queued.id)) {
        await this.#sendPrompt(runtime, queued, 'queue')
        promotion.sentMessageIds.add(queued.id)
      }
      if (!inbox.remove(queued.id)) break
    }
    this.#promotions.delete(promotionKey)
    this.#queueOpenSession(record.localSessionId, promotionKey)
    setTimeout(() => { void this.#archive(agent.id) }, 0)
  }

  /** Materialize the remote Session behind one blank local Session. */
  async materializeBlank(pending: PendingBlankSession): Promise<RemoteMirrorAgent> {
    if (pending.delegate !== undefined) return pending.delegate
    if (pending.materializing !== undefined) return pending.materializing
    const operation = this.#materializeBlankOnce(pending)
    pending.materializing = operation
    try {
      return await operation
    } finally {
      if (pending.materializing === operation) pending.materializing = undefined
    }
  }

  async #materializeBlankOnce(pending: PendingBlankSession): Promise<RemoteMirrorAgent> {
    const host = this.#hosts.list().find(item => item.id === pending.hostId && item.phase === 'connected')
    if (host === undefined) throw new Error('remote host is not connected')
    if (pending.remoteSessionId === undefined) {
      const requestedPreset = await this.#forwardablePreset(pending.hostId, this.#agentPresetFor(pending.session))
      const created = await this.#hosts.createSession(pending.hostId, {
        workspaceId: pending.remoteWorkspaceId,
        ...requestedPreset === undefined ? {} : { agentPreset: requestedPreset },
      })
      if (requestedPreset !== undefined && created.agentPreset !== requestedPreset) {
        throw new Error(`remote agent selected preset ${created.agentPreset ?? 'unknown'}, expected ${requestedPreset}`)
      }
      pending.remoteSessionId = created.sessionId
    }
    const remoteSessionId = pending.remoteSessionId
    const ref = key(pending.hostId, remoteSessionId)
    if (this.#state.sessions[ref] === undefined) {
      this.#state.sessions[ref] = {
        hostId: pending.hostId,
        remoteSessionId,
        localSessionId: pending.localSessionId,
        remoteWorkspaceId: pending.remoteWorkspaceId,
        anchor: pending.anchor,
        lastSeq: 0,
        updatedAt: new Date().toISOString(),
      }
    }
    const summary: RemoteSessionSummary = {
      sessionId: remoteSessionId,
      workspaceId: pending.remoteWorkspaceId,
      cwd: pending.remoteRoot,
      createdAt: new Date().toISOString(),
      live: true,
      eventCount: 0,
    }
    let record
    try {
      record = await this.#ensureMirror(host, summary, {
        workspace: pending.workspace,
        anchor: pending.anchor,
      })
      if (record === undefined) throw new Error('could not create the remote mirror')
    } catch (error) {
      if (!this.#runtimes.has(pending.localSessionId) && !this.#registrations.has(pending.localSessionId)) {
        try {
          const detach = this.#agents.enter(pending.agent as never)
          this.#registrations.set(pending.localSessionId, async () => { detach() })
        } catch (restoreError) {
          this.#ctx.logger.warn('dsh-remote-local: could not restore lazy Agent %s: %s', pending.localSessionId, String(restoreError))
        }
      }
      throw error
    }
    const runtime = this.#runtimes.get(record.localSessionId)
    if (runtime === undefined) throw new Error('remote mirror Agent is unavailable')
    this.#pendingBlanks.delete(pending.localSessionId)
    return runtime.agent as RemoteMirrorAgent
  }

  /** Read the blank Session's selected Agent preset, falling back to its header. */
  #agentPresetFor(session: Session): string | undefined {
    const projections = this.#ctx.get('sessionProjections') as unknown as {
      stateOf?: (session: Session, key: string) => unknown
    } | undefined
    const selected = projections?.stateOf?.(session, 'agentPreset')
    if (typeof selected === 'string' && selected !== '') return selected
    const header = session.header as { agentPreset?: unknown }
    return typeof header.agentPreset === 'string' && header.agentPreset !== '' ? header.agentPreset : undefined
  }

  /**
   * The preset roster the remote deployment of one Session supplies.
   *
   * A local Session, or a remote roster that cannot be read, answers
   * `scoped: false` so the caller keeps the deployment's own roster.
   */
  async remotePresetsForSession(
    sessionId: string | undefined,
  ): Promise<{ scoped: boolean; remote: readonly RemoteAgentPreset[] }> {
    if (sessionId === undefined) return { scoped: false, remote: [] }
    const hostId = this.#presetScopeHost(sessionId)
    if (hostId === undefined) return { scoped: false, remote: [] }
    const remote = await this.#remotePresets(hostId)
    // An unreadable or transiently empty roster must not blank the selector.
    if (remote === undefined || remote.length === 0) return { scoped: false, remote: [] }
    return { scoped: true, remote }
  }

  /** The remote host that owns one Session's preset choice, when it is a mirror. */
  #presetScopeHost(sessionId: string): string | undefined {
    for (const pending of this.#pendingBlanks.values()) {
      if (pending.localSessionId === sessionId) return pending.hostId
    }
    for (const runtime of this.#runtimes.values()) {
      if (runtime.record.localSessionId === sessionId) return runtime.record.hostId
    }
    const session = this.#sessions.get(sessionId as SessionId)
    if (session === undefined) return undefined
    return this.#mirroredWorkspaceFor(session)?.hostId
  }

  /** The local deployment's declared presets, for identities only. */
  async #localPresetRows(): Promise<readonly { readonly id: string }[] | undefined> {
    const presets = this.#ctx.get('agentPresets') as LocalPresetRegistry | undefined
    if (presets?.list === undefined) return undefined
    return await presets.list()
  }

  /** The remote deployment's roster, or undefined when it cannot be read. */
  async #remotePresets(hostId: string): Promise<readonly RemoteAgentPreset[] | undefined> {
    const listPresets = this.#hosts.listPresets
    if (typeof listPresets !== 'function') return undefined
    try {
      return await listPresets.call(this.#hosts, hostId)
    } catch (error) {
      this.#ctx.logger.debug('dsh-remote-local: could not read remote agent presets: %s', String(error))
      return undefined
    }
  }

  /**
   * The preset a mirrored blank starts on.
   *
   * The requested preset is kept when the remote host supplies it. Otherwise the
   * remote default — or any other preset both deployments declare — stands in,
   * so the native chip always opens on a choice the Session can actually run. An
   * unreadable remote roster keeps the previous behaviour and falls back to the
   * deployment default.
   */
  async #blankPreset(hostId: string, requested: string | undefined): Promise<string | undefined> {
    const remote = await this.#remotePresets(hostId)
    if (remote === undefined || remote.length === 0) return requested ?? this.#defaultAgentPreset()
    const available = new Set(remote.map(row => row.id))
    if (requested !== undefined) {
      if (available.has(requested)) return requested
      this.#ctx.logger.warn(
        'dsh-remote-local: remote host %s does not supply agent preset %s; using a supplied preset',
        hostId,
        requested,
      )
    }
    const local = await this.#localPresetRows()
    if (local === undefined) return this.#defaultAgentPreset()
    const declared = new Set(local.map(row => row.id))
    const remoteDefault = remote.find(row => row.isDefault)?.id
    if (remoteDefault !== undefined && declared.has(remoteDefault)) return remoteDefault
    // The blank must always name a preset: the native chip renders no menu at
    // all while its Session records none.
    return remote.map(row => row.id).find(id => declared.has(id)) ?? this.#defaultAgentPreset()
  }

  /** The deployment's own default preset; only used when the remote roster is unreadable. */
  #defaultAgentPreset(): string | undefined {
    const presets = this.#ctx.get('agentPresets') as { defaultId?: string } | undefined
    return presets?.defaultId
  }

  /**
   * Keep a requested preset only when the remote host supplies it.
   *
   * The local deployment's roster differs from the remote one, and forwarding a
   * preset the remote cannot compose fails the whole Session creation. An
   * unreadable remote roster keeps the previous behaviour so an older agent
   * still receives the preset it may support.
   */
  async #forwardablePreset(hostId: string, preset: string | undefined): Promise<string | undefined> {
    if (preset === undefined) return undefined
    const remote = await this.#remotePresets(hostId)
    if (remote === undefined) return preset
    if (remote.length === 0) {
      this.#ctx.logger.warn(
        'dsh-remote-local: remote host %s reported no agent presets; leaving the choice to the remote default',
        hostId,
      )
      return undefined
    }
    if (remote.some(row => row.id === preset)) return preset
    this.#ctx.logger.warn(
      'dsh-remote-local: remote host %s does not supply agent preset %s; the remote default applies',
      hostId,
      preset,
    )
    return undefined
  }

  /** Log a lazy materialization failure without turning the blank Session into a local run. */
  reportBlankFailure(agent: LazyRemoteMirrorAgent, error: unknown): void {
    this.#ctx.logger.warn('dsh-remote-local: could not start remote Session for %s: %s', agent.id, String(error))
    try {
      const emit = this.#ctx.emit as unknown as (name: string, payload: unknown) => void
      emit.call(this.#ctx, 'agent/error', {
        agent,
        error: error instanceof Error ? error : new Error(String(error)),
      })
    } catch (emitError) {
      this.#ctx.logger.warn('dsh-remote-local: blank Session error notification failed: %s', String(emitError))
    }
  }

  /** Resolve a local Session id to its remote host and remote Session. */
  mirrorFor(localSessionId: string): { hostId: string; remoteSessionId: string } | undefined {
    const record = Object.values(this.#state.sessions)
      .find(entry => entry.localSessionId === localSessionId)
    if (record !== undefined) {
      return { hostId: record.hostId, remoteSessionId: record.remoteSessionId }
    }
    const pending = this.#pendingBlanks.get(localSessionId)
    if (pending === undefined) return undefined
    return { hostId: pending.hostId, remoteSessionId: pending.remoteSessionId ?? '' }
  }

  /** Install a remote-catalog selection through the existing mirror bridge. */
  setSelection(localSessionId: string, selection: MirrorModelSelection): void {
    const runtime = this.#runtimes.get(localSessionId)
    if (runtime !== undefined) {
      if (this.#detached(runtime)) throw new Error('remote mirror is no longer active')
      runtime.session.append('model/selection', {
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort as never },
      })
      return
    }
    const pending = this.#pendingBlanks.get(localSessionId)
    if (pending === undefined) throw new Error('this Session is not a remote mirror')
    pending.session.append('model/selection', {
      provider: selection.provider,
      model: selection.model,
      ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort as never },
    })
  }

  /** Initial model selection used by a blank Agent before the mirror exists. */
  selectionForBlank(session: Session): MirrorModelSelection | undefined {
    const projections = this.#ctx.get('sessionProjections') as unknown as {
      stateOf?: (session: Session, key: string) => unknown
    } | undefined
    const state = projections?.stateOf?.(session, 'modelSelection') as
      | { pending?: unknown; lastUsed?: unknown }
      | undefined
    const read = (candidate: unknown): MirrorModelSelection | undefined => {
      if (typeof candidate !== 'object' || candidate === null) return undefined
      const record = candidate as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
      if (typeof record.provider !== 'string' || typeof record.model !== 'string') return undefined
      return {
        provider: record.provider,
        model: record.model,
        ...typeof record.reasoningEffort === 'string' ? { reasoningEffort: record.reasoningEffort } : {},
      }
    }
    return read(state?.pending) ?? read(state?.lastUsed) ?? latestSelection(session) ?? this.#defaultSelection()
  }

  /** Read the recorded mirror choice, optionally falling back to its initial options. */
  selectionFor(runtime: MirrorRuntime, fallbackToOptions = true): { provider: string; model: string; reasoningEffort?: string } | undefined {
    const projections = this.#ctx.get('sessionProjections') as unknown as {
      stateOf?: (session: Session, key: string) => unknown
    } | undefined
    const state = projections?.stateOf?.(runtime.session, 'modelSelection') as
      | { pending?: unknown; lastUsed?: unknown }
      | undefined
    const read = (candidate: unknown): { provider: string; model: string; reasoningEffort?: string } | undefined => {
      if (typeof candidate !== 'object' || candidate === null) return undefined
      const record = candidate as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
      if (typeof record.provider !== 'string' || typeof record.model !== 'string') return undefined
      return {
        provider: record.provider,
        model: record.model,
        ...typeof record.reasoningEffort === 'string' ? { reasoningEffort: record.reasoningEffort } : {},
      }
    }
    return read(state?.pending)
      ?? read(state?.lastUsed)
      ?? latestSelection(runtime.session)
      ?? (fallbackToOptions ? read(runtime.agent.options) : undefined)
  }

  async #syncHost(host: HostView): Promise<void> {
    for (const record of Object.values(this.#state.workspaces)) {
      if (record.hostId === host.id) this.#workspaceRemoved(record)
    }
    this.#ensureApprovalStream(host)
    await this.#reconcileTestHidden(host)
    const workspaces = await this.#hosts.workspaces(host.id)
    const byId = new Map<string, MirrorTarget>()
    const byPath = new Map<string, MirrorTarget>()
    const hiddenPaths = new Set<string>()
    for (const workspace of workspaces) {
      if (isTestHidden(workspace.path, workspace.workspaceId, this.#testVisibility)) {
        hiddenPaths.add(workspace.path)
        continue
      }
      const local = await this.#ensureWorkspace(host, workspace)
      if (local === undefined) {
        hiddenPaths.add(workspace.path)
        continue
      }
      const target = { workspace: local, anchor: this.#anchorFor(local) }
      byId.set(workspace.workspaceId, target)
      byPath.set(workspace.path, target)
    }
    const all = await this.#hosts.sessions(host.id, undefined, true)
    // A busy or unreadable local log must not block unrelated sessions on
    // this host. Keep its mapping intact and retry it on the next poll.
    const syncOne = async (summary: RemoteSessionSummary, target: MirrorTarget, parentId?: string): Promise<void> => {
      if (this.#disposed) return
      try {
        await this.#ensureMirror(host, summary, target, parentId)
      } catch (error) {
        this.#ctx.logger.warn('dsh-remote-local: could not sync session %s on %s: %s',
          summary.sessionId, host.id, String(error))
      }
    }
    const subagents = new Set<string>()
    const children: RemoteSessionSummary[] = []
    for (const summary of all.sessions) {
      if (this.isSessionWorkspaceRemoved(host.id, summary.workspaceId, summary.cwd)) continue
      if (summary.origin === 'subagent') {
        subagents.add(summary.sessionId)
        children.push(summary)
        continue
      }
      if (summary.cwd !== null && (hiddenPaths.has(summary.cwd) || isTestHidden(summary.cwd, '', this.#testVisibility))) continue
      // cwd can be missing or point at a subdirectory. DSH requires a single
      // workspace owner, including after cold restoration of a mirror.
      if (summary.workspaceId !== null) {
        const owner = byId.get(summary.workspaceId)
        if (owner) await syncOne(summary, owner)
        continue
      }
      const target = summary.cwd === null ? undefined : byPath.get(summary.cwd)
      if (target !== undefined) {
        await syncOne(summary, target)
        continue
      }
      const ungrouped = await this.#ensureUngroupedWorkspace(host, summary.cwd ?? 'ungrouped')
      if (ungrouped !== undefined) {
        await syncOne(summary, { workspace: ungrouped.workspace, anchor: ungrouped.anchor })
      }
    }
    // A mirrored parent transcript carries the remote `subagent/catalog` events,
    // whose child ids name remote Sessions. Mirror each one as a local subagent
    // Session under the mirrored parent that the catalog names, so the client
    // can open that conversation here. Nested children resolve in later passes
    // once their own parent mirror exists.
    let pending = children
    for (let pass = 0; pass < 8 && pending.length > 0; pass += 1) {
      const deferred: RemoteSessionSummary[] = []
      for (const summary of pending) {
        const parent = summary.parentSession === undefined
          ? undefined
          : this.#state.sessions[key(host.id, summary.parentSession)]
        if (parent === undefined) {
          deferred.push(summary)
          continue
        }
        await syncOne(summary, { anchor: parent.anchor }, parent.localSessionId)
      }
      if (deferred.length === pending.length) break
      pending = deferred
    }
    await this.#pruneMirroredSubagents(host.id, subagents)
  }

  /** Remove local mirrors of remote subagent Sessions the remote no longer reports. */
  async #pruneMirroredSubagents(hostId: string, subagents: ReadonlySet<string>): Promise<void> {
    let changed = false
    for (const [ref, record] of Object.entries(this.#state.sessions)) {
      if (record.hostId !== hostId) continue
      if (record.parentSessionId === undefined || this.#anchorRemoved(hostId, record.anchor)) continue
      if (subagents.has(record.remoteSessionId)) continue
      const runtime = this.#runtimes.get(record.localSessionId)
      if (runtime !== undefined) {
        runtime.stopped = true
        if (runtime.timer !== undefined) clearTimeout(runtime.timer)
        runtime.stream?.abort()
        runtime.assistant?.abort()
        this.#runtimes.delete(record.localSessionId)
      }
      const registration = this.#registrations.get(record.localSessionId)
      if (registration !== undefined) {
        await registration()
        this.#registrations.delete(record.localSessionId)
      }
      await this.#archive(record.localSessionId as SessionId)
      if (runtime) await this.#mirrorSessions.release(runtime.session)
      this.#state.archivedChildren ??= {}
      this.#state.archivedChildren[ref] = record
      delete this.#state.sessions[ref]
      changed = true
    }
    if (!changed) return
    for (const [ref, workspace] of Object.entries(this.#state.workspaces)) {
      if (workspace.hostId !== hostId || workspace.remoteWorkspaceId !== null) continue
      const used = Object.values(this.#state.sessions).some(
        session => session.hostId === hostId && session.anchor === workspace.anchor,
      )
      if (used || workspace.removed) continue
      try {
        await this.#deleteLocalWorkspace(workspace)
      } catch {
        // The local row may already be gone; dropping the mirror record is enough.
      }
      delete this.#state.workspaces[ref]
    }
    await this.#save()
  }

  /**
   * Apply the test-only manifest to already-mirrored workspaces. Hidden entries  /**
   * Apply the test-only manifest to already-mirrored workspaces. Hidden entries
   * archive local Sessions and remove the local workspace row; removing an
   * entry unarchives the Sessions and lets the normal sync rebuild the row.
   */
  async #reconcileTestHidden(host: HostView): Promise<void> {
    let changed = false
    const entries = Object.entries(this.#state.workspaces)
      .filter(([, record]) => record.hostId === host.id)
    for (const [ref, record] of entries) {
      const hidden = record.remoteRoot !== undefined
        && isTestHidden(record.remoteRoot, record.remoteWorkspaceId ?? '', this.#testVisibility)
      const tracked = this.#state.testHidden.includes(ref)
      if (hidden) {
        if (record.remoteRoot === undefined || tracked) continue
        for (const session of Object.values(this.#state.sessions)) {
          if (session.hostId !== host.id) continue
          if (session.anchor !== record.anchor) continue
          await this.#archive(session.localSessionId as SessionId)
        }
        try {
          await this.#deleteLocalWorkspace(record)
        } catch (error) {
          this.#ctx.logger.warn('dsh-remote-local: could not hide test workspace %s: %s', ref, String(error))
        }
        this.#state.testHidden.push(ref)
        changed = true
      } else if (tracked) {
        for (const session of Object.values(this.#state.sessions)) {
          if (session.hostId !== host.id) continue
          if (session.anchor !== record.anchor) continue
          try {
            await this.#workspaceRegistry.unarchiveSession(session.localSessionId as SessionId)
          } catch {
            // Removed local Sessions are simply rebuilt by the next sync.
          }
        }
        this.#state.testHidden = this.#state.testHidden.filter(item => item !== ref)
        changed = true
      }
    }
    if (changed) await this.#save()
  }

  async #ensureWorkspace(host: HostView, remote: RemoteWorkspace): Promise<Workspace | undefined> {
    if (this.isWorkspaceRemoved(host.id, remote.workspaceId, remote.path)) return undefined
    const ref = key(host.id, remote.workspaceId)
    const existing = this.#state.workspaces[ref]
    if (existing !== undefined) {
      if (this.#workspaceRemoved(existing)) return undefined
      if (existing.remoteRoot === undefined) {
        existing.remoteRoot = remote.path
        await this.#save()
      }
      if (existing.localWorkspaceId !== undefined) {
        return this.#workspaceRegistry.get(existing.localWorkspaceId as WorkspaceId)
      }
      await mkdir(existing.anchor, { recursive: true })
      const workspace = await this.#workspaceRegistry.create(existing.anchor, existing.title)
      if (existing.removed) return undefined
      existing.localWorkspaceId = String(workspace.id)
      if (this.#workspaceRemoved(existing)) return undefined
      await this.#save()
      return workspace
    }
    const anchor = join(this.#config.stateDir, 'anchors', safe(host.id), safe(remote.workspaceId))
    await mkdir(anchor, { recursive: true })
    const title = `${host.label} · ${remote.title}`
    const workspace = await this.#workspaceRegistry.create(anchor, title)
    this.#state.workspaces[ref] = {
      hostId: host.id,
      remoteWorkspaceId: remote.workspaceId,
      localWorkspaceId: String(workspace.id),
      anchor,
      remoteRoot: remote.path,
      title,
      updatedAt: new Date().toISOString(),
    }
    if (this.#workspaceRemoved(this.#state.workspaces[ref]!)) return undefined
    await this.#save()
    return workspace
  }

  /** Best-effort archive of a remote Session created before its local mirror existed. */
  async #archiveAbandonedPromotion(promotion: PromotionState): Promise<void> {
    if (promotion.remoteSessionId === undefined || promotion.mirrorLocalId !== undefined) return
    await this.#archiveRemoteSession(promotion.hostId, promotion.remoteSessionId)
  }

  /** Archive one remote Session left behind by a failed materialization. */
  async #archiveRemoteSession(hostId: string, remoteSessionId: string): Promise<void> {
    try {
      await this.#hosts.archiveSession(hostId, remoteSessionId)
    } catch (error) {
      this.#ctx.logger.warn(
        'dsh-remote-local: could not archive abandoned remote Session %s: %s',
        remoteSessionId,
        String(error),
      )
    }
  }

  async #ensureUngroupedWorkspace(host: HostView, cwd: string): Promise<{ workspace: Workspace; anchor: string } | undefined> {
    if (this.isWorkspaceRemoved(host.id, undefined, cwd)) return undefined
    const remoteId = `ungrouped:${createHash('sha1').update(cwd).digest('hex').slice(0, 12)}`
    const ref = key(host.id, remoteId)
    const existing = this.#state.workspaces[ref]
    if (existing !== undefined) {
      if (this.#workspaceRemoved(existing)) return undefined
      if (existing.remoteRoot === undefined) {
        existing.remoteRoot = cwd
        await this.#save()
      }
      if (existing.localWorkspaceId !== undefined) {
        const workspace = this.#workspaceRegistry.get(existing.localWorkspaceId as WorkspaceId)
        return workspace === undefined ? undefined : { workspace, anchor: existing.anchor }
      }
      await mkdir(existing.anchor, { recursive: true })
      const workspace = await this.#workspaceRegistry.create(existing.anchor, existing.title)
      if (existing.removed) return undefined
      existing.localWorkspaceId = String(workspace.id)
      if (this.#workspaceRemoved(existing)) return undefined
      await this.#save()
      return { workspace, anchor: existing.anchor }
    }
    const anchor = join(this.#config.stateDir, 'anchors', safe(host.id), 'ungrouped', remoteId.split(':')[1] ?? 'root')
    await mkdir(anchor, { recursive: true })
    const title = `${host.label} · ${cwd}`
    const workspace = await this.#workspaceRegistry.create(anchor, title)
    this.#state.workspaces[ref] = {
      hostId: host.id,
      remoteWorkspaceId: null,
      localWorkspaceId: String(workspace.id),
      anchor,
      remoteRoot: cwd,
      title,
      updatedAt: new Date().toISOString(),
    }
    if (this.#workspaceRemoved(this.#state.workspaces[ref]!)) return undefined
    await this.#save()
    return { workspace, anchor }
  }

  #ensureApprovalStream(host: HostView): void {
    if (this.#approvalStreams.has(host.id)) return
    const controller = new AbortController()
    this.#approvalStreams.set(host.id, controller)
    void (async () => {
      try {
        for await (const frame of this.#hosts.followApprovals(host.id, controller.signal)) {
          if (frame.type === 'request') void this.#handleApproval(host.id, frame.request)
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          this.#ctx.logger.warn('dsh-remote-local: approval stream %s failed: %s', host.id, String(error))
        }
      } finally {
        this.#approvalStreams.delete(host.id)
      }
    })()
  }

  async #handleApproval(hostId: string, request: RemoteApprovalRequest): Promise<void> {
    // A reconnecting approval stream replays pending requests. The same remote
    // approval must become one local pending event, not one per replay/client.
    const approvalKey = `${hostId}\u0000${request.sessionId}\u0000${request.id}`
    if (this.#approvingApprovals.has(approvalKey)) return
    this.#approvingApprovals.add(approvalKey)
    try {
      await this.#dispatchApproval(hostId, request)
    } finally {
      this.#approvingApprovals.delete(approvalKey)
    }
  }

  async #dispatchApproval(hostId: string, request: RemoteApprovalRequest): Promise<void> {
    const runtime = [...this.#runtimes.values()].find(
      item => item.record.hostId === hostId && item.record.remoteSessionId === request.sessionId,
    )
    if (runtime === undefined) {
      const mirror = this.#state.sessions[key(hostId, request.sessionId)]
      // Detaching the local mirror must not reject later remote tool calls.
      // Leave this decision to another client or the remote approval policy.
      if (mirror !== undefined && Object.values(this.#state.workspaces).some(workspace =>
        workspace.hostId === hostId && workspace.anchor === mirror.anchor && workspace.removed)) return
      // The mirror Session may not be mounted yet (the approval stream starts
      // before the first session sync). Hold the request and dispatch it when
      // the local runtime exists instead of denying it here.
      this.#enqueueApproval(hostId, request)
      return
    }
    // Keep native waiting semantics: an approval nobody is currently showing
    // stays queued until a client reports the Session visible, then it reaches
    // the ordinary approval UI. Never answer it on the user's behalf.
    if (!this.isSessionVisible(runtime.record.localSessionId)) {
      this.#enqueueApproval(hostId, request)
      return
    }
    const local = new AbortController()
    let outcome: ApprovalOutcome = 'unavailable'
    try {
      const waterfall = this.#ctx.waterfall as unknown as (
        thisArg: unknown,
        name: string,
        request: unknown,
        next: () => Promise<unknown>,
      ) => Promise<unknown>
      outcome = await waterfall(
        scopeTarget(runtime.agent as never, runtime.agent as never),
        'approval/request',
        {
          agent: runtime.agent as never,
          toolName: request.toolName,
          ...request.callId === undefined ? {} : { callId: request.callId as never },
          ...request.reason === undefined ? {} : { reason: request.reason },
          ...request.displayReason === undefined ? {} : { displayReason: request.displayReason },
          signal: local.signal,
        },
        async () => 'unavailable',
      ) as ApprovalOutcome
    } catch (error) {
      this.#ctx.logger.warn('dsh-remote-local: local approval bridge failed: %s', String(error))
      outcome = 'unavailable'
    }
    if (runtime.stopped) return
    await this.#hosts.answerApproval(hostId, request.id, outcome).catch(error => {
      this.#ctx.logger.warn('dsh-remote-local: approval answer failed: %s', String(error))
    })
  }

  /**
   * Ensure exactly one local mirror per remote Session.
   *
   * Creation is check-then-act across several awaits (workspace and session
   * discovery, snapshot fetch), so a periodic sync and an on-demand
   * `host/session/create` can both observe no mapping and each create a local
   * Session for the same remote Session. Coalesce every caller by remote
   * identity: the first one creates, the others await and share its result.
   */
  async #ensureMirror(
    host: HostView,
    remote: RemoteSessionSummary,
    target: MirrorTarget,
    parentLocalId?: string,
  ): Promise<MirrorRecord | undefined> {
    return singleFlight(
      this.#mirrorsInFlight,
      key(host.id, remote.sessionId),
      () => this.#ensureMirrorOnce(host, remote, target, parentLocalId),
    )
  }

  async #ensureMirrorOnce(
    host: HostView,
    remote: RemoteSessionSummary,
    target: MirrorTarget,
    parentLocalId: string | undefined,
  ): Promise<MirrorRecord | undefined> {
    if (this.#anchorRemoved(host.id, target.anchor)) return undefined
    const ref = key(host.id, remote.sessionId)
    const archived = this.#state.archivedChildren?.[ref]
    if (archived && parentLocalId !== undefined && archived.parentSessionId === parentLocalId) {
      await this.#workspaceRegistry.unarchiveSession(archived.localSessionId as SessionId)
      this.#state.sessions[ref] = archived
      delete this.#state.archivedChildren![ref]
    }
    const existing = this.#state.sessions[ref]
    let reuse: Session | undefined
    if (existing !== undefined) {
      const live = this.#sessions.get(existing.localSessionId as SessionId)
      const runtime = this.#runtimes.get(existing.localSessionId)
      const caughtUp = !remote.live && (remote.eventCount ?? 0) <= existing.lastSeq
      if (live !== undefined && runtime !== undefined && (!runtime.stopped || caughtUp)) {
        await this.#attach(target.workspace, live.id)
        if (this.#anchorRemoved(host.id, target.anchor) || this.#disposed) return undefined
        if (remote.live) {
          this.#startStream(runtime)
          this.#startAssistantStream(runtime)
        }
        return existing
      }
      const stalled = this.#runtimes.get(existing.localSessionId)
      if (stalled !== undefined) {
        stalled.stopped = true
        if (stalled.timer !== undefined) clearTimeout(stalled.timer)
        stalled.stream?.abort()
        stalled.assistant?.abort()
        this.#runtimes.delete(existing.localSessionId)
      }
      const registration = this.#registrations.get(existing.localSessionId)
      if (registration !== undefined) {
        await registration()
        this.#registrations.delete(existing.localSessionId)
      }
      reuse = live ?? await this.#mirrorSessions.restore(existing.localSessionId as SessionId)
    }

    const snapshot = await this.#hosts.snapshot(host.id, remote.sessionId, this.#config.mirrorMaxEvents)
    const anchor = target.anchor
    await mkdir(anchor, { recursive: true })
    if (this.#anchorRemoved(host.id, anchor) || this.#disposed) return undefined
    // A long remote Session may only be available as a truncated tail. Seed
    // from the first complete turn in that tail instead of refusing the mirror
    // entirely; older remote history stays available in the remote UI.
    let seedEvents = snapshot.events
    let turnOffset: number | null = 0
    if (snapshot.truncated && (seedEvents[0]?.seq ?? 0) > 0) {
      const firstTurn = seedEvents.findIndex(event => event.type === 'turn/start')
      seedEvents = firstTurn < 0 ? [] : seedEvents.slice(firstTurn)
      const turn = (seedEvents[0]?.data as { turn?: number } | undefined)?.turn
      turnOffset = turn === undefined ? null : turn - 1
    }
    const filtered = seedEvents.filter(event => !isMirrorNoise(event))
    // A subagent address is authorized by the descriptor in the child log. A
    // window that lost it (over-cap child, or a trim that cut the prefix)
    // cannot answer a subagent history read, so leave that child unmirrored
    // instead of publishing a Session the client would reject.
    if (reuse === undefined && parentLocalId !== undefined && !filtered.some(event => event.type === 'subagent/descriptor')) {
      this.#ctx.logger.warn(
        'dsh-remote-local: subagent %s has no descriptor in its mirror window; skipping its local mirror',
        remote.sessionId,
      )
      return undefined
    }
    let latestTurn = 0
    for (const event of filtered) {
      if (event.type !== 'turn/start') continue
      const turn = (event.data as { turn?: unknown }).turn
      if (typeof turn === 'number') latestTurn = Math.max(latestTurn, turn)
    }
    const remoteToLocalSeq = new Map<number, number>()

    if (reuse !== undefined) {
      const localEvents = reuse.snapshotEvents()
      const record = existing as MirrorRecord
      const boundary = lastTurnBoundary(localEvents)
      latestTurn = (boundary?.data.turn ?? 0) + (record.turnOffset ?? 0)
      restoreReferences(remoteToLocalSeq, localEvents, snapshot.events, record.lastSeq, record.turnOffset ?? 0)
      await this.#attach(target.workspace, reuse.id)
      if (this.#anchorRemoved(host.id, anchor) || this.#disposed) return undefined
      await this.#mountRuntime(record, reuse, snapshot, remoteToLocalSeq, latestTurn, false)
      const runtime = this.#runtimes.get(record.localSessionId)
      if (runtime === undefined || runtime.stopped) return undefined
      // Re-add must replay the suffix produced while this workspace was removed,
      // including completed sessions which no longer have a live event stream.
      this.#replaySnapshot(runtime, snapshot)
      await this.#save()
      if (remote.live) {
        this.#startStream(runtime)
        this.#startAssistantStream(runtime)
      }
      this.#ctx.logger.info(
        'dsh-remote-local: reattached remote session %s to local %s',
        remote.sessionId,
        reuse.id,
      )
      return record
    }

    const localId = existing?.localSessionId
      ?? (parentLocalId === undefined ? `session-${randomUUID()}` : remote.sessionId)
    let session: Session
    try {
      const seed: SessionEvent[] = []
      for (const event of filtered) {
        const mapped = remapRemoteEvent(event, remoteToLocalSeq, turnOffset ?? 0, () => seed)
        if (!mapped) continue
        remoteToLocalSeq.set(event.seq, seed.length)
        seed.push({ ...mapped, seq: seed.length } as unknown as SessionEvent)
      }
      const remoteCreatedAt = Date.parse(remote.createdAt)
      session = await this.#mirrorSessions.create(localId as SessionId, {
        ...seed.length === 0 ? {} : { seed },
        meta: {
          cwd: anchor,
          ...Number.isFinite(remoteCreatedAt) ? { createdAt: remoteCreatedAt } : {},
          ...parentLocalId === undefined
            ? {}
            : { origin: 'subagent' as const, parentSession: parentLocalId as SessionId },
        },
      })
    } catch (error) {
      this.#ctx.logger.warn('dsh-remote-local: could not seed mirror for %s: %s', remote.sessionId, String(error))
      return undefined
    }
    await this.#attach(target.workspace, session.id)
    try {
      await this.#sessions.flush(session)
    } catch (error) {
      this.#ctx.logger.debug('dsh-remote-local: mirror flush failed: %s', String(error))
    }

    const record: MirrorRecord = existing === undefined
      ? {
          hostId: host.id,
          remoteSessionId: remote.sessionId,
          localSessionId: localId,
          remoteWorkspaceId: remote.workspaceId,
          anchor,
          ...parentLocalId === undefined ? {} : { parentSessionId: parentLocalId },
          lastSeq: snapshot.cursor,
          turnOffset,
          updatedAt: new Date().toISOString(),
        }
      : {
          ...existing,
          remoteWorkspaceId: remote.workspaceId,
          anchor,
          ...parentLocalId === undefined ? {} : { parentSessionId: parentLocalId },
          lastSeq: snapshot.cursor,
          turnOffset,
          updatedAt: new Date().toISOString(),
        }
    this.#state.sessions[ref] = record
    if (this.#anchorRemoved(host.id, anchor) || this.#disposed) {
      await this.#save()
      return undefined
    }
    await this.#mountRuntime(record, session, snapshot, remoteToLocalSeq, latestTurn, remote.live)
    this.#ctx.logger.info(
      'dsh-remote-local: mirrored remote session %s as local %s',
      remote.sessionId,
      localId,
    )
    return record
  }

  async #mountRuntime(
    record: MirrorRecord,
    session: Session,
    snapshot: SessionSnapshot,
    remoteToLocalSeq: Map<number, number>,
    latestTurn: number,
    live: boolean,
  ): Promise<void> {
    const boundary = lastTurnBoundary(session.snapshotEvents())
    const runtime = {
      record,
      agent: null as unknown as MirrorAgent,
      session,
      timer: undefined,
      stream: undefined,
      assistant: undefined,
      remoteToLocalSeq,
      pendingAssistantEnds: new Map(),
      assistantAttempt: undefined,
      durableAssistantSteps: new Set(),
      latestTurn,
      repairedTail: boundary?.type === 'turn/end' && boundary.data.reason?.kind === 'interrupted',
      stepOffset: 0,
      awaitingTurn: null,
      awaitingStarted: false,
      applyingRemote: false,
      running: boundary?.type === 'turn/start',
      stopped: false,
      lastError: null,
      pendingUsers: [],
      waiters: [],
    } satisfies MirrorRuntime
    const options = this.#defaultSelection() ?? modelOptions(snapshot.events)
    const agent = new RemoteMirrorAgent(this, runtime, this.#ctx, options)
    runtime.agent = agent
    let detach: () => void
    try {
      detach = this.#agents.enter(agent as never)
    } catch (error) {
      await agent.scope.dispose()
      throw error
    }
    this.#runtimes.set(record.localSessionId, runtime)
    this.#registrations.set(record.localSessionId, async () => { detach(); await agent.scope.dispose() })
    this.#flushPendingApprovals(record)
    const localMode = this.#localSandboxMode(session)
    const remoteMode = latestRemoteSandboxMode(snapshot.events)
    if (localMode !== undefined && remoteMode !== undefined && localMode !== remoteMode) {
      void this.#hosts.setSandboxMode(record.hostId, record.remoteSessionId, localMode).catch(error => {
        this.#ctx.logger.warn('dsh-remote-local: initial sandbox mode failed: %s', String(error))
      })
    }
    await this.#save()
    this.#schedule(runtime)
    if (live) {
      this.#startStream(runtime)
      this.#startAssistantStream(runtime)
    }
  }

  /** Hold one approval until its mirror runtime exists and a client shows it. */
  #enqueueApproval(hostId: string, request: RemoteApprovalRequest): void {
    const pendingKey = key(hostId, request.sessionId)
    const queued = this.#pendingApprovals.get(pendingKey)
    if (queued === undefined) this.#pendingApprovals.set(pendingKey, [request])
    else if (!queued.some(item => item.id === request.id)) queued.push(request)
  }

  /** Hand queued approvals to the local UI once the mirror is mounted and visible. */
  #flushPendingApprovals(record: MirrorRecord): void {
    if (!this.isSessionVisible(record.localSessionId)) return
    if (!this.#runtimes.has(record.localSessionId)) return
    const pendingKey = key(record.hostId, record.remoteSessionId)
    const queued = this.#pendingApprovals.get(pendingKey)
    if (queued === undefined) return
    this.#pendingApprovals.delete(pendingKey)
    for (const request of queued) void this.#handleApproval(record.hostId, request)
  }

  #schedule(runtime: MirrorRuntime): void {
    if (runtime.stopped || this.#disposed) return
    runtime.timer = setTimeout(() => { void this.#poll(runtime) }, Math.max(500, this.#config.mirrorPollMs))
  }

  async #poll(runtime: MirrorRuntime): Promise<void> {
    if (runtime.stopped || this.#disposed) return
    try {
      const local = this.#sessions.get(runtime.session.id)
      if (local === undefined) {
        runtime.stopped = true
        runtime.stream?.abort()
        runtime.assistant?.abort()
        return
      }
      const snapshot = await this.#hosts.snapshot(
        runtime.record.hostId,
        runtime.record.remoteSessionId,
        this.#config.mirrorMaxEvents,
      )
      if (runtime.stopped || this.#disposed) return
      this.#replaySnapshot(runtime, snapshot)
      runtime.record.updatedAt = new Date().toISOString()
      if (!snapshot.live && runtime.record.lastSeq >= snapshot.cursor) {
        if (runtime.running) this.#closeAbandonedTurn(runtime)
        if (!runtime.running) {
          runtime.stopped = true
          runtime.stream?.abort()
          runtime.assistant?.abort()
        }
      }
      await this.#save()
      if (snapshot.live && !runtime.stopped) {
        this.#startStream(runtime)
        this.#startAssistantStream(runtime)
      }
    } catch (error) {
      runtime.lastError = error instanceof Error ? error.message : String(error)
      this.#ctx.logger.warn(
        'dsh-remote-local: mirror poll %s failed: %s',
        runtime.record.remoteSessionId,
        runtime.lastError,
      )
    }
    this.#schedule(runtime)
  }

  #replaySnapshot(runtime: MirrorRuntime, snapshot: SessionSnapshot): void {
    if (snapshot.truncated && (snapshot.events[0]?.seq ?? 0) > runtime.record.lastSeq) {
      const first = snapshot.events[0]?.seq
      this.#ctx.logger.warn(
        'dsh-remote-local: remote log for %s skipped ahead to seq %s (window %d)',
        runtime.record.remoteSessionId,
        String(first ?? snapshot.cursor),
        this.#config.mirrorMaxEvents,
      )
      // Skip the partial turn before the first intact boundary, even if
      // that boundary is in a later poll or on the live stream.
      this.#closeAbandonedTurn(runtime)
      runtime.record.turnOffset = null
      runtime.pendingAssistantEnds.clear()
      runtime.assistantAttempt = undefined
      runtime.record.lastSeq = first ?? snapshot.cursor
    }
    for (const event of snapshot.events) {
      if (event.seq < runtime.record.lastSeq) continue
      if (event.seq !== runtime.record.lastSeq) {
        throw new Error(`remote event gap at ${event.seq}, mirror ${runtime.record.lastSeq}`)
      }
      this.#appendEvent(runtime, event)
      runtime.record.lastSeq = event.seq + 1
    }
  }

  /**
   * Close a turn the remote Session opened but never ended, for example when the remote
   * DSH host restarted mid-step. Without this the mirror keeps reporting `running`, queues
   * every later prompt in its local inbox, and never follows the remote again.
   */
  #closeAbandonedTurn(runtime: MirrorRuntime): void {
    const events = runtime.session.snapshotEvents()
    const boundary = lastTurnBoundary(events)
    if (boundary?.type !== 'turn/start') return
    const end = abandonedTurnEnd({ openTurnStartSeq: boundary.seq }, boundary.data.turn)
    // Close outstanding tool calls and the open step before the turn. V4
    // checks all three relationships when it reopens the persisted log.
    for (const closer of interruptedTurnClosers(events.slice(boundary.seq))) {
      if (closer.type === 'turn/end') runtime.session.append('turn/end', end as never)
      else if (closer.type === 'step/end') runtime.session.append('step/end', closer.data)
      else if (closer.type === 'tool/result') runtime.session.append('tool/result', closer.data, {
        surfaceOp: 'append', sourceEventSeqs: closer.sourceEventSeqs,
      } as never)
    }
    runtime.repairedTail = true
    this.#setRunning(runtime, false)
  }

  #startStream(runtime: MirrorRuntime): void {
    if (runtime.stopped || this.#disposed || runtime.stream !== undefined) return
    const controller = new AbortController()
    runtime.stream = controller
    void this.#followStream(runtime, controller.signal).finally(() => {
      if (runtime.stream === controller) runtime.stream = undefined
    })
  }

  async #followStream(runtime: MirrorRuntime, signal: AbortSignal): Promise<void> {
    try {
      for await (const frame of this.#hosts.followSessionEvents(
        runtime.record.hostId,
        runtime.record.remoteSessionId,
        runtime.record.lastSeq,
        signal,
      )) {
        if (runtime.stopped || this.#disposed || signal.aborted) return
        if (frame.type === 'end') return
        if (frame.type !== 'event') continue
        const event = frame.event
        if (event.seq < runtime.record.lastSeq) continue
        if (event.seq !== runtime.record.lastSeq) {
          runtime.lastError = `remote event gap at ${event.seq}, mirror ${runtime.record.lastSeq}`
          return
        }
        this.#appendEvent(runtime, event)
        runtime.record.lastSeq = event.seq + 1
        runtime.record.updatedAt = new Date().toISOString()
        await this.#save()
      }
    } catch (error) {
      if (signal.aborted || runtime.stopped || this.#disposed) return
      runtime.lastError = error instanceof Error ? error.message : String(error)
      this.#ctx.logger.warn(
        'dsh-remote-local: mirror stream %s failed: %s',
        runtime.record.remoteSessionId,
        runtime.lastError,
      )
    }
  }

  #appendEvent(runtime: MirrorRuntime, event: RemoteSessionEvent): void {
    if (runtime.record.turnOffset === null) {
      if (event.type !== 'turn/start') return
      const previous = lastTurnBoundary(runtime.session.snapshotEvents())
      runtime.record.turnOffset = (event.data as { turn: number }).turn - (previous?.data.turn ?? 0) - 1
    }
    if (event.type === 'turn/start') {
      runtime.repairedTail = false
      runtime.stepOffset = 0
    } else if (runtime.repairedTail) {
      // Opening a V4 writer closes interrupted turns, including outstanding
      // calls. Never append their late results or close that turn again.
      // Resume an arriving answer or the next step as a fresh local turn.
      if (event.type === 'turn/end') {
        runtime.repairedTail = false
        this.#setRunning(runtime, false)
        return
      }
      if (event.type === 'step/start' || event.type === 'assistant/message') {
        const { turn, step } = event.data as { turn: number; step: number }
        const next = (lastTurnBoundary(runtime.session.snapshotEvents())?.data.turn ?? 0) + 1
        runtime.session.append('turn/start', { turn: next })
        if (event.type !== 'step/start') runtime.session.append('step/start', { turn: next, step: 1 })
        runtime.record.turnOffset = turn - next
        runtime.stepOffset = step - 1
        runtime.repairedTail = false
        this.#setRunning(runtime, true)
      } else if (event.type !== 'user/message' && !event.type.startsWith('session/')) return
    }
    const before = (runtime.session as unknown as { seq: number }).seq
    runtime.applyingRemote = true
    let mappedSeq: number | undefined
    try {
      if (!isMirrorNoise(event)) {
        const mapped = remapRemoteEvent(event, runtime.remoteToLocalSeq, runtime.record.turnOffset ?? 0,
          () => runtime.session.snapshotEvents(), runtime.stepOffset)
        if (mapped) mappedSeq = appendRemoteEvent(runtime.session, mapped, runtime)
      }
    } finally {
      runtime.applyingRemote = false
    }
    const after = (runtime.session as unknown as { seq: number }).seq
    if (mappedSeq !== undefined) {
      runtime.remoteToLocalSeq.set(event.seq, mappedSeq)
      this.#flushAssistantEnd(runtime, event.seq)
    } else if (after > before) {
      runtime.remoteToLocalSeq.set(event.seq, after - 1)
      this.#flushAssistantEnd(runtime, event.seq)
    }
    if (event.type === 'assistant/message') {
      const data = event.data as { turn?: unknown; step?: unknown }
      if (typeof data.turn === 'number' && typeof data.step === 'number') {
        runtime.durableAssistantSteps.add(`${data.turn}:${data.step}`)
        if (runtime.assistantAttempt?.turn === data.turn && runtime.assistantAttempt.step === data.step) {
          runtime.assistantAttempt.settled = true
        }
      }
    }
    const turn = typeof event.data === 'object' && event.data !== null
      ? (event.data as { turn?: unknown }).turn
      : undefined
    if (typeof turn !== 'number') return
    if (event.type === 'turn/start') {
      runtime.latestTurn = Math.max(runtime.latestTurn, turn)
      this.#setRunning(runtime, true)
      return
    }
    if (event.type !== 'turn/end') return
    runtime.latestTurn = Math.max(runtime.latestTurn, turn)
    if (runtime.awaitingTurn === null || turn >= runtime.awaitingTurn) {
      runtime.awaitingTurn = null
      runtime.awaitingStarted = false
      this.#setRunning(runtime, false)
      const reason = typeof event.data === 'object' && event.data !== null
        ? (event.data as { reason?: { kind?: unknown } }).reason?.kind
        : undefined
      if (reason === 'aborted') {
        runtime.agent.inbox.clear()
      } else if (runtime.agent.inbox.hasPending) {
        const next = runtime.agent.inbox.nextTurn[0]
        if (next !== undefined) {
          runtime.agent.inbox.remove(messageIdentity(next))
          this.prompt(runtime, next, 'queue')
        }
      }
    }
  }

  #onLocalSessionEvent(session: Session, event: SessionEvent): void {
    const candidate = event as unknown as { type?: string; data?: unknown }
    if (candidate.type !== 'model/selection' && candidate.type !== 'sandbox/mode') return
    const runtime = [...this.#runtimes.values()].find(item => item.session.id === session.id)
    if (runtime === undefined || runtime.stopped || runtime.applyingRemote) return
    if (candidate.type === 'sandbox/mode') {
      const mode = (candidate.data as { mode?: unknown }).mode
      if (mode !== 'read-only' && mode !== 'workspace-write' && mode !== 'danger-full-access') return
      void this.#hosts.setSandboxMode(runtime.record.hostId, runtime.record.remoteSessionId, mode).catch(error => {
        runtime.lastError = error instanceof Error ? error.message : String(error)
        this.#ctx.logger.warn('dsh-remote-local: remote sandbox mode failed: %s', runtime.lastError)
      })
      return
    }
    const record = candidate.data as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
    if (typeof record.provider !== 'string' || typeof record.model !== 'string') return
    const selection = {
      provider: record.provider,
      model: record.model,
      ...typeof record.reasoningEffort === 'string' ? { reasoningEffort: record.reasoningEffort } : {},
    }
    delete runtime.agent.options.reasoningEffort
    Object.assign(runtime.agent.options, selection)
    void this.#hosts.selectModel(runtime.record.hostId, runtime.record.remoteSessionId, selection).catch(error => {
      runtime.lastError = error instanceof Error ? error.message : String(error)
      this.#ctx.logger.warn('dsh-remote-local: remote model selection failed: %s', runtime.lastError)
    })
  }

  #localSandboxMode(session: Session): 'read-only' | 'workspace-write' | 'danger-full-access' | undefined {
    const projections = this.#ctx.get('sessionProjections') as unknown as {
      stateOf?: (session: Session, key: string) => unknown
    } | undefined
    const mode = projections?.stateOf?.(session, 'sandboxMode')
    return mode === 'read-only' || mode === 'workspace-write' || mode === 'danger-full-access'
      ? mode
      : undefined
  }

  #defaultSelection(): { provider: string; model: string; reasoningEffort?: string } | undefined {
    const defaults = this.#ctx.get('agentDefaultModel') as unknown as {
      currentSelection?: () => unknown
    } | undefined
    const candidate = defaults?.currentSelection?.()
    if (typeof candidate !== 'object' || candidate === null) return undefined
    const record = candidate as { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
    if (typeof record.provider !== 'string' || typeof record.model !== 'string') return undefined
    return {
      provider: record.provider,
      model: record.model,
      ...typeof record.reasoningEffort === 'string' ? { reasoningEffort: record.reasoningEffort } : {},
    }
  }

  #flushAssistantEnd(runtime: MirrorRuntime, remoteSeq: number): void {
    const pending = runtime.pendingAssistantEnds.get(remoteSeq)
    if (pending === undefined) return
    const localSeq = runtime.remoteToLocalSeq.get(remoteSeq)
    if (localSeq === undefined) return
    runtime.pendingAssistantEnds.delete(remoteSeq)
    if (pending.outcome?.kind !== 'committed') {
      this.#emitAssistant(runtime, pending)
      return
    }
    this.#emitAssistant(runtime, {
      ...pending,
      outcome: { ...pending.outcome, seq: localSeq },
    })
  }

  #emitAssistant(runtime: MirrorRuntime, frame: RemoteAssistantFrame): void {
    try {
      const emit = this.#ctx.emit as unknown as (name: string, payload: unknown) => void
      const offset = runtime.record.turnOffset
      if (offset === null) return
      const local = {
        ...frame,
        ...offset && frame.turn !== undefined ? { turn: frame.turn - offset } : {},
        ...runtime.stepOffset && frame.step !== undefined ? { step: frame.step - runtime.stepOffset } : {},
      }
      emit.call(this.#ctx, 'agent/assistant-stream', { agent: runtime.agent, frame: local })
    } catch (error) {
      this.#ctx.logger.warn(
        'dsh-remote-local: local assistant frame %s failed: %s',
        runtime.record.remoteSessionId,
        String(error),
      )
    }
  }

  #startAssistantStream(runtime: MirrorRuntime): void {
    if (runtime.stopped || this.#disposed || runtime.assistant !== undefined) return
    const controller = new AbortController()
    runtime.assistant = controller
    void this.#followAssistant(runtime, controller.signal).finally(() => {
      if (runtime.assistant === controller) runtime.assistant = undefined
    })
  }

  async #followAssistant(runtime: MirrorRuntime, signal: AbortSignal): Promise<void> {
    try {
      for await (const frame of this.#hosts.followAssistantFrames(
        runtime.record.hostId,
        runtime.record.remoteSessionId,
        signal,
      )) {
        if (runtime.stopped || this.#disposed || signal.aborted) return
        if (frame.type === 'start') {
          runtime.awaitingStarted = true
          this.#setRunning(runtime, true)
          const start = frame as RemoteAssistantFrame & { startedAfterSeq?: number }
          const startedAfterSeq = typeof start.startedAfterSeq === 'number'
            ? runtime.remoteToLocalSeq.get(start.startedAfterSeq) ?? Math.max(0, runtime.session.seq - 1)
            : Math.max(0, runtime.session.seq - 1)
          runtime.assistantAttempt = {
            attemptId: start.attemptId,
            revision: start.revision,
            turn: start.turn ?? runtime.latestTurn,
            step: start.step ?? 0,
            index: 0,
            ended: false,
            settled: false,
            emitted: false,
          }
          const stepKey = `${runtime.assistantAttempt.turn}:${runtime.assistantAttempt.step}`
          if (runtime.durableAssistantSteps.has(stepKey)) {
            runtime.assistantAttempt.settled = true
            continue
          }
          runtime.assistantAttempt.emitted = true
          this.#emitAssistant(runtime, { ...start, startedAfterSeq } as RemoteAssistantFrame)
          continue
        }
        if (frame.type === 'chunk') {
          // Transient tool-call cards are completed by the durable assistant
          // message + tool/result pair. Forwarding partial tool-call chunks
          // leaves a second card stuck in "preparing" when the durable
          // settlement replaces only the first one.
          const chunkType = (frame.chunk as { type?: unknown } | undefined)?.type
          if (chunkType !== 'tool-call-delta') {
            const attempt = runtime.assistantAttempt
            if (attempt === undefined) {
              this.#emitAssistant(runtime, frame)
              continue
            }
            if (!attempt.emitted || attempt.settled) continue
            const forwarded = { ...frame, index: attempt.index } as RemoteAssistantFrame
            attempt.index += 1
            this.#emitAssistant(runtime, forwarded)
          }
          continue
        }
        const outcome = frame.outcome
        if (outcome === undefined) return
        let endFrame = frame
        if (runtime.assistantAttempt?.attemptId === frame.attemptId) {
          if (runtime.assistantAttempt.ended) continue
          if (!runtime.assistantAttempt.emitted) continue
          runtime.assistantAttempt.ended = true
          endFrame = { ...frame, index: runtime.assistantAttempt.index } as RemoteAssistantFrame
        }
        if (outcome.kind !== 'committed') {
          this.#emitAssistant(runtime, endFrame)
          continue
        }
        const localSeq = runtime.remoteToLocalSeq.get(outcome.seq)
        if (localSeq === undefined) {
          runtime.pendingAssistantEnds.set(outcome.seq, endFrame)
          continue
        }
        this.#emitAssistant(runtime, {
          ...endFrame,
          outcome: { ...outcome, seq: localSeq },
        })
      }
    } catch (error) {
      if (signal.aborted || runtime.stopped || this.#disposed) return
      this.#ctx.logger.warn(
        'dsh-remote-local: assistant stream %s failed: %s',
        runtime.record.remoteSessionId,
        error instanceof Error ? error.message : String(error),
      )
    }
  }

  #setRunning(runtime: MirrorRuntime, running: boolean): void {
    if (runtime.running === running) return
    runtime.running = running
    if (!running) {
      for (const waiter of runtime.waiters.splice(0)) waiter()
    }
    try {
      const emit = this.#ctx.emit as unknown as (name: string, payload: unknown) => void
      emit.call(this.#ctx, 'agent/status', {
        agent: runtime.agent,
        status: running ? 'running' : 'idle',
      })
    } catch (error) {
      this.#ctx.logger.warn(
        'dsh-remote-local: local agent status %s failed: %s',
        runtime.record.remoteSessionId,
        String(error),
      )
    }
  }

  async #attach(workspace: Workspace | undefined, sessionId: SessionId): Promise<void> {
    if (workspace === undefined) return
    try {
      await workspace.attachSession(sessionId)
    } catch (error) {
      this.#ctx.logger.debug('dsh-remote-local: attach mirror %s failed: %s', sessionId, String(error))
    }
  }

  async #archive(sessionId: SessionId): Promise<void> {
    try {
      await this.#workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
    } catch (error) {
      // Missing/active sessions are left alone; the new mirror is still usable.
      this.#ctx.logger.debug('dsh-remote-local: archive %s failed: %s', sessionId, String(error))
    }
  }

  /** Repair sessions left orphaned by removals persisted before archival existed. */
  async #archiveRemovedSessions(): Promise<void> {
    const archived = new Set(this.#workspaceRegistry.archivedSessionIds)
    for (const record of Object.values(this.#state.workspaces)) {
      if (!record.removed) continue
      for (const session of Object.values(this.#state.sessions)) {
        if (session.hostId !== record.hostId || session.anchor !== record.anchor) continue
        const id = session.localSessionId as SessionId
        if (!archived.has(id)) await this.#archive(id)
      }
    }
  }

  #anchorFor(workspace: Workspace): string {
    for (const record of Object.values(this.#state.workspaces)) {
      if (record.localWorkspaceId === String(workspace.id)) return record.anchor
    }
    return join(this.#config.stateDir, 'anchors', safe(String(workspace.id)))
  }

  async #load(): Promise<void> {
    try {
      const raw = await readFile(join(this.#config.stateDir, 'mirrors.json'), 'utf8')
      const parsed = JSON.parse(raw) as Partial<MirrorState>
      if (parsed.version === MIRROR_VERSION && parsed.sessions !== undefined && parsed.workspaces !== undefined) {
        this.#state = {
          version: MIRROR_VERSION,
          sessions: parsed.sessions,
          archivedChildren: parsed.archivedChildren,
          workspaces: parsed.workspaces,
          testHidden: Array.isArray(parsed.testHidden) ? parsed.testHidden : [],
        }
        // Older test-hiding code removed native rows but retained their ids.
        // Normalize those plugin-owned deletions before checking for user removal.
        for (const ref of this.#state.testHidden) {
          const workspace = this.#state.workspaces[ref]
          if (workspace !== undefined) workspace.localWorkspaceId = undefined
        }
      }
    } catch {
      // First run or a corrupt cache: rebuild from connected hosts.
    }
  }

  async #save(): Promise<void> {
    const snapshot = `${JSON.stringify(this.#state, null, 2)}\n`
    const task = this.#saveQueue.then(async () => {
      await mkdir(this.#config.stateDir, { recursive: true })
      const path = join(this.#config.stateDir, 'mirrors.json')
      const temp = `${path}.${randomUUID()}.tmp`
      await writeFile(temp, snapshot, { mode: 0o600 })
      await rename(temp, path)
    })
    this.#saveQueue = task.then(() => undefined, () => undefined)
    return task
  }
}

function appendRemoteEvent(
  session: Session,
  event: RemoteSessionEvent,
  runtime: MirrorRuntime,
): number | undefined {
  // The remote user message carries the remote request id. Reuse the local
  // optimistic message instead so the client settles its pending submission,
  // and keep the remote event's position in the turn.
  if (event.type === 'user/message' && runtime.pendingUsers.length > 0) {
    const text = contentText(event.data)
    const index = runtime.pendingUsers.findIndex(item => contentText(item.message) === text)
    if (index >= 0) {
      const pending = runtime.pendingUsers.splice(index, 1)[0]!
      if (pending.localSeq >= 0) return pending.localSeq
      session.append('user/message', messageData(pending.message) as never, { surfaceOp: 'append' } as never)
      return session.seq - 1
    }
  }
  const append = session.append.bind(session) as (...args: unknown[]) => unknown
  if (SURFACE_TYPES.has(event.type)) {
    const opts = {
      surfaceOp: event.surfaceOp ?? 'append',
      ...event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs },
    }
    append(event.type, event.data, opts)
  } else {
    append(event.type, event.data)
  }
  return undefined
}

function messageData(message: unknown): unknown {
  if (typeof message !== 'object' || message === null) return message
  const record = message as { id?: unknown; role?: unknown; content?: unknown; source?: unknown }
  return {
    ...typeof record.id === 'string' ? { id: record.id } : { id: `msg-${randomUUID()}` },
    role: 'user',
    content: Array.isArray(record.content) ? record.content : [],
    source: record.source ?? { kind: 'user' },
  }
}

function modelOptions(events: readonly RemoteSessionEvent[]): MirrorAgent['options'] {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'request/header') continue
    const data = event.data as { config?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown } }
    if (typeof data.config?.provider === 'string' && typeof data.config.model === 'string') {
      return {
        provider: data.config.provider,
        model: data.config.model,
        ...typeof data.config.reasoningEffort === 'string' ? { reasoningEffort: data.config.reasoningEffort } : {},
      }
    }
  }
  return { provider: 'deepseek-official', model: 'deepseek-flash' }
}

function latestSelection(session: Session): { provider: string; model: string; reasoningEffort?: string } | undefined {
  const events = session.snapshotEvents()
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    const record = event as unknown as { type?: string; data?: { provider?: unknown; model?: unknown; reasoningEffort?: unknown } }
    if (record.type !== 'model/selection') continue
    const data = record.data ?? {}
    if (typeof data.provider === 'string' && typeof data.model === 'string') {
      return {
        provider: data.provider,
        model: data.model,
        ...typeof data.reasoningEffort === 'string' ? { reasoningEffort: data.reasoningEffort } : {},
      }
    }
  }
  return undefined
}

function latestRemoteSandboxMode(events: readonly RemoteSessionEvent[]): 'read-only' | 'workspace-write' | 'danger-full-access' | undefined {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event === undefined || event.type !== 'sandbox/mode') continue
    const mode = (event.data as { mode?: unknown }).mode
    if (mode === 'read-only' || mode === 'workspace-write' || mode === 'danger-full-access') return mode
  }
  return undefined
}

function messageIdentityOf(message: unknown): string | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  const id = (message as { id?: unknown }).id
  return typeof id === 'string' && id !== '' ? id : undefined
}

function isUserPromptMessage(message: unknown): boolean {
  if (typeof message !== 'object' || message === null) return false
  const record = message as { role?: unknown; source?: unknown }
  if (record.role !== 'user') return false
  if (record.source === undefined) return true
  return typeof record.source === 'object' && record.source !== null
    && (record.source as { kind?: unknown }).kind === 'user'
}

function promptParts(message: unknown): Array<{ type: 'text'; text: string } | { type: 'image'; attachment: unknown; name?: string }> {
  if (typeof message !== 'object' || message === null) return []
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return []
  const parts: Array<{ type: 'text'; text: string } | { type: 'image'; attachment: unknown; name?: string }> = []
  for (const part of content) {
    if (typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text') {
      const text = (part as { text?: unknown }).text
      if (typeof text === 'string' && text.trim() !== '') parts.push({ type: 'text', text })
      continue
    }
    if (typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'image') {
      const attachment = (part as { attachment?: unknown }).attachment
      if (attachment === undefined) continue
      const name = (attachment as { name?: unknown }).name
      parts.push({ type: 'image', attachment, ...typeof name === 'string' ? { name } : {} })
    }
  }
  return parts
}

function contentText(message: unknown): string {
  if (typeof message === 'string') return message
  if (typeof message !== 'object' || message === null) return ''
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return ''
  const texts: string[] = []
  for (const part of content) {
    if (typeof part === 'string') texts.push(part)
    else if (typeof part === 'object' && part !== null && (part as { type?: unknown }).type === 'text') {
      const text = (part as { text?: unknown }).text
      if (typeof text === 'string') texts.push(text)
    }
  }
  return texts.join('\n').trim()
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return path
  }
}

function key(hostId: string, sessionId: string): string {
  return `${hostId}:${sessionId}`
}

function safe(value: string): string {
  return createHash('sha1').update(value).digest('hex').slice(0, 16)
}
