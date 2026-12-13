import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionHeader, SessionId } from '@deepseek-ai/dsh-session'

type Meta = Partial<Pick<SessionHeader, 'cwd' | 'createdAt' | 'agentPreset' | 'origin' | 'parentSession'>>
interface Options {
  meta: Meta
  seed?: readonly SessionEvent[]
}

// The 0.2 SDK has no sessionData module. Keep the cross-version boundary
// here, including ownership of the writer introduced in 0.3.
interface Writer {
  flush(): Promise<void>
  close(): Promise<void>
}
interface SessionData {
  create(id: SessionId, meta: Meta, options: Pick<Options, 'seed'>): Promise<Writer>
  open(id: SessionId, options: { mode: 'write' }): Promise<Writer>
}
interface Store {
  create?(id: SessionId, options: Options): Session
  prepare(data: Writer, options: { mode: 'create' | 'restore' }): Session
  enter(session: Session): () => void
  announce(session: Session): void
}

/** Own the new store's sessions separately from their replaceable Agent façades. */
export class MirrorSessions {
  readonly #owned = new Map<Session, () => Promise<void>>()
  readonly #pending = new Set<Promise<unknown>>()
  #disposed = false

  constructor(private readonly ctx: Context) {}

  async #track<T>(open: () => Promise<T>): Promise<T> {
    if (this.#disposed) throw new Error('mirror service disposed')
    const task = open()
    this.#pending.add(task)
    try { return await task } finally { this.#pending.delete(task) }
  }

  create(id: SessionId, options: Options): Promise<Session> {
    return this.#track(() => this.#create(id, options))
  }

  async #create(id: SessionId, options: Options): Promise<Session> {
    const store = this.ctx.get('sessions') as unknown as Store
    if (store.create) return store.create(id, options)
    const data = this.#data()
    return this.#publish(store, await data.create(id, options.meta, { seed: options.seed }), 'create')
  }

  /** Open only a known mirror id. Never overwrite a corrupt or busy log. */
  restore(id: SessionId): Promise<Session | undefined> {
    return this.#track(() => this.#restore(id))
  }

  async #restore(id: SessionId): Promise<Session | undefined> {
    const store = this.ctx.get('sessions') as unknown as Store
    if (store.create) return undefined
    const persistence = this.ctx.get('sessionPersistence' as never) as
      { stat(id: SessionId): Promise<unknown> } | undefined
    if (await persistence?.stat(id) === undefined) return undefined
    if (this.#disposed) throw new Error('mirror service disposed')
    return this.#publish(store, await this.#data().open(id, { mode: 'write' }), 'restore')
  }

  #data(): SessionData {
    const data = this.ctx.get('sessionData' as never) as SessionData | undefined
    if (!data) throw new Error('dsh-remote-local: sessionData service is unavailable')
    return data
  }

  async #publish(store: Store, data: Writer, mode: 'create' | 'restore'): Promise<Session> {
    let detach: (() => void) | undefined
    try {
      const session = store.prepare(data, { mode })
      // Flush seed/resume markers once, before the live persistence listener
      // takes over. Flushing the data directly after entry duplicates events.
      await data.flush()
      if (this.#disposed) throw new Error('mirror service disposed during session preparation')
      detach = store.enter(session)
      store.announce(session)
      this.#owned.set(session, async () => {
        try { detach?.() } finally { await data.close() }
      })
      return session
    } catch (error) {
      try { detach?.() } finally { await data.close() }
      throw error
    }
  }

  async release(session: Session): Promise<void> {
    const close = this.#owned.get(session)
    this.#owned.delete(session)
    if (!close) return
    const task = close()
    this.#pending.add(task)
    try { await task } finally { this.#pending.delete(task) }
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    await Promise.allSettled([...this.#pending])
    const results = await Promise.allSettled([...this.#owned.keys()].map(session => this.release(session)))
    const failures = results.filter(result => result.status === 'rejected')
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'mirror session cleanup failed')
  }
}
