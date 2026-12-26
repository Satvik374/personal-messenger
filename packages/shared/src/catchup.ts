import type { Message, SyncResult } from './types.js'

/** The one server call catch-up needs. `ApiClient` satisfies this directly. */
export interface CatchUpSource {
  sync(since: number, conversationId?: string): Promise<SyncResult>
}

export interface CatchUpOptions {
  /** Safety cap so a broken cursor can never loop forever. */
  maxPages?: number
}

export const DEFAULT_MAX_CATCH_UP_PAGES = 20

export interface MergeCatchUpOptions {
  /** Drop old settled messages first. Used when the server says the cursor was stale. */
  replace?: boolean
}

/**
 * Add messages received from `/sync` to a thread that is already on screen.
 * Server ids win over duplicates, the list stays in id order, and a pending
 * optimistic bubble is replaced by the stored copy with the same client id.
 */
export function mergeCatchUp(
  existing: Message[],
  incoming: Message[],
  options: MergeCatchUpOptions = {},
): Message[] {
  const result = options.replace ? existing.filter((message) => message.id <= 0) : [...existing]
  const seen = new Set<number>()
  for (const message of result) {
    if (message.id > 0) seen.add(message.id)
  }

  for (const message of incoming) {
    if (!message || message.id <= 0 || seen.has(message.id)) continue
    const pendingIndex = message.clientId
      ? result.findIndex((item) => item.id <= 0 && item.clientId === message.clientId)
      : -1
    if (pendingIndex >= 0) result[pendingIndex] = message
    else result.push(message)
    seen.add(message.id)
  }

  const settled = result.filter((message) => message.id > 0).sort((a, b) => a.id - b.id)
  const pending = result.filter((message) => message.id <= 0)
  return [...settled, ...pending]
}

export interface CatchUpScopeResult {
  messages: Message[]
  cursor: number
  complete: boolean
  reset: boolean
}

function normalizeCursor(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
}

/**
 * Fetch every message in one scope newer than `since`, following the server
 * cursor until the gap is closed or the page cap is hit. `conversationId` null
 * means every conversation the user belongs to (the inbox/list scope).
 *
 * If the server answers `reset: true` (the client cursor is ahead of the server,
 * for example after a database restore), the cursor is allowed to move backwards.
 */
export async function catchUpScope(
  source: CatchUpSource,
  conversationId: string | null,
  since: number,
  options: CatchUpOptions = {},
): Promise<CatchUpScopeResult> {
  const maxPages = Math.max(1, options.maxPages ?? DEFAULT_MAX_CATCH_UP_PAGES)
  let cursor = normalizeCursor(since)
  const messages: Message[] = []
  let reset = false

  for (let page = 0; page < maxPages; page++) {
    const result = await source.sync(cursor, conversationId ?? undefined)
    const incoming = Array.isArray(result.messages) ? result.messages : []
    const pageReset = result.reset === true
    if (pageReset) reset = true

    let next = cursor
    for (const message of incoming) {
      if (message && message.id > next) next = message.id
      messages.push(message)
    }
    if (Number.isFinite(result.cursor) && result.cursor > next) next = result.cursor

    if (pageReset) {
      // Trust the reset page even when its cursor is lower than the old stale one.
      let pageNext = normalizeCursor(result.cursor)
      for (const message of incoming) {
        if (message && message.id > pageNext) pageNext = message.id
      }
      next = pageNext
    }

    const progressed = pageReset ? incoming.length > 0 || next < cursor : next > cursor
    cursor = next
    if (!result.hasMore) return { messages, cursor, complete: true, reset }
    if (!progressed) return { messages, cursor, complete: false, reset }
  }

  return { messages, cursor, complete: false, reset }
}

export async function catchUpConversation(
  source: CatchUpSource,
  conversationId: string,
  since: number,
  options: CatchUpOptions = {},
): Promise<CatchUpScopeResult> {
  return catchUpScope(source, conversationId, since, options)
}

export interface ReconnectCatchUpResult {
  /** All conversations the user belongs to; also refreshes the conversation list. */
  inbox: CatchUpScopeResult
  /** Conversation that was open when the reconnect started, if any. */
  openConversationId: string | null
  open: CatchUpScopeResult | null
}

export interface CatchUpBatch {
  conversationId: string
  messages: Message[]
  reset: boolean
  lastMessage: Message | null
}

/** Group catch-up messages by conversation, remove duplicates and sort by id. */
export function collectCatchUpBatches(result: ReconnectCatchUpResult): CatchUpBatch[] {
  const grouped = new Map<string, { byId: Map<number, Message>; reset: boolean }>()
  const ensure = (conversationId: string) => {
    let entry = grouped.get(conversationId)
    if (!entry) {
      entry = { byId: new Map(), reset: false }
      grouped.set(conversationId, entry)
    }
    return entry
  }
  const add = (messages: Message[], reset: boolean) => {
    for (const message of messages) {
      if (!message || message.id <= 0) continue
      const entry = ensure(message.conversationId)
      if (reset) entry.reset = true
      if (!entry.byId.has(message.id)) entry.byId.set(message.id, message)
    }
  }

  add(result.inbox.messages, result.inbox.reset)
  if (result.open && result.openConversationId) {
    add(result.open.messages, result.open.reset)
    if (result.open.reset) ensure(result.openConversationId).reset = true
  }

  return [...grouped.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([conversationId, entry]) => {
      const messages = [...entry.byId.values()].sort((a, b) => a.id - b.id)
      return {
        conversationId,
        messages,
        reset: entry.reset,
        lastMessage: messages.at(-1) ?? null,
      }
    })
}

export interface CatchUpApplyContext {
  /** Active chat right now, when the result is applied (not when it started). */
  activeConversationId: string | null
  selfUserId: string
  /** Last message id per conversation from the latest ready event. */
  baselines?: Record<string, number>
}

export interface CatchUpApplyPlan {
  /** True when the global inbox cursor was stale and old loaded threads should be cleared. */
  resetAll: boolean
  batches: CatchUpBatch[]
  readReceipts: Array<{ conversationId: string; messageId: number }>
  /** Individual messages that should add 1 to unread (deduped by the caller). */
  unreadMessages: Array<{ conversationId: string; messageId: number }>
}

/**
 * Turn raw sync results into UI actions. Uses the active chat at apply time, so a
 * chat switch during catch-up does not mark the wrong thread read.
 */
export function planCatchUpApply(
  result: ReconnectCatchUpResult,
  context: CatchUpApplyContext,
): CatchUpApplyPlan {
  const resetAll = result.inbox.reset === true
  const batches = collectCatchUpBatches(result).map((batch) => ({
    ...batch,
    reset: batch.reset || resetAll,
  }))
  const readReceipts: CatchUpApplyPlan['readReceipts'] = []
  const unreadMessages: CatchUpApplyPlan['unreadMessages'] = []
  const baselines = context.baselines ?? {}

  for (const batch of batches) {
    const active = context.activeConversationId === batch.conversationId
    if (active) {
      if (batch.lastMessage) {
        readReceipts.push({
          conversationId: batch.conversationId,
          messageId: batch.lastMessage.id,
        })
      }
      continue
    }

    const floor = batch.reset ? 0 : (baselines[batch.conversationId] ?? 0)
    for (const message of batch.messages) {
      if (message.senderId === context.selfUserId) continue
      if (message.id <= floor) continue
      unreadMessages.push({ conversationId: batch.conversationId, messageId: message.id })
    }
  }

  return { resetAll, batches, readReceipts, unreadMessages }
}

export interface CatchUpCursorState {
  listCursor: number
  conversationCursors: Record<string, number>
}

/** Advance cursors after a successful reconnect catch-up, including stale-cursor resets. */
export function advanceCursors(
  current: CatchUpCursorState,
  result: ReconnectCatchUpResult,
): CatchUpCursorState {
  const conversationCursors: Record<string, number> = result.inbox.reset
    ? {}
    : { ...current.conversationCursors }
  const listCursor = result.inbox.reset
    ? normalizeCursor(result.inbox.cursor)
    : Math.max(normalizeCursor(current.listCursor), normalizeCursor(result.inbox.cursor))

  for (const batch of collectCatchUpBatches(result)) {
    const highest = batch.messages.reduce((max, message) => Math.max(max, message.id), 0)
    if (batch.reset) conversationCursors[batch.conversationId] = highest
    else conversationCursors[batch.conversationId] = Math.max(conversationCursors[batch.conversationId] ?? 0, highest)
  }

  if (result.open && result.openConversationId) {
    const openCursor = normalizeCursor(result.open.cursor)
    conversationCursors[result.openConversationId] = result.open.reset
      ? openCursor
      : Math.max(conversationCursors[result.openConversationId] ?? 0, openCursor)
  }

  return { listCursor, conversationCursors }
}

export interface ReconnectCatchUpHandlers {
  selfUserId: string
  getActiveConversationId(): string | null
  getBaselines(): Record<string, number>
  getCursors(): CatchUpCursorState
  setCursors(next: CatchUpCursorState): void
  apply(plan: CatchUpApplyPlan): void
  onError?(error: unknown): void
}

export interface ReconnectCatchUpController {
  /** Ask for catch-up now. Overlapping calls coalesce into one extra run. */
  reconnect(openConversationId: string | null): Promise<void>
  cancel(): void
  isRunning(): boolean
}

/**
 * Single-flight catch-up controller for reconnects. A reconnect storm never starts
 * overlapping runs: calls that arrive while one run is active collapse into one
 * follow-up run that uses the newest cursors.
 */
export function createReconnectCatchUpController(
  source: CatchUpSource,
  handlers: ReconnectCatchUpHandlers,
  options: CatchUpOptions = {},
): ReconnectCatchUpController {
  let pending: { openConversationId: string | null } | null = null
  let active: Promise<void> | null = null
  let cancelled = false
  let running = false

  async function drain(): Promise<void> {
    running = true
    try {
      while (pending && !cancelled) {
        const request = pending
        pending = null
        const cursors = handlers.getCursors()
        const listCursor = normalizeCursor(cursors.listCursor)
        const openId = request.openConversationId
        const openSince = openId ? normalizeCursor(cursors.conversationCursors[openId] ?? 0) : 0

        try {
          const [inbox, open] = await Promise.all([
            catchUpScope(source, null, listCursor, options),
            openId ? catchUpScope(source, openId, openSince, options) : Promise.resolve(null),
          ])
          if (cancelled) return
          const result: ReconnectCatchUpResult = {
            inbox,
            openConversationId: openId,
            open,
          }
          handlers.setCursors(advanceCursors(cursors, result))
          handlers.apply(
            planCatchUpApply(result, {
              activeConversationId: handlers.getActiveConversationId(),
              selfUserId: handlers.selfUserId,
              baselines: handlers.getBaselines(),
            }),
          )
        } catch (error) {
          if (!cancelled) handlers.onError?.(error)
        }
      }
    } finally {
      running = false
      active = null
    }
  }

  return {
    reconnect(openConversationId: string | null): Promise<void> {
      if (cancelled) return Promise.resolve()
      pending = { openConversationId }
      if (!active) active = drain()
      return active
    },
    cancel(): void {
      cancelled = true
      pending = null
    },
    isRunning(): boolean {
      return running
    },
  }
}
