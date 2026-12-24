/**
 * Errors thrown by WhatsApp's library (Baileys) → errors WhatsOps can answer with.
 *
 * Baileys throws `Boom` errors: network trouble carries `output.statusCode` (428 connection closed,
 * 408 timed out / connection lost), a refused query carries WhatsApp's own code in `data`
 * (403 forbidden, 404 item-not-found, …) with `output.statusCode` 500. Left alone they became
 * "500 Internal error" answers and malfunction reports, although nothing in WhatsOps was broken.
 */
import { AppError } from '../util.js'

type BoomLike = { message?: string; data?: unknown; output?: { statusCode?: number }; isBoom?: boolean }

const UPLOAD_FAILED = 'Media upload failed on all hosts'

/** The file could not be uploaded to WhatsApp's media servers: nothing was sent yet. */
export function isMediaUploadFailure(e: unknown): boolean {
  return String((e as BoomLike)?.message ?? '') === UPLOAD_FAILED
}

/** WhatsApp's code for a refused query (`<error code="403" text="forbidden"/>`), when there is one. */
function waCode(e: BoomLike): number | null {
  const d = typeof e.data === 'number' ? e.data : typeof e.data === 'string' && /^\d{3}$/.test(e.data) ? Number(e.data) : NaN
  return Number.isInteger(d) && d >= 400 && d < 600 ? d : null
}

/** A Baileys error as an AppError (code + HTTP status), or null for anything else (a real bug). */
export function waError(err: unknown): AppError | null {
  if (!err || typeof err !== 'object' || err instanceof AppError) return null
  const e = err as BoomLike
  const msg = String(e.message ?? '')
  const http = e.output?.statusCode
  if (msg === UPLOAD_FAILED) {
    return new AppError('MEDIA_UPLOAD_FAILED', 'WhatsApp\'s media servers did not take the file (network trouble). Nothing was sent: try again in a few minutes', 502)
  }
  if (msg === 'Connection Closed' || (http === 428 && /connection/i.test(msg))) {
    return new AppError('CONNECTION_LOST', 'The connection to WhatsApp dropped during the request. WhatsOps reconnects by itself: try again in a few seconds', 503)
  }
  if (msg === 'Timed Out' || msg === 'Connection Lost' || (http === 408 && /time|lost/i.test(msg))) {
    return new AppError('WA_TIMEOUT', 'WhatsApp did not answer in time: try again in a few seconds', 504)
  }
  const code = waCode(e)
  if (code !== null && e.isBoom === true) {
    const text = msg || 'error'
    if (code === 404) return new AppError('WA_NOT_FOUND', 'WhatsApp says it does not exist ({0})', 404, [text])
    if (code === 429) return new AppError('WA_RATE_LIMITED', 'WhatsApp asks to slow down ({0}): try again later', 429, [text])
    // 401/403 from WhatsApp is about this number's rights, not about the caller's API key
    if (code === 401 || code === 403) return new AppError('WA_FORBIDDEN', 'WhatsApp does not allow it for this number ({0})', 403, [text])
    if (code < 500) return new AppError('WA_REFUSED', 'WhatsApp refused the request ({0} {1})', 400, [code, text])
    return new AppError('WA_UNAVAILABLE', 'WhatsApp could not do it right now ({0} {1}): try again later', 503, [code, text])
  }
  return null
}

/**
 * Run a send whose media is uploaded first; when the upload failed on every host (so nothing was sent),
 * wait and try once more. `beforeRetry` can refresh the media connection.
 */
export async function withUploadRetry<T>(fn: () => Promise<T>, o: { retries?: number; delayMs?: number; beforeRetry?: () => Promise<unknown>; onRetry?: (e: unknown) => void } = {}): Promise<T> {
  const retries = o.retries ?? 1
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn()
    } catch (e) {
      if (!isMediaUploadFailure(e) || attempt >= retries) throw e
      o.onRetry?.(e)
      await new Promise((r) => setTimeout(r, o.delayMs ?? 5_000))
      await o.beforeRetry?.().catch(() => undefined)
    }
  }
}
