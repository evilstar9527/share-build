import { existsSync } from 'node:fs'
import { hostname } from 'node:os'
import { getSupportedThinkingLevels } from '@earendil-works/pi-ai/models'
import type { ExtensionAPI, ExtensionContext, SessionEntry } from '@earendil-works/pi-coding-agent'
import { Link, downloadAttachment, fileMessage, privacyFromEnv, toolSummary } from './ccs.mjs'

const SHARE = 'CCS_PI_SHARE'
const WEB_MESSAGE = 'share-build'
const POLL_MS = 350
const RETRY_MS = 15_000
const MODEL_REFRESH_MS = 5_000

type Attachment = { id: string; name: string; size: number }
type InboxItem = { id: string; text: string; files?: Attachment[] }
type SharedEvent = { uid: string; ts: number; role: 'user' | 'assistant' | 'tool' | 'note'; text: string; kind?: 'local' | 'attachment'; ref?: string }
type PiModel = NonNullable<ExtensionContext['model']>
type Control = { model?: string; effort?: string }

const modelRef = (model: PiModel) => `${model.provider}/${model.id}`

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
    const text = (typeof message.content === 'string' ? message.content : message.content.flatMap((b) => b.type === 'text' ? [b.text] : []).join('\n')).trim()
    return text ? [{ ...base, role: 'user', kind: 'local', text }] : []
  }
  if (message.role !== 'assistant') return [] // Terminal images, tool results, and thinking are not shared.
  return message.content.flatMap((b, i): SharedEvent[] => {
    const block = { ...base, uid: entry.id + ':' + i }
    if (b.type === 'text' && b.text.trim()) return [{ ...block, role: 'assistant', text: b.text }]
    if (b.type === 'toolCall') return [{ ...block, role: 'tool', ref: b.id, text: toolSummary(b.name, b.arguments || {}) }]
    return []
  })
}

async function prepare(sid: string, item: InboxItem, signal: AbortSignal) {
  const paths: string[] = []
  for (const file of item.files || []) paths.push(await downloadAttachment(sid, file, signal))
  return fileMessage(item.text, paths)
}

function share(pi: ExtensionAPI, ctx: ExtensionContext, id: string, file: string) {
  const sid = 'pi-' + id, controller = new AbortController(), signal = controller.signal
  const manager = ctx.sessionManager
  const seen = new Set(manager.getEntries().map(inboxId).filter((id): id is string => !!id))
  const pending = new Map<string, InboxItem>()
  let link: Link | undefined
  let cursor: string | null = null
  let fallbackTitle: string | undefined
  let attempt: { id: string; at: number } | undefined
  let downloadRetry: { id: string; at: number } | undefined
  let prepared: { id: string; text: string } | undefined, preparing = false
  let control: Control | undefined
  let applying = false
  let lastError: { at: number; field?: keyof Control } | undefined
  let catalogModel: PiModel | undefined
  let refreshAt = 0

  const stop = () => { controller.abort(); clearInterval(timer); link?.close() }
  const disable = (reason: string) => {
    process.env[SHARE] = '0'
    stop()
    ctx.ui.notify(`Share Build: ${reason}`, 'warning')
  }

  function onInbox(items: InboxItem[]) {
    const ack: string[] = []
    for (const item of items) {
      if (seen.has(item.id)) ack.push(item.id)
      else pending.set(item.id, item)
    }
    if (ack.length) link?.ack(ack)
  }

  function startPrepare(item: InboxItem) {
    preparing = true
    void prepare(sid, item, signal).then((text) => {
      if (!signal.aborted && pending.has(item.id)) prepared = { id: item.id, text }
    }, () => {
      if (signal.aborted) return
      const text = '本机暂时未能下载附件，Share Build 会自动重试。'
      if (downloadRetry?.id !== item.id) {
        ctx.ui.notify(text, 'warning')
        link?.push([{ uid: 'attachment-retry-' + item.id, ts: Date.now(), role: 'note', kind: 'attachment', text }])
      }
      downloadRetry = { id: item.id, at: Date.now() }
    }).finally(() => { preparing = false })
  }

  function availableModels() {
    const scope = ctx.scopedModels?.length ? new Set(ctx.scopedModels.map(({ model }) => modelRef(model))) : undefined
    return new Map(ctx.modelRegistry.getAvailable().filter((model) => !scope || scope.has(modelRef(model))).map((model) => [modelRef(model), model]))
  }

  function modelState() {
    const model = ctx.model, now = Date.now()
    const current = { model: model && modelRef(model), effort: model && pi.getThinkingLevel(), syncing: !!control || applying, lastError }
    if (model === catalogModel && now < refreshAt) return { current }
    const choices = availableModels()
    if (model) choices.set(modelRef(model), model)
    catalogModel = model
    refreshAt = now + MODEL_REFRESH_MS
    const models = [...choices].map(([id, m]) => ({ id, label: m.name || m.id, provider: m.provider, efforts: getSupportedThinkingLevels(m) }))
    return { models, current }
  }

  function onControl(message: Control) {
    const { model, effort } = message
    const change = { ...(typeof model === 'string' && { model }), ...(typeof effort === 'string' && { effort }) }
    if (!change.model && !change.effort) return
    // A new model selection supersedes a level queued for the previous model.
    if (change.model && change.model !== control?.model) control = undefined
    control = { ...control, ...change }
  }

  async function applyControl({ model, effort }: Control) {
    let field: keyof Control | undefined = model && effort ? undefined : model ? 'model' : 'effort'
    try {
      if (model && (!ctx.model || model !== modelRef(ctx.model))) {
        const target = availableModels().get(model)
        if (!target || !await pi.setModel(target)) throw new Error('Model unavailable')
        if (link?.closed) return
        // Pi's footer may not redraw on a model change if thinking stays the same.
        ctx.ui.notify(`Share Build: model switched to ${target.name || target.id} from the web.`, 'info')
      }
      if (effort && !link?.closed) {
        field = 'effort'
        const level = ctx.model && getSupportedThinkingLevels(ctx.model).find((l) => l === effort)
        if (!level) throw new Error('Unsupported thinking level')
        pi.setThinkingLevel(level)
      }
    } catch {
      // Do not include errors from provider/auth code in shared metadata.
      lastError = { at: Date.now(), field }
    } finally {
      applying = false
    }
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
      fallbackTitle ??= events.find((e) => e.role === 'user')?.text.replace(/\s+/g, ' ').slice(0, 120)
      const title = manager.getSessionName()?.slice(0, 120) || fallbackTitle || 'Pi'
      if (!link) {
        link = new Link({ onInbox, onControl })
        link.setSession({ id: sid, tool: 'pi', title, cwd: ctx.cwd, host: hostname(), attachmentVersion: 1, privacy: privacyFromEnv(), ...modelState() })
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
        if (prepared?.id === delivered) prepared = undefined
        if (downloadRetry?.id === delivered) downloadRetry = undefined
      }
      if (ack.length) link.ack(ack)
      cursor = leaf
    }

    const busy = !ctx.isIdle()
    link.status(busy)
    link.update(modelState())
    if (busy || ctx.hasPendingMessages() || applying || !link.open) return
    // Apply settings before starting the next turn from a web message.
    if (control) {
      const change = control
      control = undefined
      applying = true
      void applyControl(change)
      return
    }
    if (!ctx.model) return
    const item = pending.values().next().value
    if (!item || (attempt?.id === item.id && Date.now() - attempt.at < RETRY_MS)) return
    let content = item.text
    if (item.files?.length) {
      if (prepared?.id !== item.id) {
        if (!preparing && !(downloadRetry?.id === item.id && Date.now() - downloadRetry.at < RETRY_MS)) startPrepare(item)
        return
      }
      content = prepared.text
    }
    attempt = { id: item.id, at: Date.now() }
    // Only a persisted custom message is a receipt; reconnecting does not replay it.
    try {
      pi.sendMessage({ customType: WEB_MESSAGE, display: true, content, details: { inboxId: item.id } }, { triggerTurn: true, deliverAs: 'followUp' })
    } catch { ctx.ui.notify('Share Build: 消息尚未送达，将重试。', 'warning') }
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
    if (!file || !/^[\w-]{1,125}$/.test(id)) {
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
