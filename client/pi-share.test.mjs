import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { registerHooks } from 'node:module'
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

test('Pi syncs model settings and delivers web messages and attachment paths on the active branch', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ccs-pi-unit-'))
  mkdirSync(join(home, '.ccs'))
  const original = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVR4nGNgYPgPQzAWADXeBfvilmCeAAAAAElFTkSuQmCC', 'base64')
  const picture = { id: 'test-picture', name: '手机截图.png', type: 'image/png', size: original.length, preview: true } // Legacy metadata must not opt into rendering.
  const document = { id: 'test-document', name: 'file.txt', type: 'text/plain', size: 3 }
  const requests = []
  const http = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, token: req.headers.authorization })
    if (req.url.endsWith('/test-picture')) return res.end(original)
    if (req.url.endsWith('/test-document')) return res.end('doc')
    if (req.url.endsWith('/incomplete')) return res.end('x')
    res.writeHead(404).end()
  })
  http.listen(0, '127.0.0.1')
  await once(http, 'listening')
  writeFileSync(join(home, '.ccs', 'config.json'), JSON.stringify({ token: 'fixture', server: 'http://127.0.0.1:' + http.address().port }))
  const sessionFile = join(home, 'session.jsonl')
  writeFileSync(sessionFile, '')
  const oldHome = process.env.HOME, oldShare = process.env.CCS_PI_SHARE, oldSocket = globalThis.WebSocket
  const handlers = new Map(), sockets = [], delivered = []
  t.after(() => {
    handlers.get('session_shutdown')?.({ reason: 'quit' })
    http.closeAllConnections(); http.close()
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
    control(fields) { this.onmessage({ data: JSON.stringify({ t: 'control', ...fields }) }) }
    close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
  }
  process.env.HOME = home
  globalThis.WebSocket = Socket
  // Pi supplies this import through its extension loader in production.
  const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier !== '@earendil-works/pi-ai/models') return next(specifier, context)
    return { url: 'data:text/javascript,export const getSupportedThinkingLevels = (model) => model.levels', shortCircuit: true }
  } })
  const extension = await import('./pi-share.ts').then((m) => m.default).finally(() => hook.deregister())
  const branch = [
    message('u1', 'user', text('local prompt')),
    message('a1', 'assistant', { type: 'thinking', thinking: 'private reasoning' }, text('reply'), { type: 'toolCall', id: 't1', name: 'read', arguments: { path: 'file.txt' } }),
    receipt('old'),
  ]
  const primary = { provider: 'primary', id: 'default', name: 'Shared Model', levels: ['off', 'low', 'high'] }
  const secondary = { provider: 'fallback', id: 'default', name: 'Shared Model', levels: ['off', 'low', 'high', 'max'], private: 'not shared' }
  const plain = { provider: 'primary', id: 'plain', name: 'Plain Model', levels: ['off'] }
  const outOfScope = { provider: 'primary', id: 'restricted', levels: ['off'] }
  const changes = [], turnSettings = []
  let idle = false, effort = 'low', canSetModel = true
  const ctx = {
    mode: 'tui', cwd: home, ui: { notify() {} }, model: primary, isIdle: () => idle, hasPendingMessages: () => false,
    scopedModels: [primary, secondary, plain].map((model) => ({ model })),
    modelRegistry: { getAvailable: () => [primary, secondary, plain, outOfScope] },
    sessionManager: {
      getEntries: () => [...branch, message('other', 'user', text('not on active branch'))], getBranch: () => branch,
      getLeafId: () => branch.at(-1).id, getSessionName: () => undefined,
      getSessionId: () => 'fixture-session', getSessionFile: () => sessionFile,
    },
  }
  extension({
    on: (event, fn) => handlers.set(event, fn),
    getThinkingLevel: () => effort,
    setThinkingLevel: (level) => { changes.push(['effort', level]); effort = level },
    setModel: async (model) => {
      changes.push(['model', model.provider])
      if (!canSetModel) return false
      await wait(50) // auth may finish asynchronously; apply effort after the new model is active
      ctx.model = model
      effort = 'low'
      return true
    },
    sendMessage: (...args) => { delivered.push(args); turnSettings.push([ctx.model.provider, effort]) },
  })
  process.env.CCS_PI_SHARE = '1'
  handlers.get('session_start')({ reason: 'startup' }, ctx)
  await until(() => sockets[0]?.sent.some((m) => m.t === 'events'))
  const ws = sockets[0]
  assert.equal(ws.sent[0].session.attachmentVersion, 1)
  assert.equal(ws.sent[0].session.id, 'pi-fixture-session')
  const current = () => ws.sent.findLast((m) => m.t === 'hello').session.current
  assert.deepEqual(current(), { model: 'primary/default', effort: 'low', syncing: false })
  assert.deepEqual(ws.sent[0].session.models, [
    { id: 'primary/default', label: 'Shared Model', provider: 'primary', efforts: primary.levels },
    { id: 'fallback/default', label: 'Shared Model', provider: 'fallback', efforts: secondary.levels },
    { id: 'primary/plain', label: 'Plain Model', provider: 'primary', efforts: plain.levels },
  ])
  assert.deepEqual(ws.sent.find((m) => m.t === 'events').events.map((e) => e.text), ['local prompt', 'reply', 'read: file.txt'])
  const a = { id: 'a', text: '/same text' }, b = { id: 'b', text: '/same text' }
  const acked = (id) => ws.sent.some((m) => m.t === 'ack' && m.ids.includes(id))
  ws.inbox([{ id: 'old', text: 'already accepted' }, a, b])
  ws.control({ effort: 'high' }) // queued for the primary model
  ws.control({ model: 'fallback/default', effort: 'max' })
  await until(() => current().syncing)
  assert.ok(acked('old'))
  assert.deepEqual(delivered, [])
  assert.deepEqual(changes, [])

  idle = true
  await until(() => delivered.length > 0)
  assert.deepEqual(changes, [['model', 'fallback'], ['effort', 'max']])
  assert.deepEqual(turnSettings[0], ['fallback', 'max'])
  assert.deepEqual(current(), { model: 'fallback/default', effort: 'max', syncing: false })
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

  idle = false
  ctx.model.input = ['text', 'image']
  ws.inbox([{ id: 'c', text: '', files: [picture, document] }])
  await wait(400)
  assert.deepEqual(requests, [])
  idle = true
  await until(() => delivered.length === 3)
  assert.deepEqual(turnSettings[2], ['fallback', 'max'])
  const sent = delivered[2][0]
  assert.equal(typeof sent.content, 'string')
  const picturePath = join(home, '.ccs', 'files', picture.id, picture.name)
  const docPath = join(home, '.ccs', 'files', document.id, document.name)
  assert.ok(sent.content.includes(picturePath) && sent.content.includes(docPath))
  assert.ok(!sent.content.includes(original.toString('base64')))
  assert.deepEqual(readFileSync(picturePath), original)
  assert.equal(readFileSync(docPath, 'utf8'), 'doc')
  assert.deepEqual(sent.details, { inboxId: 'c' })
  assert.equal(acked('c'), false)
  branch.push(receipt('c'))
  await until(() => acked('c'))

  const terminalImage = { type: 'image', data: original.toString('base64'), mimeType: 'image/png' }
  branch.push(message('terminal-picture', 'user', terminalImage), message('terminal-caption', 'user', text('local caption'), terminalImage),
    message('private-tool-output', 'toolResult', terminalImage), message('after-picture', 'assistant', text('after image')))
  await until(() => ws.sent.some((m) => m.events?.some((e) => e.text === 'after image')))
  const all = ws.sent.flatMap((m) => m.events || [])
  assert.ok(!all.some((e) => e.uid === 'terminal-picture' || e.uid === 'private-tool-output'))
  assert.equal(all.find((e) => e.uid === 'terminal-caption')?.text, 'local caption')
  assert.ok(!JSON.stringify(all).includes(terminalImage.data))
  assert.deepEqual(requests, [picture, document].map((f) => ({ method: 'GET', url: '/agent/sessions/pi-fixture-session/files/' + f.id, token: 'Bearer fixture' })))
  const { downloadAttachment } = await import('./ccs.mjs')
  await assert.rejects(downloadAttachment('pi-fixture-session', { id: 'incomplete', name: 'bad.bin', size: 2 }), /不完整/)
  assert.deepEqual(readdirSync(join(home, '.ccs', 'files', 'incomplete')), [])

  // Native Pi changes propagate even without new chat entries.
  ctx.model = plain
  effort = 'off'
  await until(() => current().model === 'primary/plain')
  assert.equal(current().effort, 'off')
  ws.control({ effort: 'high' })
  await until(() => !current().syncing && current().lastError?.field === 'effort')
  assert.equal(effort, 'off')
  assert.equal(changes.length, 2)

  ws.control({ model: 'primary/restricted' })
  await until(() => !current().syncing && current().lastError?.field === 'model')
  assert.equal(ctx.model, plain)
  assert.equal(changes.length, 2)

  canSetModel = false
  ws.control({ model: 'fallback/default', effort: 'max' })
  await until(() => !current().syncing && changes.length === 3 && current().lastError?.field === undefined)
  assert.equal(current().model, 'primary/plain')
  assert.equal(current().effort, 'off')

  handlers.get('session_before_tree')({ preparation: { oldLeafId: 'after-picture', targetId: 'other' } }, ctx)
  assert.equal(ws.readyState, 3)
  assert.equal(process.env.CCS_PI_SHARE, '0')
  handlers.get('session_start')({ reason: 'reload' }, ctx)
  await wait(400)
  assert.equal(sockets.length, 1)
})
