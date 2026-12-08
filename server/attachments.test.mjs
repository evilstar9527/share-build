import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import test from 'node:test'
import { WebSocket } from 'ws'
import { MAX_FILE_BYTES } from '../client/attachment-format.mjs'

async function until(check, reason) {
  for (let i = 0; i < 200; i++) { const value = await check(); if (value) return value; await wait(20) }
  throw new Error('Timed out: ' + reason)
}

async function setup(t, seed) {
  const dir = await mkdtemp(join(tmpdir(), 'share-files-test-'))
  const sockets = []
  let server
  t.after(async () => {
    for (const ws of sockets) ws.terminate()
    if (server?.exitCode === null && server.signalCode === null) { server.kill(); await once(server, 'exit') }
    await rm(dir, { recursive: true, force: true })
  })
  if (seed) await seed(dir)
  server = spawn(process.execPath, [new URL('./server.mjs', import.meta.url).pathname], {
    env: { ...process.env, DATA_DIR: dir, PORT: '0', DEV_USER: 'owner@example.test', ACCESS_TEAM_DOMAIN: '' },
  })
  let log = ''
  for (const stream of [server.stdout, server.stderr]) stream.setEncoding('utf8').on('data', (s) => { log += s })
  const port = await until(() => log.match(/listening on 127\.0\.0\.1:(\d+)/)?.[1] || (server.exitCode !== null && assert.fail(log)), 'server startup')
  const base = 'http://127.0.0.1:' + port
  const r = (path, opts) => fetch(base + path, opts)
  const token = async () => (await r('/api/token', { method: 'POST' }).then((r) => r.json())).token
  const sessions = () => r('/api/sessions').then((r) => r.json())
  async function connect(token, id, tool = 'pi', fields = {}) {
    const ws = new WebSocket(base.replace('http:', 'ws:') + '/agent/ws?token=' + token)
    sockets.push(ws)
    const messages = []
    ws.on('message', (data) => messages.push(JSON.parse(data)))
    await once(ws, 'open')
    const send = (m) => ws.send(JSON.stringify(m))
    send({ t: 'hello', session: { id, title: id, tool, ...fields } })
    await until(async () => (await sessions()).find((s) => s.id === id && s.online), 'session hello')
    return { send, messages, ws }
  }
  const auth = (token, options = {}) => ({ ...options, headers: { ...options.headers, Authorization: 'Bearer ' + token } })
  const stage = (sid, body, headers = {}) => r(`/api/sessions/${sid}/files`, { method: 'POST', body, headers })
  const send = (sid, body) => r(`/api/sessions/${sid}/messages`, { method: 'POST', body: JSON.stringify(body) })
  const events = (sid, query = '') => r(`/api/sessions/${sid}/events${query}`).then((r) => r.json())
  return { dir, base, r, auth, token, sessions, connect, stage, send, events }
}

const webFile = (sid, id) => '/api/sessions/' + sid + '/files/' + id
const localFile = (sid, id) => '/agent/sessions/' + sid + '/files/' + id
async function expectStatus(response, status) {
  const r = await response
  assert.equal(r.status, status)
  const payload = await r.json()
  return payload
}

// Stream a repeated block, not a hundred-megabyte test Buffer. Sending no body after
// flushHeaders simulates a client waiting for an early Content-Length rejection.
function uploadStream(base, path, bytes, declared) {
  return new Promise((resolve, reject) => {
    const headers = declared == null ? { 'transfer-encoding': 'chunked' } : { 'content-length': String(declared) }
    const block = Buffer.alloc(256 * 1024, 88)
    const req = http.request(base + path, { method: 'POST', headers }, (res) => {
      let json = ''
      res.setEncoding('utf8').on('data', (chunk) => { json += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(json) }))
      res.on('error', reject)
    })
    req.on('error', reject)
    req.flushHeaders()
    if (bytes === null) return
    let left = bytes
    function pump() {
      while (left > 0) {
        const len = Math.min(block.length, left)
        left -= len
        if (!req.write(block.subarray(0, len))) { req.once('drain', pump); return }
      }
      req.end()
    }
    pump()
  })
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAD0lEQVR4nGNgYPgPQzAWADXeBfvilmCeAAAAAElFTkSuQmCC', 'base64')

test('uploaded pictures can render inline without changing scoped original downloads', async (t) => {
  const app = await setup(t)
  const key = await app.token(), otherKey = await app.token()
  const driver = await app.connect(key, 'pi-files', 'pi', { attachmentVersion: 1 })
  await app.connect(otherKey, 'claude-files', 'claude')
  await app.connect(otherKey, 'pi-old')
  await expectStatus(app.stage('pi-old', 'not accepted'), 409)
  const file = await expectStatus(app.stage('pi-files', png, { 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent('截图 (1).png') }), 200)
  assert.deepEqual(file, { id: file.id, name: '截图 (1).png', type: 'image/png', size: png.length })
  const imageURL = webFile('pi-files', file.id) + '/image'
  await expectStatus(app.r(webFile('pi-files', file.id)), 404)
  await expectStatus(app.r(imageURL), 404)
  await expectStatus(app.r(localFile('pi-files', file.id), app.auth(key)), 404)
  await expectStatus(app.send('claude-files', { text: 'must not silently send without file', files: [file.id] }), 400)
  assert.deepEqual(await app.events('claude-files'), [])
  // File names and claimed image MIME types do not control browser rendering.
  const unsafe = '<svg xmlns="http://www.w3.org/2000/svg"><text>test</text></svg>'
  const doc = await expectStatus(app.stage('pi-files', unsafe, { 'content-type': 'image/png', 'x-filename': encodeURIComponent('../记录.txt') }), 200)
  assert.equal(doc.name, '记录.txt')
  assert.equal(doc.type, 'application/octet-stream')
  assert.deepEqual((await readdir(join(app.dir, 'files'))).sort(), [file.id, doc.id].sort())
  const clientId = crypto.randomUUID()
  await expectStatus(app.send('pi-files', { files: [file.id, doc.id], clientId }), 200)
  await expectStatus(app.send('pi-files', { files: [file.id, doc.id], clientId }), 200)
  const inbox = await until(() => driver.messages.find((m) => m.t === 'inbox'), 'web inbox')
  assert.deepEqual(inbox.items[0], { id: clientId, author: 'owner@example.test', text: '', sessionId: 'pi-files', files: [file, doc] })
  const ev = await app.events('pi-files')
  assert.equal(ev.length, 1)
  assert.equal(ev[0].pending, 1)
  assert.deepEqual(JSON.parse(ev[0].files), [file, doc])
  const picture = await app.r(webFile('pi-files', file.id))
  assert.equal(picture.headers.get('content-type'), 'application/octet-stream')
  assert.equal(picture.headers.get('cache-control'), 'private, no-store')
  assert.match(picture.headers.get('content-disposition'), /^attachment;.*%281%29.png/)
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), png)
  const inline = await app.r(imageURL)
  assert.equal(inline.status, 200)
  assert.equal(inline.headers.get('content-type'), 'image/png')
  assert.match(inline.headers.get('content-disposition'), /^inline;.*%281%29.png/)
  assert.equal(inline.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(inline.headers.get('cache-control'), 'private, no-store')
  assert.deepEqual(Buffer.from(await inline.arrayBuffer()), png)
  const head = await app.r(imageURL, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(head.headers.get('content-type'), 'image/png')
  assert.equal(Number(head.headers.get('content-length')), png.length)
  await expectStatus(app.r(webFile('pi-files', doc.id) + '/image'), 404)
  await expectStatus(app.r(webFile('claude-files', file.id) + '/image'), 404)
  await expectStatus(app.r(localFile('pi-files', file.id) + '/image', app.auth(key)), 404)
  await expectStatus(app.r(webFile('pi-files', file.id) + '/thumb'), 404)
  await expectStatus(app.r(localFile('pi-files', file.id) + '/vision', app.auth(key)), 404)
  const download = await app.r(webFile('pi-files', doc.id))
  assert.equal(download.headers.get('content-type'), 'application/octet-stream')
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff')
  assert.match(download.headers.get('content-disposition'), /^attachment/)
  assert.equal(await download.text(), unsafe)
  await expectStatus(app.r(webFile('claude-files', file.id)), 404)
  await expectStatus(app.r(localFile('claude-files', file.id), app.auth(otherKey)), 404)
  await expectStatus(app.r(localFile('pi-files', file.id), app.auth(otherKey)), 404)
  await expectStatus(app.r('/agent/files/' + file.id + '?token=' + otherKey), 404)
  const oldAgentURL = await app.r('/agent/files/' + file.id + '?token=' + key)
  assert.deepEqual(Buffer.from(await oldAgentURL.arrayBuffer()), png)
  driver.send({ t: 'ack', ids: [clientId] })
  await until(async () => (await app.events('pi-files'))[0].pending === 0, 'receipt')
  const db = new DatabaseSync(join(app.dir, 'share.db'))
  try {
    db.prepare('UPDATE sessions SET owner=?, allow_others=0 WHERE id=?').run('other@example.test', 'claude-files')
    await expectStatus(app.stage('claude-files', 'forbidden'), 403)
  } finally { db.close() }
})

test('agent events cannot publish attachments, and deleting a session removes its files', async (t) => {
  const app = await setup(t)
  const key = await app.token()
  const { send } = await app.connect(key, 'pi-local', 'pi', { attachmentVersion: 1 })
  await expectStatus(app.r('/agent/sessions/pi-local/files', app.auth(key, { method: 'POST', body: png })), 405)
  const file = await expectStatus(app.stage('pi-local', png), 200)
  const event = { uid: 'local', role: 'user', kind: 'local', ts: Date.now(), text: 'terminal message', files: [file] }
  send({ t: 'events', events: [event] })
  const posted = await until(async () => (await app.events('pi-local'))[0], 'agent sync')
  assert.equal(posted.files, null)
  await expectStatus(app.r(webFile('pi-local', file.id)), 404)
  await expectStatus(app.send('pi-local', { files: [file.id] }), 200)
  // Old preview copies should be removed on deletion as well.
  await writeFile(join(app.dir, 'files', file.id + '.thumb'), png)
  await expectStatus(app.r('/api/sessions/pi-local', { method: 'DELETE' }), 200)
  await expectStatus(app.r(webFile('pi-local', file.id)), 404)
  await until(async () => (await readdir(join(app.dir, 'files'))).length === 0, 'deleting files')
})

test('100 MB is accepted exactly; declared and chunked oversize bodies get 413 without partial files', async (t) => {
  const app = await setup(t)
  await app.connect(await app.token(), 'codex-size', 'codex')
  const route = '/api/sessions/codex-size/files'
  const declared = await uploadStream(app.base, route, null, MAX_FILE_BYTES + 1)
  assert.equal(declared.status, 413)
  const counted = await uploadStream(app.base, route, MAX_FILE_BYTES + 1, null)
  assert.equal(counted.status, 413)
  assert.deepEqual(await readdir(join(app.dir, 'files')), [])
  const exact = await uploadStream(app.base, route, MAX_FILE_BYTES, MAX_FILE_BYTES)
  assert.equal(exact.status, 200)
  assert.equal(exact.body.size, MAX_FILE_BYTES)
  const another = await uploadStream(app.base, route, MAX_FILE_BYTES, MAX_FILE_BYTES)
  const small = await expectStatus(app.stage('codex-size', 'x'), 200)
  await expectStatus(app.send('codex-size', { files: [exact.body.id, another.body.id, small.id] }), 413)
  await expectStatus(app.send('codex-size', { files: ['a', 'b', 'c', 'd', 'e', 'f'] }), 413)
  await expectStatus(app.send('codex-size', { files: [exact.body.id, another.body.id] }), 200)
  const res = await app.r(webFile('codex-size', exact.body.id), { method: 'HEAD' })
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-length'), String(MAX_FILE_BYTES))
  const aborted = http.request(app.base + route, { method: 'POST' })
  aborted.on('error', () => {})
  aborted.write('incomplete upload')
  await until(async () => (await readdir(join(app.dir, 'files'))).some((f) => f.endsWith('.part')), 'partial upload in progress')
  aborted.destroy()
  await until(async () => !(await readdir(join(app.dir, 'files'))).some((f) => f.endsWith('.part')), 'cleaning up aborted upload')
})

test('existing installation keeps referenced attachments and expires orphan uploads', async (t) => {
  const existingId = crypto.randomUUID(), expiredId = crypto.randomUUID(), orphanPart = crypto.randomUUID() + '.part'
  const app = await setup(t, async (dir) => {
    const db = new DatabaseSync(join(dir, 'share.db'))
    try {
      db.exec(`CREATE TABLE files(id TEXT PRIMARY KEY, owner TEXT, name TEXT, type TEXT, size INTEGER, created INTEGER);
        CREATE TABLE inbox(id TEXT PRIMARY KEY, session_id TEXT, author TEXT, text TEXT, created INTEGER, delivered INTEGER DEFAULT 0, files TEXT);
        CREATE TABLE sessions(id TEXT PRIMARY KEY, owner TEXT, tool TEXT, title TEXT, cwd TEXT, host TEXT, allow_others INTEGER DEFAULT 1, imported INTEGER DEFAULT 0, created INTEGER, updated INTEGER);`)
      const at = Date.now() - 48 * 60 * 60 * 1000
      const put = db.prepare('INSERT INTO files VALUES (?,?,?,?,?,?)')
      for (const id of [existingId, expiredId]) put.run(id, 'owner@example.test', 'legacy.txt', 'text/plain', 3, at)
      db.prepare('INSERT INTO sessions (id, owner, tool, title) VALUES (?,?,?,?)').run('legacy-files', 'owner@example.test', 'codex', 'Legacy')
      db.prepare('INSERT INTO inbox VALUES (?,?,?,?,?,?,?)').run('old', 'legacy-files', 'owner@example.test', '', at, at, JSON.stringify([{ id: existingId, name: 'legacy.txt', type: 'text/plain' }]))
      const files = join(dir, 'files')
      await mkdir(files)
      for (const id of [existingId, expiredId, orphanPart]) await writeFile(join(files, id), 'old')
      const { utimes } = await import('node:fs/promises')
      await utimes(join(files, orphanPart), at / 1000, at / 1000)
    } finally { db.close() }
  })
  const old = await app.r('/api/files/' + existingId)
  assert.equal(await old.text(), 'old')
  await expectStatus(app.r('/api/files/' + expiredId), 404)
  await until(async () => (await readdir(join(app.dir, 'files'))).join() === existingId, 'orphan sweep preserving referenced file')
})
