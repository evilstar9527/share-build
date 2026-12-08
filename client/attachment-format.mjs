export const MAX_FILE_BYTES = 100_000_000
export const MAX_MESSAGE_BYTES = 200_000_000
export const MAX_FILES = 5
export const FILE_ID = /^[\w-]{1,128}$/
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export function fileName(value) {
  const safe = String(value || '').split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f\uD800-\uDFFF:*?"<>|]/gu, '_').trim().replace(/^\.+|[. ]+$/g, '')
  let short = ''
  for (const ch of safe) {
    if (Buffer.byteLength(short + ch) > 200) break
    short += ch
  }
  return /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(short) ? '_' + short : short || 'file'
}
