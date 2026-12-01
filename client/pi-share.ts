import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent'
import { Link, toolSummary } from './ccs.mjs'

const SHARE = 'CCS_PI_SHARE'
const WEB_MESSAGE = 'share-build'
const POLL_MS = 350
const RETRY_MS = 15_000

type InboxItem = { id: string; text: string; files?: unknown[] }
type SharedEvent = { uid: string; ts: number; role: 'user' | 'assistant' | 'tool'; text: string; kind?: 'local'; ref?: string }

function inboxId(entry: SessionEntry): string | undefined {
  if (entry.type !== 'custom_message' || entry.customType !== WEB_MESSAGE) return
  const id = (entry.details as { inboxId?: unknown } | null)?.inboxId
  if (typeof id === 'string') return id
}

function eventsFor(entry: SessionEntry): SharedEvent[] {
  if (entry.type !== 'message') return []
  const { message } = entry
  const base = { uid: entry.id, ts: Date.parse(entry.timestamp) || message.timestamp }
  if (message.role === 'user') {
    const text = (typeof message.content === 'string' ? message.content : message.content.map((b) => b.type === 'text' ? b.text : '[image]').join('\n')).trim()
    return text ? [{ ...base, role: 'user', kind: 'local', text }] : []
  }
  if (message.role !== 'assistant') return []
  return message.content.flatMap((b, i): SharedEvent[] => {
    const block = { ...base, uid: `${entry.id}:${i}` }
    if (b.type === 'text' && b.text.trim()) return [{ ...block, role: 'assistant', text: b.text }]
    if (b.type === 'toolCall') return [{ ...block, role: 'tool', ref: b.id, text: toolSummary(b.name, b.arguments || {}) }]
    return [] // Do not share thinking, context entries, or tool output.
  })
}

function share(pi: ExtensionAPI, ctx: ExtensionContext, id: string, file: string) {
  const manager = ctx.sessionManager
  const seen = new Set(manager.getEntries().map(inboxId).filter((id): id is string => !!id))
  const pending = new Map<string, InboxItem>()
  let link: Link | undefined
  let cursor: string | null = null
  let fallbackTitle: string | undefined
  let attempt: { id: string; at: number } | undefined

  const stop = () => { clearInterval(timer); link?.close() }
  const disable = (reason: string) => {
    process.env[SHARE] = '0'
    stop()
    ctx.ui.notify(`Share Build: ${reason}`, 'warning')
  }

  function onInbox(items: InboxItem[]) {
    const ack: string[] = []
    for (const item of items) {
      if (seen.has(item.id)) ack.push(item.id)
      else if (!item.files?.length) pending.set(item.id, item)
    }
    if (ack.length) link?.ack(ack)
  }

  function tick() {
    if (!existsSync(file)) return // Pi has not persisted its first local message yet.
    if (link?.closed) return disable('sharing has been disconnected; this Pi session will continue locally.')
    const leaf = manager.getLeafId()
    if (!link || leaf !== cursor) {
      const branch = manager.getBranch()
      const after = cursor === null ? -1 : branch.findIndex((entry) => entry.id === cursor)
      if (cursor !== null && after < 0) return disable('the active branch changed; sharing stopped.')
      const entries = branch.slice(after + 1)
      const events = entries.flatMap(eventsFor)
      fallbackTitle ??= events.find((event) => event.role === 'user')?.text.replace(/\s+/g, ' ').slice(0, 120)
      const title = manager.getSessionName()?.slice(0, 120) || fallbackTitle || 'Pi'
      if (!link) {
        link = new Link({ onInbox })
        link.setSession({ id: `pi-${id}`, tool: 'pi', title, cwd: ctx.cwd, host: hostname() })
        link.start()
      } else link.update({ title })
      for (let i = 0; i < events.length; i += 200) link.push(events.slice(i, i + 200))

      const ack: string[] = []
      for (const entry of entries) {
        const delivered = inboxId(entry)
        if (!delivered) continue
        seen.add(delivered)
        if (pending.delete(delivered)) ack.push(delivered)
        if (attempt?.id === delivered) attempt = undefined
      }
      if (ack.length) link.ack(ack)
      cursor = leaf
    }

    const busy = !ctx.isIdle()
    link.status(busy)
    if (busy || ctx.hasPendingMessages() || !ctx.model || !link.open) return
    const item = pending.values().next().value
    if (!item || (attempt?.id === item.id && Date.now() - attempt.at < RETRY_MS)) return
    attempt = { id: item.id, at: Date.now() }
    // A custom message is model input, not a TUI command. Its persisted inbox ID is
    // the receipt, so reconnecting or reopening this session does not replay it.
    pi.sendMessage({ customType: WEB_MESSAGE, display: true, content: item.text, details: { inboxId: item.id } }, { triggerTurn: true, deliverAs: 'followUp' })
  }

  const timer = setInterval(() => {
    try { tick() } catch { disable('sync stopped unexpectedly; this Pi session will continue locally.') }
  }, POLL_MS)
  timer.unref()
  return { stop, disable }
}

export default function (pi: ExtensionAPI) {
  let active: ReturnType<typeof share> | undefined
  pi.on('session_start', (event, ctx) => {
    if (process.env[SHARE] !== '1' || ctx.mode !== 'tui') return
    if (event.reason !== 'startup' && event.reason !== 'reload') {
      process.env[SHARE] = '0'
      return
    }
    const file = ctx.sessionManager.getSessionFile()
    const id = ctx.sessionManager.getSessionId()
    if (!file || !/^[\w-]{1,128}$/.test(id)) {
      ctx.ui.notify('Share Build: sharing requires a saved Pi session with a valid session ID.', 'warning')
      return
    }
    active = share(pi, ctx, id, file)
    if (event.reason === 'startup') ctx.ui.notify('Share Build is enabled for this session. Teammates can send messages unless disabled on the web.', 'info')
  })
  pi.on('session_shutdown', (event) => {
    if (event.reason !== 'reload') process.env[SHARE] = '0'
    active?.stop()
    active = undefined
  })
  pi.on('session_before_tree', ({ preparation }) => {
    if (preparation.oldLeafId === preparation.targetId) return
    active?.disable('sharing stopped before changing the active branch.')
    active = undefined
  })
}
