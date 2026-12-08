// share-build 服务端：存会话记录，转发网页消息到本机 ccs agent
//
// 网页：经 Cloudflare Access 登录，身份取 Cf-Access-Authenticated-User-Email
// agent：/agent/ws?token=...（该路径在 Access 里放行，用 token 鉴权）
// 只监听 127.0.0.1，外部流量必须经过 cloudflared
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { WebSocketServer } from 'ws'
import { AttachmentError, createAttachments } from './attachments.mjs'
import { installScript } from './installer.mjs'
import { FILE_ID, MAX_FILE_BYTES, MAX_FILES, MAX_MESSAGE_BYTES, UUID } from '../client/attachment-format.mjs'

const PORT = Number(process.env.PORT || 8790)
const DATA = process.env.DATA_DIR || path.join(import.meta.dirname, 'data')
const DEV_USER = process.env.DEV_USER // 本地开发时代替 Access 身份
const PUBLIC_URL = process.env.PUBLIC_URL || `http://127.0.0.1:${PORT}`
const ROOT = import.meta.dirname
fs.mkdirSync(DATA, { recursive: true })

const db = new DatabaseSync(path.join(DATA, 'share.db'))
db.exec(`
PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS tokens (token TEXT PRIMARY KEY, email TEXT NOT NULL, created INTEGER);
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY, owner TEXT, tool TEXT, title TEXT, cwd TEXT, host TEXT,
  allow_others INTEGER DEFAULT 1, imported INTEGER DEFAULT 0,
  created INTEGER, updated INTEGER);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, uid TEXT, ts INTEGER,
  role TEXT, kind TEXT, author TEXT, text TEXT, UNIQUE(session_id, uid));
CREATE TABLE IF NOT EXISTS inbox (
  id TEXT PRIMARY KEY, session_id TEXT, author TEXT, text TEXT, created INTEGER, delivered INTEGER DEFAULT 0);
CREATE INDEX IF NOT EXISTS ev_session ON events(session_id, seq);
`)
// 旧库补列：消息附件（JSON 数组 [{id,name,type}]）
for (const t of ['events', 'inbox']) try { db.exec(`ALTER TABLE ${t} ADD COLUMN files TEXT`) } catch {}
try { db.exec('ALTER TABLE sessions ADD COLUMN title_locked INTEGER DEFAULT 0') } catch {}
for (const c of ['detail', 'output', 'ref']) try { db.exec(`ALTER TABLE events ADD COLUMN ${c} TEXT`) } catch {} // 工具调用详情 // 网页上手动改过名，不再被自动标题覆盖
try { db.exec('ALTER TABLE sessions ADD COLUMN attachment_version INTEGER NOT NULL DEFAULT 0') } catch {}
const attachments = createAttachments(db, path.join(DATA, 'files'))
const q = (sql) => db.prepare(sql)
const now = () => Date.now()

// ---------- 在线状态 ----------
const agents = new Map() // sessionId -> ws
const mirrors = new Set() // 只读跟随的会话：在线但收不了网页消息
const busy = new Set() // AI 正在处理中的会话
const cmds = new Map() // sessionId -> { commands, typeable }：本机上报的可用 / 命令
const hosts = new Map() // machineId -> { ws, owner, info }：在线的机器（ccs host）
const hostView = (h) => ({ id: h.info.id, name: h.info.name, owner: h.owner, tools: h.info.tools || [], dirs: h.info.dirs || [], tmux: !!h.info.tmux })
const pendingSpawns = new Map() // spawnId -> { user, at }
const webs = new Set() // 网页连接
const online = (id) => agents.has(id)
const sessionView = (s) => s && { ...s, allow_others: !!s.allow_others, imported: !!s.imported, online: online(s.id), readonly: mirrors.has(s.id), busy: busy.has(s.id) && online(s.id),
  supportsAttachments: s.tool !== 'pi' || s.attachment_version === 1,
  ...(online(s.id) && !mirrors.has(s.id) ? cmds.get(s.id) : {}) }
const broadcast = (msg) => { const m = JSON.stringify(msg); for (const w of webs) w.readyState === 1 && w.send(m) }
const pushSession = (id) => broadcast({ t: 'session', session: sessionView(q('SELECT * FROM sessions WHERE id=?').get(id)) })

function addEvents(sessionId, list, fromAgent = false) {
  const ins = q('INSERT OR IGNORE INTO events (session_id, uid, ts, role, kind, author, text, files, detail, output, ref) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
  const fill = q('UPDATE events SET detail=COALESCE(detail, ?), output=COALESCE(output, ?), ref=COALESCE(ref, ?) WHERE session_id=? AND uid=? AND detail IS NULL')
  const added = []
  for (const e of list) {
    if (!e || typeof e.uid !== 'string') continue
    // Only a browser message that passed file ownership checks can add attachments.
    const files = fromAgent ? [] : e.files || []
    const r = ins.run(sessionId, e.uid, e.ts || now(), e.role, e.kind || '', e.author || '', String(e.text ?? ''), files.length ? JSON.stringify(files) : null, e.detail ?? null, e.output ?? null, e.ref ?? null)
    if (r.changes) {
      attachments.reference(sessionId, files)
      added.push({ ...e, seq: Number(r.lastInsertRowid), session_id: sessionId, files: files.length ? files : undefined })
    } else if (e.detail != null) fill.run(e.detail, e.output ?? null, e.ref ?? null, sessionId, e.uid)
  }
  if (added.length) q('UPDATE sessions SET updated=? WHERE id=?').run(now(), sessionId)
  return added
}

function deliverInbox(id) {
  const ws = agents.get(id)
  if (!ws || ws.readyState !== 1 || mirrors.has(id)) return
  const items = q('SELECT id, author, text, files FROM inbox WHERE session_id=? AND delivered=0 ORDER BY created, rowid').all(id)
    .filter((it) => !it.files || ws.tool !== 'pi' || ws.attachmentVersion === 1)
    .map((it) => ({ ...it, sessionId: id, files: it.files ? JSON.parse(it.files) : [] }))
  if (items.length) ws.send(JSON.stringify({ t: 'inbox', items }))
}

// ---------- Cloudflare Access 身份校验 ----------
// 不信任明文的 email 头（没有 Access 保护时可被伪造），只认 Access 签名的 JWT
const TEAM = process.env.ACCESS_TEAM_DOMAIN // 如 your-team.cloudflareaccess.com
const AUD = process.env.ACCESS_AUD // Access 应用的 AUD tag，配置后额外校验
let jwks = { at: 0, keys: new Map() }
async function accessKeys() {
  if (Date.now() - jwks.at < 3600_000 && jwks.keys.size) return jwks.keys
  const r = await fetch(`https://${TEAM}/cdn-cgi/access/certs`)
  const { keys } = await r.json()
  jwks = { at: Date.now(), keys: new Map(keys.map((k) => [k.kid, crypto.createPublicKey({ key: k, format: 'jwk' })])) }
  return jwks.keys
}
const b64json = (s) => JSON.parse(Buffer.from(s, 'base64url').toString())
async function verifyAccess(token) {
  const [h, p, sig] = (token || '').split('.')
  if (!sig) return null
  const header = b64json(h), claims = b64json(p)
  const key = (await accessKeys()).get(header.kid)
  if (!key || header.alg !== 'RS256') return null
  if (!crypto.verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, Buffer.from(sig, 'base64url'))) return null
  if (claims.iss !== `https://${TEAM}` || claims.exp * 1000 < Date.now()) return null
  if (AUD && ![].concat(claims.aud).includes(AUD)) return null
  return claims.email || null
}
async function userOf(req) {
  if (!TEAM) return DEV_USER || null // 本地开发
  try { return await verifyAccess(req.headers['cf-access-jwt-assertion'] || cookieOf(req, 'CF_Authorization')) } catch (e) { console.error('access verify', e.message); return null }
}
const cookieOf = (req, name) => (req.headers.cookie || '').split(/;\s*/).find((c) => c.startsWith(name + '='))?.slice(name.length + 1)

// ---------- HTTP ----------
const json = (res, code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
async function readBody(req) {
  const chunks = []; let size = 0
  for await (const c of req.iterator({ destroyOnReturn: false })) {
    size += c.length
    if (size > 262_144) throw new AttachmentError(413, '消息请求太大')
    chunks.push(c)
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) || {} } catch { return {} }
}
const agentOwns = (s, token) => {
  const ws = s && agents.get(s.id)
  return token && ws?.readyState === 1 && ws.agentToken === token && ws.email === s.owner && !mirrors.has(s.id)
}
function requireAttachmentSender(s, user) {
  if (!s) throw new AttachmentError(404, '会话不存在')
  if ((s.owner !== user && !s.allow_others) || mirrors.has(s.id)) throw new AttachmentError(403, '当前会话不允许你发送附件')
  if (s.tool === 'pi' && s.attachment_version !== 1) throw new AttachmentError(409, '请在本机更新 ccs 并重新打开 Pi 会话后再发送附件')
}
const sessionById = (id) => q('SELECT * FROM sessions WHERE id=?').get(id)

// 文档里的 {{SERVER}} 换成本服务的公开地址
const clientDoc = (...file) => fs.readFileSync(path.join(ROOT, '..', 'client', ...file), 'utf8')
  .replaceAll('{{SERVER}}', () => PUBLIC_URL)

async function request(req, res) {
  const url = new URL(req.url, 'http://x')
  const p = url.pathname

  // agent 相关的公开文件（Access 放行 /agent）
  if (p === '/logo.svg' || p === '/favicon.ico') return res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=86400' }), res.end(fs.readFileSync(path.join(ROOT, 'public', 'logo.svg')))
  // 使用文档：原文公开，方便用户粘给 AI 助手读取（AI 过不了 Access 登录）
  if (p === '/agent/guide.md') return res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8' }), res.end(clientDoc('guide.md'))
  if (p === '/agent/skill.md') return res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'cache-control': 'no-store' }), res.end(clientDoc('skill', 'SKILL.md'))
  const imageFile = p.match(/^\/(api)\/sessions\/([\w-]+)\/files\/([\w-]+)\/image$/)
  const file = imageFile || p.match(/^\/(agent|api)\/sessions\/([\w-]+)\/files(?:\/([\w-]+))?$/)
  const legacyFile = p.match(/^\/(agent|api)\/files\/([\w-]+)$/)
  if (file || legacyFile) {
    const agent = (file || legacyFile)[1] === 'agent'
    const token = agent ? (/^Bearer (\S+)$/i.exec(req.headers.authorization || '')?.[1] || url.searchParams.get('token')) : null
    const sid = file?.[2], id = file ? file[3] : legacyFile[2]
    const user = agent ? null : await userOf(req)
    if ((sid && !FILE_ID.test(sid)) || (id && !FILE_ID.test(id))) throw new AttachmentError(404, '附件不存在')
    if (!agent && !id && req.method === 'POST') {
      if (!user) throw new AttachmentError(401, '请先登录')
      requireAttachmentSender(sessionById(sid), user)
      return json(res, 200, await attachments.store(req, user, sid, () => requireAttachmentSender(sessionById(sid), user)))
    }
    if (id && (req.method === 'GET' || req.method === 'HEAD')) {
      // Browser visibility matches the session. An agent can only pull a file for a session it drives.
      const allowed = (agent || user) && attachments.referencedBy(id).some((s) => (!sid || s.id === sid) && (agent ? agentOwns(s, token) : true))
      if (!allowed) throw new AttachmentError(404, '附件不存在')
      return attachments.serve(req, res, attachments.get(id), !!imageFile)
    }
    throw new AttachmentError(405, '不支持的附件操作')
  }
  if (p === '/agent/ccs.mjs') return res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' }), res.end(fs.readFileSync(path.join(ROOT, '..', 'client', 'ccs.mjs')))
  if (p === '/agent/pi-share.ts') return res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }), res.end(fs.readFileSync(path.join(ROOT, '..', 'client', 'pi-share.ts')))
  if (p === '/agent/attachment-format.mjs') return res.writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' }), res.end(fs.readFileSync(path.join(ROOT, '..', 'client', 'attachment-format.mjs')))
  if (p === '/agent/install') return res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' }), res.end(installScript(PUBLIC_URL))

  const user = await userOf(req)
  if (!user) return json(res, 401, { error: 'unauthenticated' })

  if (p === '/' || p === '/index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    return res.end(fs.readFileSync(path.join(ROOT, 'public', 'index.html')))
  }
  if (p === '/guide') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    return res.end(fs.readFileSync(path.join(ROOT, 'public', 'guide.html')))
  }
  // Older open tabs can still stage files here; a file is never readable until a message references it.
  if (p === '/api/upload' && req.method === 'POST') return json(res, 200, await attachments.store(req, user))
  if (p === '/api/me') return json(res, 200, {
    email: user, server: PUBLIC_URL, accessLogout: Boolean(TEAM),
    attachmentLimits: { maxFile: MAX_FILE_BYTES, maxFiles: MAX_FILES, maxTotal: MAX_MESSAGE_BYTES },
  })
  if (p === '/api/token' && req.method === 'POST') {
    const token = 'ccs_' + crypto.randomBytes(24).toString('base64url')
    q('INSERT INTO tokens VALUES (?,?,?)').run(token, user, now())
    return json(res, 200, { token })
  }
  if (p === '/api/hosts') return json(res, 200, [...hosts.values()].filter((h) => h.ws.readyState === 1).map(hostView))
  const hm = p.match(/^\/api\/hosts\/([\w-]+)\/spawn$/)
  if (hm && req.method === 'POST') {
    const h = hosts.get(hm[1])
    if (!h || h.ws.readyState !== 1) return json(res, 404, { error: '这台机器不在线' })
    const { tool, cwd, prompt } = await readBody(req)
    if (!h.info.tools?.includes(tool)) return json(res, 400, { error: `这台机器没装 ${tool}` })
    // 同事只能选机器主人工作过的目录；主人可以填任意路径
    if (h.owner !== user && !h.info.dirs?.includes(cwd)) return json(res, 403, { error: '只能选择这台机器主人用过的项目目录' })
    if (typeof cwd !== 'string' || !cwd.startsWith('/')) return json(res, 400, { error: '目录要是绝对路径' })
    const spawnId = crypto.randomUUID()
    pendingSpawns.set(spawnId, { user, at: now() })
    h.ws.send(JSON.stringify({ t: 'spawn', spawnId, tool, cwd, prompt: String(prompt || '').slice(0, 20000), by: user }))
    return json(res, 200, { spawnId })
  }
  if (p === '/api/sessions') {
    return json(res, 200, q('SELECT * FROM sessions ORDER BY updated DESC LIMIT 200').all().map(sessionView))
  }
  const m = p.match(/^\/api\/sessions\/([\w-]+)(\/\w+)?$/)
  if (m) {
    const s = q('SELECT * FROM sessions WHERE id=?').get(m[1])
    if (!s) return json(res, 404, { error: 'no session' })
    if (m[2] === '/pending') return json(res, 200, { ids: q('SELECT id FROM inbox WHERE session_id=? AND delivered=0').all(s.id).map((r) => r.id) })
    if (m[2] === '/events') {
      const after = Number(url.searchParams.get('after')) || 0
      return json(res, 200, q(`SELECT e.*, (e.kind='web' AND EXISTS (SELECT 1 FROM inbox i WHERE 'web-'||i.id=e.uid AND i.delivered=0)) AS pending
        FROM events e WHERE e.session_id=? AND e.seq>? ORDER BY e.seq LIMIT 2000`).all(s.id, after))
    }
    if (m[2] === '/messages' && req.method === 'POST') {
      if (s.owner !== user && !s.allow_others) return json(res, 403, { error: '会话主人还没有允许同事发送消息' })
      const body = await readBody(req)
      const liveSession = sessionById(s.id)
      if (!liveSession) return json(res, 404, { error: '会话不存在' })
      if (liveSession.owner !== user && !liveSession.allow_others) return json(res, 403, { error: '会话主人还没有允许同事发送消息' })
      const id = typeof body.clientId === 'string' && UUID.test(body.clientId) ? body.clientId : crypto.randomUUID()
      const existing = q('SELECT author, session_id, delivered FROM inbox WHERE id=?').get(id)
      if (existing) {
        if (existing.author !== user || existing.session_id !== s.id) return json(res, 409, { error: '消息标记冲突' })
        return json(res, 200, { id, queued: !existing.delivered })
      }
      const text = String(body.text || '')
      if (body.files?.length) requireAttachmentSender(liveSession, user)
      const files = attachments.forMessage(body.files, user, s.id)
      if (!text.trim() && !files.length) return json(res, 400, { error: 'empty' })
      const fj = files.length ? JSON.stringify(files) : null
      const ts = now()
      let events
      db.exec('BEGIN')
      try {
        q('INSERT INTO inbox (id, session_id, author, text, created, files) VALUES (?,?,?,?,?,?)').run(id, s.id, user, text, ts, fj)
        events = addEvents(s.id, [{ uid: 'web-' + id, ts, role: 'user', kind: 'web', author: user, text, files, pending: 1 }])
        db.exec('COMMIT')
      } catch (e) { db.exec('ROLLBACK'); throw e }
      if (events.length) broadcast({ t: 'events', sessionId: s.id, events })
      deliverInbox(s.id)
      return json(res, 200, { id, queued: !online(s.id) })
    }
    if (m[2] === '/control' && req.method === 'POST') {
      if (s.owner !== user && !s.allow_others) return json(res, 403, { error: '会话主人还没有允许同事操作' })
      const { model, effort, ultracode } = (await readBody(req)) || {}
      const ws = agents.get(s.id)
      if (ws?.readyState !== 1 || mirrors.has(s.id)) return json(res, 409, { error: '会话不在线，切换不了' })
      if (s.tool === 'pi') {
        const settings = cmds.get(s.id)
        if (!settings?.models) return json(res, 409, { error: '请更新会话主人的 ccs 并重新打开 Pi 会话后再试' })
        if (ultracode !== undefined) return json(res, 400, { error: 'Pi 不支持 ultracode' })
        if (model === undefined && effort === undefined) return json(res, 400, { error: 'empty' })
        const target = settings.models.find((m) => m?.id === (model === undefined ? settings.current?.model : model))
        if (!target) return json(res, 400, { error: '该模型在这个 Pi 会话中不可用' })
        if (effort !== undefined && (!Array.isArray(target.efforts) || !target.efforts.includes(effort))) return json(res, 400, { error: '所选模型不支持这个思考等级' })
        ws.send(JSON.stringify({ t: 'control', model, effort, by: user }))
        return json(res, 200, { ok: true })
      }
      // 旧版 ccs 不认 ultracode（上报的 current 里没有这个字段）
      if (typeof ultracode === 'boolean' && typeof cmds.get(s.id)?.current?.ultracode !== 'boolean' && s.tool === 'claude') return json(res, 409, { error: '这个会话的本机 ccs 版本太旧，不支持 ultracode。请在那台电脑上重启这个会话（ccs claude --resume ' + s.id + '）' })
      if (!model && !effort && typeof ultracode !== 'boolean') return json(res, 400, { error: 'empty' })
      ws.send(JSON.stringify({ t: 'control', model: model ? String(model).slice(0, 80) : undefined, effort: effort ? String(effort).slice(0, 20) : undefined, ultracode: typeof ultracode === 'boolean' ? ultracode : undefined, by: user }))
      return json(res, 200, { ok: true })
    }
    if (m[2] === '/settings' && req.method === 'POST') {
      if (s.owner !== user) return json(res, 403, { error: '只有会话主人能修改' })
      const body = await readBody(req)
      if ('allow_others' in body) q('UPDATE sessions SET allow_others=? WHERE id=?').run(body.allow_others ? 1 : 0, s.id)
      if (typeof body.title === 'string' && body.title.trim()) q('UPDATE sessions SET title=?, title_locked=1 WHERE id=?').run(body.title.trim().slice(0, 120), s.id)
      pushSession(s.id)
      return json(res, 200, { ok: true })
    }
    if (!m[2] && req.method === 'DELETE') {
      if (s.owner !== user) return json(res, 403, { error: '只有会话主人能删除' })
      // 在线的 agent 断开并不再重连（4003），本机会话继续运行，只是不再同步
      agents.get(s.id)?.close(4003, 'session deleted')
      agents.delete(s.id); mirrors.delete(s.id); cmds.delete(s.id)
      for (const t of ['events', 'inbox']) q(`DELETE FROM ${t} WHERE session_id=?`).run(s.id)
      q('DELETE FROM sessions WHERE id=?').run(s.id)
      attachments.deleteSession(s.id)
      broadcast({ t: 'removed', id: s.id })
      return json(res, 200, { ok: true })
    }
  }
  json(res, 404, { error: 'not found' })
}
const server = http.createServer((req, res) => {
  request(req, res).catch((e) => {
    if (res.destroyed) return
    if (res.headersSent) return res.destroy()
    if (!req.complete) { res.shouldKeepAlive = false; req.resume() }
    if (e instanceof AttachmentError) return json(res, e.status, { error: e.message, ...(e.code ? { code: e.code } : {}) })
    console.error('HTTP request:', e.message)
    json(res, 500, { error: '请求失败，请重试' })
  })
})

// ---------- WebSocket ----------
const wss = new WebSocketServer({ noServer: true })
// 保活：每 20 秒发一次协议 ping 和应用层心跳 {"t":"hb"}（浏览器 JS 看不到协议 ping，要靠这个判断连接是否还活着）。
// 上一轮的 ping 没等到 pong，说明对方已经死了（休眠、断网），直接断开，会话才会及时显示离线
function keepAlive(ws) {
  ws.isAlive = true
  ws.on('pong', () => { ws.isAlive = true })
  const t = setInterval(() => {
    if (ws.readyState !== 1) return
    if (!ws.isAlive) return ws.terminate()
    ws.isAlive = false
    ws.ping()
    ws.send('{"t":"hb"}')
  }, 20000)
  ws.on('close', () => clearInterval(t))
}

server.on('upgrade', async (req, sock, head) => {
  const url = new URL(req.url, 'http://x')
  if (url.pathname === '/agent/host') {
    const row = q('SELECT email FROM tokens WHERE token=?').get(url.searchParams.get('token') || '')
    if (!row) return sock.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
    return wss.handleUpgrade(req, sock, head, (ws) => onHost(ws, row.email))
  }
  if (url.pathname === '/agent/ws') {
    const token = url.searchParams.get('token') || ''
    const row = q('SELECT email FROM tokens WHERE token=?').get(token)
    if (!row) return sock.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
    return wss.handleUpgrade(req, sock, head, (ws) => onAgent(ws, row.email, token))
  }
  if (url.pathname === '/ws' && (await userOf(req))) return wss.handleUpgrade(req, sock, head, (ws) => { webs.add(ws); keepAlive(ws); ws.on('close', () => webs.delete(ws)) })
  sock.end('HTTP/1.1 401 Unauthorized\r\n\r\n')
})

function onHost(ws, email) {
  let id = null
  keepAlive(ws)
  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw) } catch { return }
    if (m.t === 'host' && m.host?.id) {
      const old = hosts.get(m.host.id)
      if (old && old.owner !== email) return ws.close(4003, 'machine belongs to someone else')
      if (old && old.ws !== ws) old.ws.close(4000, 'replaced')
      id = m.host.id
      hosts.set(id, { ws, owner: email, info: m.host })
      broadcast({ t: 'hosts' })
    } else if (m.t === 'spawn_result' && !m.ok) {
      broadcast({ t: 'spawn_error', spawnId: m.spawnId, error: m.error || '创建失败' })
      pendingSpawns.delete(m.spawnId)
    }
  })
  ws.on('close', () => { if (id && hosts.get(id)?.ws === ws) { hosts.delete(id); broadcast({ t: 'hosts' }) } })
}

function onAgent(ws, email, token) {
  ws.agentToken = token; ws.email = email
  let sid = null
  keepAlive(ws)
  ws.on('message', (raw) => {
    let m
    try { m = JSON.parse(raw) } catch { return }
    if (!m || typeof m !== 'object') return
    if (m.t === 'hello') {
      const s = m.session
      if (typeof s?.id !== 'string' || !FILE_ID.test(s.id) || !['pi', 'claude', 'codex'].includes(s.tool)) return ws.close(4003, 'invalid session')
      const old = q('SELECT owner FROM sessions WHERE id=?').get(s.id)
      if (old && old.owner !== email) return ws.close(4003, 'session belongs to someone else')
      if (sid && sid !== s.id && agents.get(sid) === ws) { agents.delete(sid); cmds.delete(sid); pushSession(sid) } // /clear 后换了会话
      sid = s.id
      // 新会话默认允许同事发消息，主人可以在网页上关掉
      q(`INSERT INTO sessions (id, owner, tool, title, cwd, host, imported, created, updated, allow_others) VALUES (?,?,?,?,?,?,?,?,?,1)
         ON CONFLICT(id) DO UPDATE SET title=CASE WHEN title_locked=1 THEN title ELSE COALESCE(excluded.title, title) END, cwd=excluded.cwd, host=excluded.host, updated=excluded.updated`)
        .run(s.id, email, s.tool, s.title || null, s.cwd || '', s.host || '', m.imported ? 1 : 0, now(), now())
      if (!m.imported) {
        const old = agents.get(sid)
        if (m.readonly && old && !mirrors.has(sid)) return ws.close(4000, 'live agent present') // 已有双向 agent，不用跟随
        if (old && old !== ws) old.close(4000, 'replaced')
        agents.set(sid, ws)
        m.readonly ? mirrors.add(sid) : mirrors.delete(sid)
        ws.tool = s.tool
        ws.attachmentVersion = !m.readonly && s.attachmentVersion === 1 ? 1 : 0
        if (!m.readonly && s.tool === 'pi') q('UPDATE sessions SET attachment_version=? WHERE id=?').run(ws.attachmentVersion, sid)
        if (!m.readonly && (Array.isArray(s.commands) || Array.isArray(s.models))) cmds.set(sid, {
          commands: Array.isArray(s.commands) ? s.commands.slice(0, 300) : undefined, typeable: !!s.typeable,
          models: Array.isArray(s.models) ? (s.tool === 'pi' ? s.models : s.models.slice(0, 50)) : undefined,
          efforts: Array.isArray(s.efforts) ? s.efforts : undefined, current: s.current || null, perm: s.perm || null,
          // 工作模式：会话跑在本机系统沙箱里，只看得到工作区
          privacy: s.privacy && typeof s.privacy === 'object' ? { org: s.privacy.org ? String(s.privacy.org).slice(0, 120) : null, roots: Number(s.privacy.roots) || 0 } : null,
        })
        else cmds.delete(sid)
      }
      pushSession(sid)
      if (s.spawnId && pendingSpawns.has(s.spawnId)) { broadcast({ t: 'spawned', spawnId: s.spawnId, sessionId: sid }); pendingSpawns.delete(s.spawnId) }
      deliverInbox(sid)
    } else if (m.t === 'events' && sid && q('SELECT 1 FROM sessions WHERE id=?').get(sid)) { // 会话已删除则忽略
      if (Array.isArray(m.events)) {
        const events = addEvents(sid, m.events, true)
        if (events.length) broadcast({ t: 'events', sessionId: sid, events })
      }
    } else if (m.t === 'title' && sid) {
      q('UPDATE sessions SET title=? WHERE id=? AND title_locked=0').run(m.title, sid); pushSession(sid)
    } else if (m.t === 'status' && sid) {
      m.busy ? busy.add(sid) : busy.delete(sid); pushSession(sid)
    } else if (m.t === 'ack' && sid && agents.get(sid) === ws && !mirrors.has(sid) && Array.isArray(m.ids)) {
      const ack = q('UPDATE inbox SET delivered=? WHERE id=? AND session_id=? AND delivered=0')
      const ids = m.ids.filter((id) => typeof id === 'string' && UUID.test(id) && ack.run(now(), id, sid).changes)
      if (ids.length) broadcast({ t: 'delivered', sessionId: sid, ids })
    }
  })
  ws.on('close', () => {
    if (sid && agents.get(sid) === ws) { agents.delete(sid); mirrors.delete(sid); busy.delete(sid); cmds.delete(sid); pushSession(sid) }
  })
}

server.listen(PORT, '127.0.0.1', () => console.log(`share-build listening on 127.0.0.1:${server.address().port} (${PUBLIC_URL})`))
