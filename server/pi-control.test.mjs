import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const peer = 'teammate@example.test'
const owner = 'owner@example.test'
const opts = () => ({ signal: AbortSignal.timeout(3000) })
const receive = async (ws) => JSON.parse((await once(ws, 'message', opts()))[0].data)

test('Pi model metadata and validated controls travel between web and the matching agent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'share-build-pi-server-'))
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: { ...process.env, ACCESS_TEAM_DOMAIN: '', PORT: '0', DATA_DIR: dir, DEV_USER: peer },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  const exited = once(child, 'exit')
  t.after(async () => { child.kill(); await exited; rmSync(dir, { recursive: true, force: true }) })
  const [output] = await once(child.stdout, 'data', opts())
  const port = output.toString().match(/listening on 127\.0\.0\.1:(\d+)/)[1]
  const db = new DatabaseSync(join(dir, 'share.db'))
  t.after(() => db.close())
  db.prepare('INSERT INTO tokens VALUES (?, ?, ?)').run('fixture', owner, Date.now())

  const agent = new WebSocket(`ws://127.0.0.1:${port}/agent/ws?token=fixture`)
  const web = new WebSocket(`ws://127.0.0.1:${port}/ws`)
  t.after(() => { agent.close(); web.close() })
  await Promise.all([once(agent, 'open', opts()), once(web, 'open', opts())])

  const reason = { id: 'local/reason', label: 'Reasoning Model', provider: 'local', efforts: ['off', 'medium', 'max'] }
  const plain = { id: `local/${'x'.repeat(100)}`, label: 'Plain Model', provider: 'local', efforts: ['off'] }
  const models = [reason, ...Array.from({ length: 50 }, (_, i) => ({ id: `local/${i}`, efforts: ['off'] })), plain]
  const id = 'pi-fixture'
  const hello = async (fields) => {
    const update = receive(web)
    agent.send(JSON.stringify({ t: 'hello', session: { id, tool: 'pi', attachmentVersion: 1, ...fields } }))
    const message = await update
    assert.equal(message.t, 'session')
    return message.session
  }
  const post = (body) => fetch(`http://127.0.0.1:${port}/api/sessions/${id}/control`, {
    method: 'POST', body: JSON.stringify(body), ...opts(),
  })
  const current = { model: reason.id, effort: 'medium' }
  const first = await hello({ models, current }) // Pi does not advertise slash commands.
  assert.deepEqual(first.models, models)
  assert.deepEqual(first.current, current)
  assert.equal(first.online, true)
  assert.equal(first.supportsAttachments, true)

  const forwarded = receive(agent)
  assert.equal((await post({ model: 'not-in-this-session' })).status, 400)
  assert.equal((await post({ model: plain.id, effort: 'high' })).status, 400)
  assert.equal((await post({ ultracode: true })).status, 400)
  assert.equal((await post({ effort: 'max' })).status, 200)
  assert.deepEqual(await forwarded, { t: 'control', effort: 'max', by: peer })

  const modelRequest = receive(agent)
  assert.equal((await post({ model: plain.id, effort: 'off' })).status, 200)
  assert.deepEqual(await modelRequest, { t: 'control', model: plain.id, effort: 'off', by: peer })
  assert.deepEqual((await hello({ models, current: { model: plain.id, effort: 'off' } })).current, { model: plain.id, effort: 'off' })

  db.prepare('UPDATE sessions SET allow_others=0 WHERE id=?').run(id)
  assert.equal((await post({ model: reason.id })).status, 403)
  db.prepare('UPDATE sessions SET allow_others=1 WHERE id=?').run(id)
  const older = await hello({})
  assert.equal(older.supportsAttachments, true)
  assert.equal(older.models, undefined) // Attachment support doesn't imply model control support.
  assert.equal((await post({ model: reason.id })).status, 409)
})
