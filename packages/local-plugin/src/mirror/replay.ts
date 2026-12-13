import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type { RemoteSessionEvent } from '@dsh-remote/protocol'

/** A restored tail can start anywhere, and local markers, prompts and
 * filtered events preclude matching by array index. Match retained events
 * from the newest end, without assigning a sequence to any unread suffix. */
export function restoreReferences(
  references: Map<number, number>,
  local: readonly SessionEvent[],
  remote: readonly RemoteSessionEvent[],
  cursor: number,
  offset: number,
): void {
  const positions = new Map<string, number[]>()
  for (const event of local) {
    const key = referenceKey(event, 0)
    const list = positions.get(key)
    if (list) list.push(event.seq)
    else positions.set(key, [event.seq])
  }
  for (let i = remote.length - 1; i >= 0; --i) {
    const event = remote[i]!
    if (event.seq >= cursor || isMirrorNoise(event)) continue
    const seq = positions.get(referenceKey(event, offset))?.pop()
    if (seq !== undefined) references.set(event.seq, seq)
  }
}

function referenceKey(event: { type: string; data: unknown }, offset: number): string {
  const data = event.data as { turn?: number; step?: number; commandId?: string; callId?: string; content?: unknown } | null
  // Optimistic messages retain a local id even when the remote id differs.
  return JSON.stringify([event.type, data?.turn === undefined ? null : data.turn - offset,
    data?.step, data?.commandId, data?.callId, event.type === 'user/message' ? data?.content : null])
}

export function remapRemoteEvent(
  event: RemoteSessionEvent,
  remoteToLocal: ReadonlyMap<number, number>,
  turnOffset: number,
  localEvents: () => readonly SessionEvent[],
  stepOffset = 0,
): RemoteSessionEvent | undefined {
  // V4 verifies relationships again when a saved log is opened. A title may
  // only cite retained human prompts, and a trimmed log starts at turn one.
  let data = event.data
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    if ((event.type === 'session/title' || event.type === 'session/title-llm-request')
      && Array.isArray(data.messageSeqs)) {
      const messageSeqs: number[] = []
      const local = localEvents()
      for (const seq of data.messageSeqs) {
        const mapped = typeof seq === 'number' ? remoteToLocal.get(seq) : undefined
        if (mapped === undefined || messageSeqs.includes(mapped)) return undefined
        const source = local[mapped]
        if (source?.type !== 'user/message' || source.data.source?.kind !== 'user') return undefined
        messageSeqs.push(mapped)
      }
      data = { ...data, messageSeqs }
    } else if (event.type === 'developer/message' && typeof data.headerSeq === 'number') {
      const headerSeq = remoteToLocal.get(data.headerSeq)
      if (headerSeq === undefined || localEvents()[headerSeq]?.type !== 'request/header') return undefined
      data = { ...data, headerSeq }
    } else if (event.type === 'command/done') {
      const { commandId, sourceEventSeq, ...rest } = data
      if (typeof commandId !== 'string' || !localEvents().some(e =>
        String(e.type) === 'command/run' && (e.data as { commandId?: string }).commandId === commandId)) return undefined
      const source = typeof sourceEventSeq === 'number' ? remoteToLocal.get(sourceEventSeq) : undefined
      data = { ...rest, commandId, ...source === undefined ? {} : { sourceEventSeq: source } }
    }
    if (turnOffset && typeof data.turn === 'number') {
      // A late update to a tool from before the retained window has no
      // local turn or call to attach to.
      if (event.type === 'tool/result' && data.turn <= turnOffset) return undefined
      data = { ...data, turn: data.turn - turnOffset }
    }
    if (stepOffset && typeof data.step === 'number') data = { ...data, step: data.step - stepOffset }
  }
  // Remote replacement ranges are defined in the remote log's sequence space.
  // A mirror can omit events (prefix trimming, local-only optimistic messages,
  // non-surface events), so replaying the original replacement can target a
  // node that is no longer the current local surface. Append the replacement as
  // a fresh surface event instead of risking the whole history projection.
  const hadReplacement = typeof event.surfaceOp === 'object'
  const sourceEventSeqs = hadReplacement
    ? undefined
    : event.sourceEventSeqs
      ?.map(seq => remoteToLocal.get(seq))
      .filter((seq): seq is number => seq !== undefined)
  return {
    seq: event.seq,
    type: event.type,
    time: event.time,
    data,
    ...sourceEventSeqs === undefined || sourceEventSeqs.length === 0 ? {} : { sourceEventSeqs },
    ...hadReplacement ? { surfaceOp: 'append' as const } : event.surfaceOp === undefined ? {} : { surfaceOp: event.surfaceOp },
  }
}

export function isMirrorNoise(event: RemoteSessionEvent): boolean {
  // The store owns the local seed boundary, including inherited markers.
  if (event.type === 'session/end-seed') return true
  // Delivery receipts belong to the remote uploader. Their sessionId and
  // throughSeq are invalid in the local log, even when both sides use V4.
  if (event.type === 'session-log-deepseek/delivery-accepted') return true
  // A remote surface replacement can arrive after its step has ended.
  // Retain the original tool result instead of appending a second result.
  if (event.type === 'tool/result' && typeof event.surfaceOp === 'object') return true
  // Inbox splices are projections of remote pending input, and compaction
  // events describe the remote context window, not the conversation. Neither
  // has a local counterpart.
  if (event.type === 'agent/inbox/spliced' || event.type.startsWith('compaction/')) return true
  // Remote DSH injects context as user/message events with non-human sources
  // (compaction checkpoint, instructions, runtime context, skill catalog).
  // Replaying those into the local transcript corrupts its prompts and can
  // stall the mirror on a large synthetic message.
  if (event.type === 'user/message') {
    const source = (event.data as { source?: { kind?: unknown } }).source
    return source?.kind !== 'user'
  }
  return false
}
