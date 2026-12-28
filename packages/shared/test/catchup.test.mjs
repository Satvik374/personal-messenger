import test from 'node:test'
import assert from 'node:assert/strict'
import {
  catchUpConversation,
  catchUpScope,
  collectCatchUpBatches,
  createReconnectCatchUpController,
  mergeCatchUp,
  planCatchUpApply,
} from '../dist/index.js'

function message(id, extra = {}) {
  return {
    id,
    conversationId: 'c1',
    senderId: 'u1',
    body: `message ${id}`,
    createdAt: id,
    clientId: null,
    ...extra,
  }
}

function page(messages, hasMore, cursor, reset = false) {
  return {
    messages,
    hasMore,
    cursor: cursor ?? (messages.length ? messages[messages.length - 1].id : 0),
    reset,
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function settle() {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

test('mergeCatchUp adds missed messages in id order without duplicates', () => {
  const existing = [message(1), message(4)]
  const incoming = [message(2), message(3), message(4)]
  const merged = mergeCatchUp(existing, incoming)
  assert.deepEqual(merged.map((item) => item.id), [1, 2, 3, 4])
})

test('mergeCatchUp replaces a pending bubble with the stored copy', () => {
  const pending = message(0, { clientId: 'local-1', body: 'hello' })
  const otherPending = message(0, { clientId: 'local-2', body: 'later' })
  const stored = message(7, { clientId: 'local-1', body: 'hello' })
  const merged = mergeCatchUp([message(5), pending, otherPending], [stored])
  assert.deepEqual(merged.map((item) => item.id), [5, 7, 0])
  assert.equal(merged[1].clientId, 'local-1')
  assert.equal(merged[2].clientId, 'local-2')
  assert.equal(merged.filter((item) => item.clientId === 'local-1').length, 1)
})

test('mergeCatchUp ignores incoming messages without a server id', () => {
  const merged = mergeCatchUp([message(1)], [message(0), message(2)])
  assert.deepEqual(merged.map((item) => item.id), [1, 2])
})

test('mergeCatchUp replace drops old settled messages but keeps optimistic bubbles', () => {
  const pending = message(0, { clientId: 'local-1' })
  const merged = mergeCatchUp([message(1), message(2), pending], [message(1), message(2)], {
    replace: true,
  })
  assert.deepEqual(merged.map((item) => item.id), [1, 2, 0])
  assert.equal(merged[2].clientId, 'local-1')
})

test('catchUpConversation follows hasMore pages with the server cursor', async () => {
  const calls = []
  const pages = [
    page([message(1), message(2)], true, 2),
    page([message(3)], false, 3),
  ]
  const source = {
    async sync(since, conversationId) {
      calls.push([since, conversationId])
      return pages.shift()
    },
  }

  const result = await catchUpConversation(source, 'c1', 0)

  assert.deepEqual(calls, [
    [0, 'c1'],
    [2, 'c1'],
  ])
  assert.deepEqual(result.messages.map((item) => item.id), [1, 2, 3])
  assert.equal(result.cursor, 3)
  assert.equal(result.complete, true)
  assert.equal(result.reset, false)
})

test('catchUpConversation starts from the last seen id and accepts an empty answer', async () => {
  const calls = []
  const source = {
    async sync(since, conversationId) {
      calls.push([since, conversationId])
      return page([], false, since)
    },
  }

  const result = await catchUpConversation(source, 'c9', 41)

  assert.deepEqual(calls, [[41, 'c9']])
  assert.deepEqual(result, { messages: [], cursor: 41, complete: true, reset: false })
})

test('catchUpConversation works when the stored message id is ahead of the cursor', async () => {
  const source = {
    async sync() {
      return page([message(10), message(11)], false, 11)
    },
  }

  const result = await catchUpConversation(source, 'c1', 4)

  assert.deepEqual(result.messages.map((item) => item.id), [10, 11])
  assert.equal(result.cursor, 11)
})

test('catchUpConversation stops when the server says hasMore but does not advance', async () => {
  let calls = 0
  const source = {
    async sync() {
      calls += 1
      return page([], true, 0)
    },
  }

  const result = await catchUpConversation(source, 'c1', 0)

  assert.equal(calls, 1)
  assert.deepEqual(result, { messages: [], cursor: 0, complete: false, reset: false })
})

test('catchUpConversation respects the page cap and reports an incomplete gap', async () => {
  const calls = []
  const source = {
    async sync(since) {
      calls.push(since)
      const id = since + 1
      return page([message(id)], true, id)
    },
  }

  const result = await catchUpConversation(source, 'c1', 0, { maxPages: 2 })

  assert.deepEqual(calls, [0, 1])
  assert.deepEqual(result.messages.map((item) => item.id), [1, 2])
  assert.equal(result.cursor, 2)
  assert.equal(result.complete, false)
})

test('catchUpConversation clamps a bad since value to zero', async () => {
  const calls = []
  const source = {
    async sync(since) {
      calls.push(since)
      return page([], false, since)
    },
  }

  await catchUpConversation(source, 'c1', Number.NaN)
  assert.deepEqual(calls, [0])
})

test('catchUpScope moves a stale cursor backwards when the server answers reset', async () => {
  const calls = []
  const source = {
    async sync(since) {
      calls.push(since)
      return page([message(1), message(2)], false, 2, true)
    },
  }

  const result = await catchUpScope(source, 'c1', 99)

  assert.deepEqual(calls, [99])
  assert.deepEqual(result, {
    messages: [message(1), message(2)],
    cursor: 2,
    complete: true,
    reset: true,
  })
})

test('catchUpScope follows pages after a reset using the new lower cursor', async () => {
  const calls = []
  const pages = [
    page([message(1), message(2)], true, 2, true),
    page([message(3)], false, 3, false),
  ]
  const source = {
    async sync(since) {
      calls.push(since)
      return pages.shift()
    },
  }

  const result = await catchUpScope(source, null, 99)

  assert.deepEqual(calls, [99, 2])
  assert.deepEqual(result.messages.map((item) => item.id), [1, 2, 3])
  assert.equal(result.cursor, 3)
  assert.equal(result.complete, true)
  assert.equal(result.reset, true)
})

test('collectCatchUpBatches merges inbox and open results without duplicates', () => {
  const result = {
    inbox: { messages: [message(11, { conversationId: 'a' }), message(12, { conversationId: 'b' })], cursor: 12, complete: true, reset: false },
    openConversationId: 'a',
    open: { messages: [message(11, { conversationId: 'a' })], cursor: 11, complete: true, reset: false },
  }
  const batches = collectCatchUpBatches(result)
  assert.deepEqual(batches.map((batch) => [batch.conversationId, batch.messages.map((item) => item.id)]), [
    ['a', [11]],
    ['b', [12]],
  ])
})

test('reconnect controller syncs inbox and open chat from old cursors and plans unread', async () => {
  const calls = []
  const source = {
    async sync(since, conversationId) {
      calls.push([since, conversationId ?? null])
      if (conversationId === undefined) {
        return page(
          [
            message(11, { conversationId: 'a', senderId: 'u2' }),
            message(12, { conversationId: 'b', senderId: 'u2' }),
          ],
          false,
          12,
        )
      }
      return page([message(11, { conversationId: 'a', senderId: 'u2' })], false, 11)
    },
  }
  let cursors = { listCursor: 10, conversationCursors: { a: 10, b: 8 } }
  const applied = []
  const controller = createReconnectCatchUpController(source, {
    selfUserId: 'u1',
    getActiveConversationId: () => 'a',
    getBaselines: () => ({ a: 10, b: 8 }),
    getCursors: () => ({ listCursor: cursors.listCursor, conversationCursors: { ...cursors.conversationCursors } }),
    setCursors: (next) => { cursors = next },
    apply: (plan) => applied.push(plan),
  })

  await controller.reconnect('a')

  assert.deepEqual(calls, [
    [10, null],
    [10, 'a'],
  ])
  assert.equal(applied.length, 1)
  const plan = applied[0]
  assert.deepEqual(plan.batches.map((batch) => [batch.conversationId, batch.messages.map((item) => item.id)]), [
    ['a', [11]],
    ['b', [12]],
  ])
  assert.deepEqual(plan.readReceipts, [{ conversationId: 'a', messageId: 11 }])
  assert.deepEqual(plan.unreadMessages, [{ conversationId: 'b', messageId: 12 }])
  assert.deepEqual(cursors, { listCursor: 12, conversationCursors: { a: 11, b: 12 } })
})

test('reconnect storm never overlaps runs and coalesces waiting reconnects', async () => {
  const pending = []
  const source = {
    sync(since, conversationId) {
      const entry = { since, conversationId: conversationId ?? null, ...deferred() }
      pending.push(entry)
      return entry.promise
    },
  }
  let cursors = { listCursor: 10, conversationCursors: { a: 10 } }
  const applied = []
  const controller = createReconnectCatchUpController(source, {
    selfUserId: 'u1',
    getActiveConversationId: () => 'a',
    getBaselines: () => ({ a: 10 }),
    getCursors: () => ({ listCursor: cursors.listCursor, conversationCursors: { ...cursors.conversationCursors } }),
    setCursors: (next) => { cursors = next },
    apply: (plan) => applied.push(plan),
  })

  const first = controller.reconnect('a')
  const second = controller.reconnect('a')
  const third = controller.reconnect('a')

  // One inbox call and one open call are in flight, not one pair per ready event.
  assert.equal(pending.length, 2)
  assert.equal(pending.filter((entry) => entry.conversationId === null).length, 1)
  assert.equal(pending.filter((entry) => entry.conversationId === 'a').length, 1)

  for (const entry of pending) {
    entry.resolve(
      entry.conversationId === null
        ? page([message(11, { conversationId: 'a', senderId: 'u2' })], false, 11)
        : page([message(11, { conversationId: 'a', senderId: 'u2' })], false, 11),
    )
  }
  await settle()

  // The two waiting calls collapsed into one follow-up run, starting at the new cursor.
  assert.equal(pending.length, 4)
  assert.deepEqual(
    pending.slice(2).map((entry) => [entry.since, entry.conversationId]),
    [
      [11, null],
      [11, 'a'],
    ],
  )
  for (const entry of pending.slice(2)) {
    entry.resolve(page([], false, entry.since))
  }
  await Promise.all([first, second, third])

  assert.equal(pending.length, 4)
  assert.equal(applied.length, 2)
  assert.equal(controller.isRunning(), false)
  assert.deepEqual(cursors, { listCursor: 11, conversationCursors: { a: 11 } })
})

test('open chat switch during catch-up marks the new chat read and leaves the old chat unread', async () => {
  const pending = []
  const source = {
    sync(since, conversationId) {
      const entry = { since, conversationId: conversationId ?? null, ...deferred() }
      pending.push(entry)
      return entry.promise
    },
  }
  let active = 'a'
  const applied = []
  const controller = createReconnectCatchUpController(source, {
    selfUserId: 'u1',
    getActiveConversationId: () => active,
    getBaselines: () => ({ a: 5, b: 8 }),
    getCursors: () => ({ listCursor: 5, conversationCursors: { a: 5, b: 8 } }),
    setCursors: () => undefined,
    apply: (plan) => applied.push(plan),
  })

  const run = controller.reconnect('a')
  // The user opens chat b while the sync calls are still in flight.
  active = 'b'
  pending[0].resolve(
    page(
      [
        message(11, { conversationId: 'a', senderId: 'u2' }),
        message(12, { conversationId: 'b', senderId: 'u2' }),
      ],
      false,
      12,
    ),
  )
  pending[1].resolve(page([message(11, { conversationId: 'a', senderId: 'u2' })], false, 11))
  await run

  const plan = applied[0]
  assert.deepEqual(plan.batches.map((batch) => [batch.conversationId, batch.messages.map((item) => item.id)]), [
    ['a', [11]],
    ['b', [12]],
  ])
  assert.deepEqual(plan.readReceipts, [{ conversationId: 'b', messageId: 12 }])
  assert.deepEqual(plan.unreadMessages, [{ conversationId: 'a', messageId: 11 }])
})

test('stale cursor resets old state and the next reconnect uses the new cursor', async () => {
  const calls = []
  let phase = 0
  const source = {
    async sync(since, conversationId) {
      calls.push([since, conversationId ?? null])
      if (phase === 0) {
        return page(
          [
            message(1, { conversationId: 'a', senderId: 'u2' }),
            message(2, { conversationId: 'a', senderId: 'u2' }),
          ],
          false,
          2,
          true,
        )
      }
      return conversationId === undefined
        ? page([message(3, { conversationId: 'a', senderId: 'u2' })], false, 3)
        : page([], false, since)
    },
  }
  let cursors = { listCursor: 99, conversationCursors: { a: 99 } }
  const applied = []
  const controller = createReconnectCatchUpController(source, {
    selfUserId: 'u1',
    getActiveConversationId: () => 'a',
    getBaselines: () => ({ a: 2 }),
    getCursors: () => ({ listCursor: cursors.listCursor, conversationCursors: { ...cursors.conversationCursors } }),
    setCursors: (next) => { cursors = next },
    apply: (plan) => applied.push(plan),
  })

  await controller.reconnect('a')

  assert.equal(applied[0].resetAll, true)
  assert.deepEqual(applied[0].batches.map((batch) => [batch.messages.map((item) => item.id), batch.reset]), [
    [[1, 2], true],
  ])
  assert.deepEqual(applied[0].readReceipts, [{ conversationId: 'a', messageId: 2 }])
  assert.deepEqual(cursors, { listCursor: 2, conversationCursors: { a: 2 } })

  phase = 1
  await controller.reconnect('a')

  assert.deepEqual(calls, [
    [99, null],
    [99, 'a'],
    [2, null],
    [2, 'a'],
  ])
  assert.deepEqual(applied[1].batches.map((batch) => [batch.messages.map((item) => item.id), batch.reset]), [
    [[3], false],
  ])
  assert.deepEqual(cursors, { listCursor: 3, conversationCursors: { a: 3 } })
})

test('sync failure keeps cursors and the next reconnect retries the same gap', async () => {
  const calls = []
  let fail = true
  const source = {
    async sync(since, conversationId) {
      calls.push([since, conversationId ?? null])
      if (fail) throw new Error('offline')
      return page([message(11, { conversationId: 'a', senderId: 'u2' })], false, 11)
    },
  }
  let cursors = { listCursor: 10, conversationCursors: { a: 10 } }
  const errors = []
  const applied = []
  const controller = createReconnectCatchUpController(source, {
    selfUserId: 'u1',
    getActiveConversationId: () => 'a',
    getBaselines: () => ({ a: 10 }),
    getCursors: () => ({ listCursor: cursors.listCursor, conversationCursors: { ...cursors.conversationCursors } }),
    setCursors: (next) => { cursors = next },
    apply: (plan) => applied.push(plan),
    onError: (error) => errors.push(error),
  })

  await controller.reconnect('a')
  assert.equal(errors.length, 1)
  assert.equal(applied.length, 0)
  assert.deepEqual(cursors, { listCursor: 10, conversationCursors: { a: 10 } })

  fail = false
  await controller.reconnect('a')
  assert.equal(applied.length, 1)
  assert.deepEqual(calls, [
    [10, null],
    [10, 'a'],
    [10, null],
    [10, 'a'],
  ])
  assert.deepEqual(cursors, { listCursor: 11, conversationCursors: { a: 11 } })
})

test('planCatchUpApply does not count messages already covered by the ready snapshot', () => {
  const result = {
    inbox: {
      messages: [
        message(9, { conversationId: 'a', senderId: 'u2' }),
        message(12, { conversationId: 'b', senderId: 'u2' }),
        message(13, { conversationId: 'b', senderId: 'u1' }),
      ],
      cursor: 13,
      complete: true,
      reset: false,
    },
    openConversationId: null,
    open: null,
  }
  const plan = planCatchUpApply(result, {
    activeConversationId: null,
    selfUserId: 'u1',
    baselines: { a: 9, b: 10 },
  })
  assert.deepEqual(plan.unreadMessages, [{ conversationId: 'b', messageId: 12 }])
})
