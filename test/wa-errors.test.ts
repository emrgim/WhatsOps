import { Boom } from '@hapi/boom'
import { describe, expect, it } from 'vitest'
import { apiLogLevel } from '../src/log.js'
import { AppError } from '../src/util.js'
import { WaAccount } from '../src/wa/account.js'
import { isMediaUploadFailure, waError, withUploadRetry } from '../src/wa/errors.js'

// the errors exactly as Baileys 7 throws them (Socket/socket.js, WABinary/generic-utils.js, Utils/messages-media.js)
const connectionClosed = () => new Boom('Connection Closed', { statusCode: 428 })
const timedOut = () => new Boom('Timed Out', { statusCode: 408, data: { stack: '' } })
const iqError = (text: string, code: number) => new Boom(text, { data: code })
const uploadFailed = () => new Boom('Media upload failed on all hosts', { statusCode: 500 })

describe('Baileys errors → answers with a code (issues #6 #7 #11 #12 #13)', () => {
  it('connection dropped during a query (#7: /v1/contacts/check) → 503 CONNECTION_LOST, not 500', () => {
    const e = waError(connectionClosed())
    expect(e).toBeInstanceOf(AppError)
    expect(e).toMatchObject({ code: 'CONNECTION_LOST', status: 503 })
  })
  it('no answer in time → 504 WA_TIMEOUT', () => {
    expect(waError(timedOut())).toMatchObject({ code: 'WA_TIMEOUT', status: 504 })
  })
  it('media upload failed on every host (#12 #13: POST /v1/status) → 502 MEDIA_UPLOAD_FAILED', () => {
    expect(isMediaUploadFailure(uploadFailed())).toBe(true)
    expect(waError(uploadFailed())).toMatchObject({ code: 'MEDIA_UPLOAD_FAILED', status: 502 })
  })
  it('a query WhatsApp refused (#6 item-not-found, #11 forbidden) → 404 / 403 with WhatsApp\'s words', () => {
    expect(waError(iqError('item-not-found', 404))).toMatchObject({ code: 'WA_NOT_FOUND', status: 404, params: ['item-not-found'] })
    expect(waError(iqError('forbidden', 403))).toMatchObject({ code: 'WA_FORBIDDEN', status: 403 })
    // 401 from WhatsApp is about the number, never about the caller's key
    expect(waError(iqError('not-authorized', 401))).toMatchObject({ code: 'WA_FORBIDDEN', status: 403 })
    expect(waError(iqError('rate-overlimit', 429))).toMatchObject({ code: 'WA_RATE_LIMITED', status: 429 })
    expect(waError(iqError('bad-request', 400))).toMatchObject({ code: 'WA_REFUSED', status: 400 })
    expect(waError(iqError('internal-server-error', 500))).toMatchObject({ code: 'WA_UNAVAILABLE', status: 503 })
  })
  it('anything else stays a real error (still reported as a malfunction)', () => {
    expect(waError(new TypeError("Cannot read properties of undefined (reading 'x')"))).toBeNull()
    expect(waError(new Boom('something odd'))).toBeNull()
    expect(waError(Object.assign(new Error('x'), { data: 403 }))).toBeNull() // not a Boom
    expect(waError(null)).toBeNull()
    expect(waError(new AppError('X', 'x', 400))).toBeNull()
  })
})

describe('API log level: only unexpected 500s are malfunctions', () => {
  it('500 → error; 502/503/504 (answered on purpose with a code) and 4xx → warn; 2xx → info', () => {
    expect(apiLogLevel(500)).toBe('error')
    expect(apiLogLevel(501)).toBe('error')
    expect(apiLogLevel(502)).toBe('warn')
    expect(apiLogLevel(503)).toBe('warn')
    expect(apiLogLevel(504)).toBe('warn')
    expect(apiLogLevel(404)).toBe('warn')
    expect(apiLogLevel(200)).toBe('info')
  })
})

describe('withUploadRetry', () => {
  it('tries once more only when the upload failed on all hosts (nothing was sent)', async () => {
    let n = 0
    let refreshed = 0
    const r = await withUploadRetry(
      async () => {
        if (n++ === 0) throw uploadFailed()
        return 'ok'
      },
      { delayMs: 1, beforeRetry: async () => refreshed++ },
    )
    expect(r).toBe('ok')
    expect(n).toBe(2)
    expect(refreshed).toBe(1)
  })
  it('gives up after one retry', async () => {
    let n = 0
    await expect(
      withUploadRetry(async () => {
        n++
        throw uploadFailed()
      }, { delayMs: 1 }),
    ).rejects.toThrow('Media upload failed on all hosts')
    expect(n).toBe(2)
  })
  it('never repeats other failures (the message may already be out)', async () => {
    let n = 0
    await expect(
      withUploadRetry(async () => {
        n++
        throw timedOut()
      }, { delayMs: 1 }),
    ).rejects.toThrow('Timed Out')
    expect(n).toBe(1)
  })
})

/** a WaAccount without a real socket: only the fields the tested methods read */
function account(sock: Record<string, unknown>): WaAccount {
  const acc = Object.create(WaAccount.prototype) as WaAccount & Record<string, unknown>
  const upserts: unknown[] = []
  Object.assign(acc, {
    row: { id: '971500000001' },
    state: 'open',
    sock,
    uploadRetryMs: 1,
    groupCache: { set: () => undefined, del: () => undefined },
    limiter: { run: (_jid: string, fn: () => Promise<unknown>) => fn() },
    store: { upsertGroups: async (g: unknown[]) => upserts.push(...g), upsertMessages: async () => undefined, groupMeta: async () => undefined },
    upserts,
  })
  return acc
}

describe('WaAccount', () => {
  it('a member change in a group this number left (#11 forbidden) or that is gone (#6 item-not-found) is not an unhandled rejection', async () => {
    const unhandled: unknown[] = []
    const on = (e: unknown) => unhandled.push(e)
    process.on('unhandledRejection', on)
    try {
      for (const err of [iqError('forbidden', 403), iqError('item-not-found', 404), connectionClosed()]) {
        const acc = account({ groupMetadata: async () => Promise.reject(err) })
        await expect(acc.refreshGroupQuietly('120363000000000001@g.us')).resolves.toBeUndefined()
      }
      await new Promise((r) => setTimeout(r, 20))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', on)
    }
    // and a readable group is still stored
    const acc = account({ groupMetadata: async (jid: string) => ({ id: jid, subject: 'Crew', participants: [] }) })
    await acc.refreshGroupQuietly('120363000000000002@g.us')
    expect((acc as unknown as { upserts: { subject: string }[] }).upserts.map((g) => g.subject)).toEqual(['Crew'])
  })

  it('sendRaw: a status whose media upload failed on all hosts is tried once more with a fresh media connection (#12)', async () => {
    let sends = 0
    const refresh: boolean[] = []
    const acc = account({
      sendMessage: async () => {
        if (sends++ === 0) throw uploadFailed()
        return { key: { id: 'STATUS2' } }
      },
      refreshMediaConn: async (force: boolean) => refresh.push(force),
    })
    const msg = await acc.sendRaw('status@broadcast', { text: 'x' } as never, { broadcast: true } as never)
    expect(msg.key.id).toBe('STATUS2')
    expect(sends).toBe(2)
    expect(refresh).toEqual([true])
  })

  it('sendRaw: a second upload failure ends as 502 MEDIA_UPLOAD_FAILED for the caller', async () => {
    const acc = account({ sendMessage: async () => Promise.reject(uploadFailed()), refreshMediaConn: async () => undefined })
    const e = await acc.sendRaw('status@broadcast', { text: 'x' } as never).catch((x: unknown) => x)
    expect(waError(e)).toMatchObject({ code: 'MEDIA_UPLOAD_FAILED', status: 502 })
  })
})
