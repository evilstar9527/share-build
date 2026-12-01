import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'

async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return
    await wait(25)
  }
  throw new Error('Timed out waiting for the sync poll')
}

const message = (id, role, ...content) => ({ id, type: 'message', timestamp: '2026-01-01T00:00:00Z', message: { role, content } })
const text = (value) => ({ type: 'text', text: value })
const receipt = (id) => ({ id: `receipt-${id}`, type: 'custom_message', customType: 'share-build', details: { inboxId: id } })

test('Pi shares only its active branch and acknowledges web messages by persisted inbox ID', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ccs-pi-unit-'))
  mkdirSync(join(home, '.ccs'))
  writeFileSync(join(home, '.ccs', 'config.json'), JSON.stringify({ token: 'fixture', server: 'http://127.0.0.1:1' }))
  const sessionFile = join(home, 'session.jsonl')
  writeFileSync(sessionFile, '')
  const oldHome = process.env.HOME, oldShare = process.env.CCS_PI_SHARE, oldSocket = globalThis.WebSocket
  const handlers = new Map(), sockets = [], delivered = []
  t.after(() => {
    handlers.get('session_shutdown')?.({ reason: 'quit' })
    if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome
    if (oldShare === undefined) delete process.env.CCS_PI_SHARE; else process.env.CCS_PI_SHARE = oldShare
    globalThis.WebSocket = oldSocket
    rmSync(home, { recursive: true, force: true })
  })
  class Socket {
    readyState = 0
    sent = []
    constructor() {
      sockets.push(this)
      queueMicrotask(() => { this.readyState = 1; this.onopen() })
    }
    send(data) { this.sent.push(JSON.parse(data)) }
    inbox(items) { this.onmessage({ data: JSON.stringify({ t: 'inbox', items }) }) }
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  }
  process.env.HOME = home
  globalThis.WebSocket = Socket
  const { default: extension } = await import('./pi-share.ts')
  const branch = [
    message('u1', 'user', text('local prompt')),
    message('a1', 'assistant', { type: 'thinking', thinking: 'private reasoning' }, text('reply'), { type: 'toolCall', id: 't1', name: 'read', arguments: { path: 'file.txt' } }),
    receipt('old'),
  ]
  let idle = false
  const ctx = {
    mode: 'tui', cwd: home, ui: { notify() {} }, model: {}, isIdle: () => idle, hasPendingMessages: () => false,
    sessionManager: {
      getEntries: () => [...branch, message('other', 'user', text('not on active branch'))], getBranch: () => branch,
      getLeafId: () => branch.at(-1).id, getSessionName: () => undefined,
      getSessionId: () => 'fixture-session', getSessionFile: () => sessionFile,
    },
  }
  extension({ on: (event, fn) => handlers.set(event, fn), sendMessage: (...args) => delivered.push(args) })
  process.env.CCS_PI_SHARE = '1'
  handlers.get('session_start')({ reason: 'startup' }, ctx)
  await until(() => sockets[0]?.sent.some((m) => m.t === 'events'))
  const ws = sockets[0]
  assert.equal(ws.sent[0].session.id, 'pi-fixture-session')
  assert.deepEqual(ws.sent.find((m) => m.t === 'events').events.map((e) => e.text), ['local prompt', 'reply', 'read: file.txt'])
  const a = { id: 'a', text: '/same text' }, b = { id: 'b', text: '/same text' }
  const acked = (id) => ws.sent.some((m) => m.t === 'ack' && m.ids.includes(id))
  ws.inbox([{ id: 'old', text: 'already accepted' }, a, b])
  await wait(400)
  assert.ok(acked('old'))
  assert.deepEqual(delivered, [])

  idle = true
  await until(() => delivered.length > 0)
  assert.deepEqual(delivered[0], [{ customType: 'share-build', display: true, content: a.text, details: { inboxId: 'a' } }, { triggerTurn: true, deliverAs: 'followUp' }])
  assert.ok(!acked('a'))
  ws.inbox([a])
  branch.push(receipt('a'))
  await until(() => delivered.length === 2)
  assert.ok(acked('a'))
  assert.equal(delivered[1][0].details.inboxId, 'b')
  branch.push(receipt('b'))
  await until(() => acked('b'))
  assert.equal(ws.sent.flatMap((m) => m.events || []).length, 3)

  handlers.get('session_before_tree')({ preparation: { oldLeafId: 'receipt-b', targetId: 'other' } }, ctx)
  assert.equal(ws.readyState, 3)
  assert.equal(process.env.CCS_PI_SHARE, '0')
  handlers.get('session_start')({ reason: 'reload' }, ctx)
  await wait(400)
  assert.equal(sockets.length, 1)
})
