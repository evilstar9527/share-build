import { accessSync, constants } from 'node:fs'
import { isAbsolute, join } from 'node:path'

const [release, data, logs] = process.argv.slice(2)
const team = process.env.ACCESS_TEAM_DOMAIN
const aud = process.env.ACCESS_AUD
const url = process.env.PUBLIC_URL
const port = process.env.PORT ?? '8791'
const label = process.env.LAUNCHD_LABEL ?? 'com.share-build.staging'
const node = process.env.NODE_BIN ?? process.execPath

function fail(message) {
  console.error(message)
  process.exit(1)
}

if (![release, data, logs, node].every((p) => p && isAbsolute(p))) {
  fail('Usage: node deploy/macos-plist.mjs /absolute/release /absolute/data /absolute/logs (optional absolute NODE_BIN)')
}
if (!/^[a-z0-9-]+\.cloudflareaccess\.com$/i.test(team ?? '') || !aud?.trim()) {
  fail('Set ACCESS_TEAM_DOMAIN and the web app ACCESS_AUD before creating the launchd configuration.')
}
const origin = URL.parse(url ?? '')
if (origin?.protocol !== 'https:' || origin.origin !== url) fail('PUBLIC_URL must be an HTTPS origin without a path or trailing slash.')
if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) fail('PORT must be in 1–65535.')
if (!/^[a-zA-Z0-9.-]+$/.test(label)) fail('Invalid LAUNCHD_LABEL.')

const server = join(release, 'server')
try {
  accessSync(node, constants.X_OK)
  accessSync(join(server, 'server.mjs'), constants.R_OK)
  for (const dir of [data, logs]) accessSync(dir, constants.W_OK | constants.X_OK)
} catch (error) {
  fail(`Check the runtime and release, data and log paths: ${error.message}`)
}

const escapeXML = (s) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[c])
const string = (s) => `<string>${escapeXML(s)}</string>`
const entry = (k, v) => `<key>${k}</key>${string(v)}`
const env = { PORT: port, DATA_DIR: data, PUBLIC_URL: url, ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: aud, DEV_USER: '' }

console.log(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  ${entry('Label', label)}
  <key>ProgramArguments</key><array>${string(node)}${string(join(server, 'server.mjs'))}</array>
  ${entry('WorkingDirectory', server)}
  <key>EnvironmentVariables</key><dict>
    ${Object.entries(env).map(([k, v]) => entry(k, v)).join('\n    ')}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>Umask</key><integer>63</integer>
  ${entry('StandardOutPath', join(logs, 'server.log'))}
  ${entry('StandardErrorPath', join(logs, 'server-error.log'))}
</dict>
</plist>`)
