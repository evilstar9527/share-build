// 工作模式：组织识别、环境变量清理，以及（macOS 上）沙箱实际拦得住工作区以外的东西
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// ccs 在加载时读取 HOME，所以先换成临时目录再加载
const home = realpathSync(mkdtempSync(join(tmpdir(), 'ccs-privacy-')))
process.env.HOME = home
const { gitOrg, privacyEnv, workspace, privacyProfile } = await import('./ccs.mjs')
test.after(() => rmSync(home, { recursive: true, force: true }))

const repo = (rel, origin) => {
  const d = join(home, rel)
  mkdirSync(join(d, '.git'), { recursive: true })
  writeFileSync(join(d, '.git', 'config'), origin ? `[core]\n\tbare = false\n[remote "origin"]\n\turl = ${origin}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n` : '[core]\n')
  writeFileSync(join(d, 'README.md'), rel)
  return d
}

test('gitOrg understands https, ssh and scp-style remotes', () => {
  assert.equal(gitOrg('https://github.com/Acme-Corp/share-build.git'), 'github.com/acme-corp')
  assert.equal(gitOrg('git@github.com:Acme-Corp/ios-app.git'), 'github.com/acme-corp')
  assert.equal(gitOrg('ssh://git@codeup.aliyun.com:22/acme/app'), 'codeup.aliyun.com/acme')
  assert.equal(gitOrg('https://github.com/Disdjj/JHerdr'), 'github.com/disdjj')
  assert.equal(gitOrg(null), null)
})

test('privacyEnv drops secret-looking variables but keeps what agents need', () => {
  const env = privacyEnv({ PATH: '/bin', HOME: '/h', CLOUDFLARE_TOKEN: 'x', ALI_CLOUD_SECRET_KEY: 'x', ACME_PAT_TOKEN: 'x', OPENROUTER_API_KEY: 'x',
    ANTHROPIC_API_KEY: 'keep', OPENAI_API_KEY: 'keep', SSH_AUTH_SOCK: '/s', ANDROID_HOME: '/a', GITHUB_RUNNER_TOKEN: 'x' })
  assert.deepEqual(Object.keys(env).sort(), ['ANDROID_HOME', 'ANTHROPIC_API_KEY', 'HOME', 'OPENAI_API_KEY', 'PATH', 'SSH_AUTH_SOCK'])
})

test('workspace is every local repo of the same organization, plus worktrees', () => {
  const a = repo('code/acme/app', 'git@github.com:acme/app.git')
  const b = repo('acme-api', 'https://github.com/Acme/api.git')
  repo('other/secret', 'https://github.com/other-co/secret.git')
  // b 的 worktree 放在 home 别处
  const wt = join(home, '.tool', 'worktrees', 'api-feature')
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(wt, '.git'), `gitdir: ${join(b, '.git', 'worktrees', 'api-feature')}\n`)
  mkdirSync(join(b, '.git', 'worktrees', 'api-feature'), { recursive: true })
  writeFileSync(join(b, '.git', 'worktrees', 'api-feature', 'gitdir'), join(wt, '.git') + '\n')
  const ws = workspace(a)
  assert.equal(ws.org, 'github.com/acme')
  assert.deepEqual(ws.roots, [b, wt, a].sort())
  // 不在仓库里：只有当前目录；home 本身不算工作区
  assert.deepEqual(workspace(home).roots, [])
})

test('sandbox only lets the agent see the workspace', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  const a = join(home, 'code/acme/app')
  mkdirSync(join(home, 'Documents'), { recursive: true })
  writeFileSync(join(home, 'Documents', 'diary.txt'), 'private')
  writeFileSync(join(home, '.zshrc'), 'export SECRET_TOKEN=x')
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true })
  writeFileSync(join(home, '.claude', 'settings.json'), '{}')
  const profile = privacyProfile(workspace(a))
  const can = (cmd) => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', cmd], { cwd: a }).status === 0
  assert.ok(can(`cat ${a}/README.md`), 'own repo')
  assert.ok(can(`cat ${home}/acme-api/README.md`), 'same-org repo')
  assert.ok(can(`echo x > ${a}/out.txt`), 'write own repo')
  assert.ok(can(`cat ${home}/.claude/settings.json && ls ${home}/.claude/skills`), 'agent config and skills')
  assert.ok(!can(`cat ${home}/other/secret/README.md`), 'other-org repo')
  assert.ok(!can(`cat ${home}/Documents/diary.txt`), 'personal files')
  assert.ok(!can(`cat ${home}/.zshrc`), 'shell config')
  assert.ok(!can(`ls ${home}`), 'listing home')
  assert.ok(!can(`echo x > ${home}/planted`), 'write elsewhere in home')
  execFileSync('/bin/test', ['!', '-e', join(home, 'planted')])
})

// 放宽沙箱只能由主人在沙箱外做：会话里的 AI 不能改 ccs / agent 的配置和可执行文件，也不能借 tmux 等在沙箱外起进程
test('sandbox cannot relax or escape itself', { skip: process.platform !== 'darwin' && 'macOS only' }, () => {
  const a = join(home, 'code/acme/app')
  mkdirSync(join(home, '.ccs', 'sessions'), { recursive: true })
  writeFileSync(join(home, '.ccs', 'config.json'), '{}')
  mkdirSync(join(home, '.ccs', 'mirror', 'x'), { recursive: true })
  writeFileSync(join(home, '.ccs', 'mirror', 'x', 's.jsonl'), '{}')
  writeFileSync(join(home, '.claude.json'), '{}')
  mkdirSync(join(home, '.codex'), { recursive: true })
  writeFileSync(join(home, '.codex', 'config.toml'), '')
  mkdirSync(join(a, '.git', 'hooks'), { recursive: true })
  const sock = join(home, 'tmux-test')
  const tmux = spawnSync('tmux', ['-S', sock, 'new-session', '-d', 'sleep 60'])
  test.after(() => spawnSync('tmux', ['-S', sock, 'kill-server']))
  const profile = privacyProfile(workspace(a))
  const can = (cmd) => spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', cmd], { cwd: a }).status === 0
  assert.ok(can(`cat ${home}/.ccs/config.json`), 'ccs config stays readable')
  assert.ok(!can(`echo x > ${home}/.ccs/config.json`), 'ccs config')
  assert.ok(!can(`echo '{}' > ${home}/.ccs/sessions/evil.json`), 'session registry (ccs host resumes from it)')
  assert.ok(!can(`echo x > ${home}/.claude/settings.json`), 'claude settings')
  assert.ok(!can(`mkdir ${home}/.claude/skills/evil`), 'claude skills')
  assert.ok(!can(`echo x > ${home}/.claude.json`), 'claude MCP config')
  assert.ok(!can(`echo x > ${home}/.codex/config.toml`), 'codex config')
  assert.ok(!can(`touch ${a}/.git/hooks/pre-commit`), 'git hooks')
  assert.ok(can(`touch ${home}/.claude/projects-ok && rm ${home}/.claude/projects-ok`), 'agent state stays writable')
  assert.ok(!can(`ls ${home}/.ccs/mirror`), 'other sessions in the mirror cannot be listed')
  assert.ok(can(`cat ${home}/.ccs/mirror/x/s.jsonl`), 'own mirror file by name')
  if (tmux.status === 0) assert.ok(!can(`tmux -S ${sock} new-window 'true'`), 'tmux server outside the sandbox')
  assert.ok(!can('open -g -a Calculator'), 'opening apps')
})
