import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { on, once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import WebSocket from 'ws'

const PUBLIC_URL = 'https://share-build.example.test'
const USER = 'tester@example.test'
const deadline = () => AbortSignal.timeout(5000)

async function withService(data, config, run) {
  const env = { ...process.env, PORT: '0', DATA_DIR: data, PUBLIC_URL }
  for (const key of ['DEV_USER', 'ACCESS_TEAM_DOMAIN', 'ACCESS_AUD']) delete env[key]
  const child = spawn(process.execPath, [fileURLToPath(new URL('server.mjs', import.meta.url))], {
    env: { ...env, ...config }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  const output = createInterface({ input: child.stdout })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (s) => { stderr += s })
  const closed = once(child, 'close')
  try {
    const [line] = await Promise.race([
      once(output, 'line', { signal: deadline() }),
      closed.then(([code]) => { throw new Error(`Server stopped before startup (${code}): ${stderr}`) }),
    ])
    const port = line.match(/^share-build listening on 127\.0\.0\.1:(\d+)/)?.[1]
    assert.ok(port, `Unexpected startup message: ${line}`)
    await run({
      request: (path, init) => fetch(`http://127.0.0.1:${port}${path}`, { signal: deadline(), ...init }),
      socket: (path) => new WebSocket(`ws://127.0.0.1:${port}${path}`, { handshakeTimeout: 5000 }),
    })
  } finally {
    child.kill()
    await closed
  }
}

async function json(response) {
  const res = await response
  assert.equal(res.status, 200, res.url)
  return res.json()
}

async function message(ws, type) {
  for await (const [raw] of on(ws, 'message', { signal: deadline() })) {
    const msg = JSON.parse(raw)
    if (msg.t === type) return msg
  }
}

test('loopback deploy: web and agent exchange messages; sessions and attachments survive restart', { timeout: 25000 }, async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'share-build-smoke-'))
  t.after(() => rm(data, { recursive: true, force: true }))
  const session = 'deploy-smoke'
  let fileId
  await withService(data, { DEV_USER: USER }, async ({ request, socket }) => {
    assert.equal((await request('/')).status, 200)
    const { email, server, accessLogout } = await json(request('/api/me'))
    assert.equal(email, USER)
    assert.equal(server, PUBLIC_URL)
    assert.equal(accessLogout, false, 'DEV_USER has no Cloudflare session to end')
    for (const path of ['/agent/install', '/agent/guide.md', '/agent/skill.md']) {
      const response = await request(path)
      assert.equal(response.status, 200)
      const text = await response.text()
      assert.ok(text.includes(PUBLIC_URL), `${path} does not use configured PUBLIC_URL`)
      assert.ok(!text.includes('{{SERVER}}'), `${path} still has the {{SERVER}} placeholder`)
    }
    for (const path of ['/agent/ccs.mjs', '/agent/pi-share.ts']) assert.equal((await request(path)).status, 200)

    const { token } = await json(request('/api/token', { method: 'POST' }))
    assert.match(token, /^ccs_/)
    const agentPath = `/agent/ws?token=${encodeURIComponent(token)}`
    const web = socket('/ws')
    const agent = socket(agentPath)
    await Promise.all([once(web, 'open'), once(agent, 'open')])

    const online = message(web, 'session')
    agent.send(JSON.stringify({ t: 'hello', session: { id: session, title: 'Smoke test', tool: 'codex' } }))
    const { session: view } = await online
    assert.equal(view.id, session)
    assert.equal(view.online, true)

    const upload = await json(request(`/api/sessions/${session}/files`, {
      method: 'POST', headers: { 'x-filename': 'smoke.txt' }, body: 'fixture attachment',
    }))
    fileId = upload.id
    const [inbox, sent] = await Promise.all([
      message(agent, 'inbox'),
      json(request(`/api/sessions/${session}/messages`, { method: 'POST', body: JSON.stringify({ text: 'web to agent', files: [fileId] }) })),
    ])
    assert.equal(inbox.items[0].id, sent.id)
    assert.equal(inbox.items[0].text, 'web to agent')
    assert.equal(inbox.items[0].files[0].id, fileId)
    const attachment = await request(`/agent/sessions/${session}/files/${fileId}`, {
      headers: { Authorization: `Bearer ${token}` },
    })
    assert.equal(attachment.status, 200)
    assert.equal(await attachment.text(), 'fixture attachment')

    const delivered = message(web, 'delivered')
    agent.send(JSON.stringify({ t: 'ack', ids: [sent.id] }))
    assert.deepEqual((await delivered).ids, [sent.id])
    const update = message(web, 'events')
    agent.send(JSON.stringify({ t: 'events', events: [{ uid: 'reply-1', role: 'assistant', text: 'agent to web' }] }))
    assert.equal((await update).events[0].text, 'agent to web')
  })

  await withService(data, { DEV_USER: USER }, async ({ request }) => {
    const [view] = await json(request('/api/sessions'))
    assert.equal(view.id, session)
    assert.equal(view.online, false)
    const events = await json(request(`/api/sessions/${session}/events`))
    assert.deepEqual(events.map((e) => e.text), ['web to agent', 'agent to web'])
    assert.equal(events[0].pending, 0)
    const file = await request(`/api/sessions/${session}/files/${fileId}`)
    assert.equal(file.status, 200)
    assert.equal(await file.text(), 'fixture attachment')
  })
})

test('deployed mode rejects unauthenticated web and agent traffic', { timeout: 15000 }, async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'share-build-auth-'))
  t.after(() => rm(data, { recursive: true, force: true }))
  await withService(data, { ACCESS_TEAM_DOMAIN: 'team.example.test', ACCESS_AUD: 'fixture' }, async ({ request, socket }) => {
    for (const path of ['/', '/api/me', '/api/sessions', '/cdn-cgi/access/logout']) assert.equal((await request(path)).status, 401)
    assert.equal((await request('/agent/install')).status, 200)
    await Promise.all(['/ws', '/agent/ws', '/agent/host'].map((path) => assert.rejects(once(socket(path), 'open'), /401/)))
  })
})
