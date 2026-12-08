import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import { installScript } from '../server/installer.mjs'

const exec = promisify(execFile)
const source = (file) => fs.readFileSync(new URL(file, import.meta.url), 'utf8')
const skillAt = (dir) => path.join(dir, 'skills', 'share-build', 'SKILL.md')
const configPath = '.ccs/config.json'

async function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ccs install '))
  t.after(() => fs.rmSync(home, { recursive: true, force: true }))
  const files = new Map([
    ['/agent/ccs.mjs', source('./ccs.mjs')],
    ['/agent/attachment-format.mjs', source('./attachment-format.mjs')],
    ['/agent/pi-share.ts', source('./pi-share.ts')],
    ['/agent/skill.md', source('./skill/SKILL.md')],
  ])
  const server = http.createServer((req, res) => {
    res.writeHead(files.has(req.url) ? 200 : 404)
    res.end(files.get(req.url))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const url = `http://127.0.0.1:${server.address().port}`
  files.set('/agent/install', installScript(url))
  const bin = path.join(home, 'bin')
  const env = { HOME: home, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin` }
  const run = (file, args) => exec(file, args, { env, timeout: 10_000 })
  return {
    env, bin, files,
    install: () => run('/bin/sh', ['-c', files.get('/agent/install')]),
    ccs: (...args) => run(path.join(home, '.local/bin/ccs'), args),
    read: (f) => fs.readFileSync(path.join(home, f), 'utf8'),
    exists: (f) => fs.existsSync(path.join(home, f)),
    mkdir: (d) => fs.mkdirSync(path.join(home, d), { recursive: true }),
    login: () => {
      const config = JSON.stringify({ server: `${url}/`, token: 'ccs_test', claudeArgs: ['--test'] })
      fs.writeFileSync(path.join(home, configPath), config, { mode: 0o600 })
      return config
    },
  }
}

test('ccs update refreshes the CLI, Pi extension and skills without changing login configuration', async (t) => {
  const f = await fixture(t)
  f.mkdir('.claude')
  f.mkdir('.codex')
  f.mkdir('bin')
  // Pi may be installed and on PATH without an agent directory yet.
  fs.writeFileSync(path.join(f.bin, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  await f.install()
  const config = f.login()
  assert.match((await f.ccs('--help')).stdout, /ccs update/)
  const assets = [
    ['ccs.mjs', '.ccs/ccs.mjs'],
    ['attachment-format.mjs', '.ccs/attachment-format.mjs'],
    ['pi-share.ts', '.ccs/pi-share.ts'],
    ...['.claude', '.codex', '.pi/agent'].map((dir) => ['skill.md', skillAt(dir)]),
  ]
  for (const [name, dest] of assets) assert.equal(f.read(dest), f.files.get(`/agent/${name}`))
  for (const name of ['ccs.mjs', 'attachment-format.mjs', 'pi-share.ts', 'skill.md']) {
    f.files.set(`/agent/${name}`, `${f.files.get(`/agent/${name}`)}\n\n` + (name.endsWith('.md') ? '更新说明\n' : '// updated\n'))
  }

  assert.match((await f.ccs('update')).stdout, /ccs 更新完成/)
  for (const [name, dest] of assets) assert.equal(f.read(dest), f.files.get(`/agent/${name}`))
  assert.equal(f.read(configPath), config)
})

test('installer puts the Pi skill in PI_CODING_AGENT_DIR when it is set', async (t) => {
  const f = await fixture(t)
  f.env.PI_CODING_AGENT_DIR = '~/custom pi'
  await f.install()
  assert.equal(f.read(skillAt('custom pi')), f.files.get('/agent/skill.md'))
  for (const dir of ['.pi', '.claude', '.codex']) assert.equal(f.exists(dir), false)
})

test('ccs update leaves the previous installation intact when an asset download fails', async (t) => {
  const f = await fixture(t)
  f.mkdir('.pi/agent')
  await f.install()
  f.login()
  const tracked = [
    '.local/bin/ccs', '.ccs/ccs.mjs', '.ccs/attachment-format.mjs', '.ccs/pi-share.ts', configPath, skillAt('.pi/agent'),
  ]
  const before = tracked.map(f.read)
  f.files.set('/agent/attachment-format.mjs', '// new attachment format\n')
  f.files.set('/agent/pi-share.ts', '// new Pi extension\n')
  f.files.delete('/agent/skill.md') // Late failure, after the code has been downloaded.

  await assert.rejects(f.ccs('update'), /404/)
  assert.deepEqual(tracked.map(f.read), before)
})

test('ccs update rejects unexpected installer responses without executing them', async (t) => {
  const f = await fixture(t)
  await f.install()
  f.login()
  f.files.set('/agent/install', 'touch "$HOME/not-the-installer"\n')
  await assert.rejects(f.ccs('update'), /未返回有效的 ccs 安装脚本/)
  assert.equal(f.exists('not-the-installer'), false)
})
