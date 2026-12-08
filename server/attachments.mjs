import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { FILE_ID, MAX_FILE_BYTES, MAX_FILES, MAX_MESSAGE_BYTES, UUID, fileName } from '../client/attachment-format.mjs'

const STAGED_TTL = 24 * 60 * 60 * 1000
const TOO_BIG = '单个附件不能超过 100 MB'
// Keep cleaning obsolete preview copies when deleting files from older preview builds.
const SUFFIXES = ['', '.part', '.thumb', '.vision']
const RASTER_TYPES = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/gif', 'image/webp'])
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function rasterType(prefix) {
  if (prefix.length >= 16 && prefix.subarray(0, 8).equals(PNG_MAGIC) && prefix.toString('latin1', 12, 16) === 'IHDR') return 'image/png'
  if (prefix[0] === 0xff && prefix[1] === 0xd8 && prefix[2] === 0xff) return 'image/jpeg'
  if (/^GIF8[79]a$/.test(prefix.toString('latin1', 0, 6))) return 'image/gif'
  if (prefix.toString('latin1', 0, 4) === 'RIFF' && /^WEBPVP8[ LX]$/.test(prefix.toString('latin1', 8, 16))) return 'image/webp'
  return null
}

async function readRasterType(filename) {
  const file = await fsp.open(filename, 'r').catch(() => null)
  if (!file) return null
  try {
    const header = Buffer.alloc(16)
    const { bytesRead } = await file.read(header, 0, header.length, 0)
    return rasterType(header.subarray(0, bytesRead))
  } finally { await file.close() }
}

export class AttachmentError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code }
}

const metadata = (row) => ({ id: row.id, name: row.name, type: row.type, size: row.size })

function requestName(req) {
  try { return fileName(decodeURIComponent(String(req.headers['x-filename'] || 'file'))) }
  catch { throw new AttachmentError(400, '附件文件名无效') }
}

export function createAttachments(db, dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  db.exec(`CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, owner TEXT, name TEXT, type TEXT, size INTEGER, created INTEGER);
    CREATE TABLE IF NOT EXISTS file_refs (file_id TEXT NOT NULL, session_id TEXT NOT NULL, PRIMARY KEY (file_id, session_id));
    CREATE INDEX IF NOT EXISTS ref_session ON file_refs(session_id);`)
  if (!db.prepare('PRAGMA table_info(files)').all().some((r) => r.name === 'target_session')) db.exec('ALTER TABLE files ADD COLUMN target_session TEXT')
  db.exec(`CREATE INDEX IF NOT EXISTS files_target ON files(target_session);
    INSERT OR IGNORE INTO file_refs(file_id, session_id)
      SELECT f.id, i.session_id FROM inbox i JOIN sessions s ON s.id=i.session_id,
        json_each(CASE WHEN json_valid(i.files) THEN i.files ELSE '[]' END) j
      JOIN files f ON f.id=CASE WHEN j.type='object' THEN json_extract(j.value,'$.id') END
      WHERE i.files IS NOT NULL;`)

  const get = db.prepare('SELECT * FROM files WHERE id=?')
  const insert = db.prepare('INSERT INTO files (id, owner, name, type, size, created, target_session) VALUES (?,?,?,?,?,?,?)')
  const ref = db.prepare('INSERT OR IGNORE INTO file_refs (file_id, session_id) VALUES (?,?)')
  const hasRef = db.prepare('SELECT 1 FROM file_refs WHERE file_id=? LIMIT 1')
  const getRefs = db.prepare('SELECT s.id, s.owner FROM file_refs r JOIN sessions s ON s.id=r.session_id WHERE r.file_id=?')
  const deleteRow = db.prepare('DELETE FROM files WHERE id=?')
  const location = (id, suffix = '') => path.join(dir, id + suffix)
  const removeVariant = (id, suffix) => fsp.rm(location(id, suffix), { force: true }).catch((e) => console.error('attachment unlink:', e.code))
  const removeFiles = (id) => Promise.all(SUFFIXES.map((suffix) => removeVariant(id, suffix)))
  const dropUnreferenced = (id) => { if (!hasRef.get(id)) { deleteRow.run(id); void removeFiles(id) } }

  async function store(req, owner, sessionId = null, revalidate = () => {}) {
    if (Number(req.headers['content-length']) > MAX_FILE_BYTES) throw new AttachmentError(413, TOO_BIG)
    const name = requestName(req)
    const claimed = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
    const declaredType = claimed.length <= 128 && /^[\w.+-]+\/[\w.+-]+$/.test(claimed) ? claimed : 'application/octet-stream'
    const id = crypto.randomUUID(), header = Buffer.alloc(16)
    let size = 0, kept = false
    try {
      const source = Readable.from((async function* () {
        // Keep the HTTP socket alive long enough to respond with 413 on streaming overflow.
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          if (size + chunk.length > MAX_FILE_BYTES) throw new AttachmentError(413, TOO_BIG)
          if (size < header.length) chunk.copy(header, size, 0, Math.min(chunk.length, header.length - size))
          size += chunk.length
          yield chunk
        }
      })(), { objectMode: false })
      await pipeline(source, fs.createWriteStream(location(id, '.part'), { flags: 'wx', mode: 0o600 }))
      await fsp.rename(location(id, '.part'), location(id))
      revalidate() // Permissions may change while a file uploads.
      // The front end can recognize a raster even if the browser supplied no MIME type.
      const type = rasterType(header.subarray(0, size)) || (RASTER_TYPES.has(declaredType) ? 'application/octet-stream' : declaredType)
      insert.run(id, owner, name, type, size, Date.now(), sessionId)
      kept = true
      return { id, name, type, size }
    } finally { if (!kept) await removeFiles(id) }
  }

  function forMessage(value, user, sid) {
    if (value == null) return []
    if (!Array.isArray(value) || new Set(value).size !== value.length || value.some((id) => typeof id !== 'string' || !FILE_ID.test(id))) throw new AttachmentError(400, '附件列表无效')
    if (value.length > MAX_FILES) throw new AttachmentError(413, '每条消息最多 ' + MAX_FILES + ' 个附件')
    const rows = value.map((id) => get.get(id))
    if (rows.some((r) => !r || r.owner !== user || r.source_key != null || (r.target_session !== null && r.target_session !== sid))) throw new AttachmentError(400, '附件不存在、已过期或不属于当前会话', 'attachment_missing')
    if (rows.reduce((n, r) => n + r.size, 0) > MAX_MESSAGE_BYTES) throw new AttachmentError(413, '每条消息的附件合计不能超过 200 MB')
    return rows.map(metadata)
  }

  async function serve(req, res, row, inlineImage = false) {
    const filename = row && location(row.id)
    const stat = filename && await fsp.stat(filename).catch(() => null)
    if (!stat?.isFile()) throw new AttachmentError(404, '附件不存在')
    // Check the bytes on older uploads too. Only the authenticated image URL can inline rasters.
    const type = inlineImage ? await readRasterType(filename) : 'application/octet-stream'
    if (!type) throw new AttachmentError(404, '此附件不能内联显示')
    const name = encodeURIComponent(fileName(row.name)).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))
    res.writeHead(200, {
      'content-type': type, 'content-length': stat.size,
      'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff',
      'content-disposition': (inlineImage ? 'inline' : 'attachment') + "; filename*=UTF-8''" + name,
      ...(inlineImage ? { 'content-security-policy': "sandbox; default-src 'none'" } : {}),
    })
    if (req.method === 'HEAD') return res.end()
    await pipeline(fs.createReadStream(filename), res)
  }

  async function sweep() {
    const cutoff = Date.now() - STAGED_TTL
    for (const { id } of db.prepare('SELECT id FROM files WHERE created<? AND NOT EXISTS(SELECT 1 FROM file_refs WHERE file_id=files.id)').all(cutoff)) dropUnreferenced(id)
    for (const name of await fsp.readdir(dir)) {
      const id = name.split('.')[0], suffix = name.slice(id.length)
      if (!UUID.test(id) || get.get(id) || !SUFFIXES.includes(suffix)) continue
      const stat = await fsp.stat(path.join(dir, name)).catch(() => null)
      if (stat?.mtimeMs < cutoff && !get.get(id)) await removeVariant(id, suffix)
    }
  }
  const sweepLater = () => { void sweep().catch((e) => console.error('attachment cleanup:', e.message)) }
  sweepLater()
  setInterval(sweepLater, 60 * 60 * 1000).unref()

  return {
    store, serve, forMessage, get: (id) => get.get(id), referencedBy: (id) => getRefs.all(id),
    reference: (sid, files) => { for (const f of files || []) ref.run(f.id, sid) },
    deleteSession: (sid) => {
      const rows = db.prepare('SELECT id FROM files WHERE target_session=? UNION SELECT file_id FROM file_refs WHERE session_id=?').all(sid, sid)
      db.prepare('DELETE FROM file_refs WHERE session_id=?').run(sid)
      for (const { id } of rows) dropUnreferenced(id)
    },
  }
}
