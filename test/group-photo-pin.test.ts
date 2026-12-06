import { proto } from '@whiskeysockets/baileys'
import { describe, expect, it } from 'vitest'
import type { Settings } from '../src/settings.js'
import type { AccountManager } from '../src/wa/manager.js'
import type { WaAccount } from '../src/wa/account.js'
import type { DbHandle } from '../src/db/index.js'
import { AppError } from '../src/util.js'
import { PIN_SECONDS, WaService, accountIsGroupAdmin, type PinDuration } from '../src/wa/service.js'

const GROUP = '120363198851684748@g.us'
const ME = '393330000001'
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

const me = { me_jid: `${ME}:0@s.whatsapp.net`, me_lid: '999000@lid', phone: ME }

describe('accountIsGroupAdmin', () => {
  it('matches the linked number by LID, phone JID or phone number, and only when they are an admin', () => {
    expect(accountIsGroupAdmin(me, [{ id: '999000@lid', admin: 'admin' }])).toBe(true)
    expect(accountIsGroupAdmin(me, [{ id: '111@lid', phoneNumber: `${ME}@s.whatsapp.net`, admin: 'superadmin' }])).toBe(true)
    expect(accountIsGroupAdmin(me, [{ id: `${ME}@s.whatsapp.net`, admin: null, isAdmin: true }])).toBe(true)
    expect(accountIsGroupAdmin(me, [{ id: `${ME}@s.whatsapp.net`, admin: null }])).toBe(false)
    expect(accountIsGroupAdmin(me, [{ id: '111@lid', phoneNumber: '393330000099@s.whatsapp.net', admin: 'admin' }])).toBe(false)
    expect(accountIsGroupAdmin(me, [])).toBe(false)
  })
})

type Sent = { jid: string; content: Record<string, unknown> }

function harness(o: { maxMb?: number; participants?: { id: string; phoneNumber?: string; admin?: string | null; isAdmin?: boolean }[]; group?: boolean } = {}) {
  const sent: Sent[] = []
  const pictures: { op: string; jid: string }[] = []
  const rows = new Map<string, { raw: string }>()
  const participants = o.participants ?? [{ id: '999000@lid', phoneNumber: `${ME}@s.whatsapp.net`, admin: 'admin' }]
  const boom = (status: number, message: string) => Object.assign(new Error(message), { output: { statusCode: status } })
  const sock = {
    updateProfilePicture: async (jid: string) => {
      pictures.push({ op: 'set', jid })
    },
    removeProfilePicture: async (jid: string) => {
      pictures.push({ op: 'remove', jid })
    },
    failPhoto: null as Error | null,
    failPin: null as Error | null,
  }
  sock.updateProfilePicture = async (jid: string) => {
    if (sock.failPhoto) throw sock.failPhoto
    pictures.push({ op: 'set', jid })
  }
  sock.removeProfilePicture = async (jid: string) => {
    if (sock.failPhoto) throw sock.failPhoto
    pictures.push({ op: 'remove', jid })
  }
  const acc = {
    id: ME,
    row: me,
    store: {
      canonical: (j: string) => j,
      aliases: (j: string) => [j],
      loadRow: async (_chat: string, id: string) => rows.get(id),
    },
    requireOpen: () => sock,
    refreshGroup: async (jid: string) => (jid === GROUP ? { id: jid, participants } : undefined),
    sendRaw: async (jid: string, content: Record<string, unknown>) => {
      if (sock.failPin && 'pin' in content) throw sock.failPin
      sent.push({ jid, content })
      if (typeof content.text === 'string') {
        const id = 'SENT1'
        const key = { remoteJid: jid, fromMe: true, id }
        rows.set(id, { raw: JSON.stringify({ key, message: { conversation: content.text } }) })
        return { key }
      }
      return { key: { remoteJid: jid, fromMe: true, id: 'PINMSG' } }
    },
  }
  const settings = { get: () => ({ sendAllowlist: '*', allowColdContacts: true, maxMediaMb: o.maxMb ?? 1 }) } as unknown as Settings
  const svc = new WaService({} as DbHandle, {} as AccountManager, settings)
  return { svc, acc: acc as unknown as WaAccount, sent, pictures, rows, sock, boom }
}

function remember(rows: Map<string, { raw: string }>, id: string, chat: string) {
  const key = { remoteJid: chat, fromMe: false, id, participant: '111@lid' }
  rows.set(id, { raw: JSON.stringify({ key, message: { conversation: 'STATUS PRELIMINARY' } }) })
}

describe('updateGroupPhoto', () => {
  it('sets and removes the group photo when the number is an admin', async () => {
    const h = harness()
    await expect(h.svc.updateGroupPhoto(h.acc, { group: GROUP, photo: PNG })).resolves.toEqual({ group: GROUP, photo: 'set' })
    await expect(h.svc.updateGroupPhoto(h.acc, { group: GROUP, photo: null })).resolves.toEqual({ group: GROUP, photo: 'removed' })
    expect(h.pictures).toEqual([{ op: 'set', jid: GROUP }, { op: 'remove', jid: GROUP }])
  })

  it('resolves an exact group name the same way as the other group tools', async () => {
    const h = harness()
    h.svc.findContacts = async () => [{ jid: GROUP, name: 'Crew', phone: null, isGroup: true, savedName: null, pushName: null, lid: null }]
    await h.svc.updateGroupPhoto(h.acc, { group: 'Crew', photo: null })
    expect(h.pictures).toEqual([{ op: 'remove', jid: GROUP }])
  })

  it('refuses a number that is not an admin, a missing group, a non-group and a bad image', async () => {
    const stranger = harness({ participants: [{ id: '111@lid', phoneNumber: '393330000099@s.whatsapp.net', admin: 'admin' }] })
    await expect(stranger.svc.updateGroupPhoto(stranger.acc, { group: GROUP, photo: PNG })).rejects.toMatchObject({ code: 'NOT_GROUP_ADMIN' })
    expect(stranger.pictures).toEqual([])

    const missing = harness()
    await expect(missing.svc.updateGroupPhoto(missing.acc, { group: '120363000000000099@g.us', photo: null })).rejects.toMatchObject({ code: 'GROUP_NOT_FOUND' })
    await expect(missing.svc.updateGroupPhoto(missing.acc, { group: '+393339999999', photo: PNG })).rejects.toMatchObject({ code: 'NOT_A_GROUP' })
    await expect(missing.svc.updateGroupPhoto(missing.acc, { group: GROUP, photo: Buffer.alloc(0) })).rejects.toMatchObject({ code: 'GROUP_PHOTO_EMPTY' })
    await expect(missing.svc.updateGroupPhoto(missing.acc, { group: GROUP, photo: Buffer.from('not-an-image') })).rejects.toMatchObject({ code: 'GROUP_PHOTO_INVALID' })
    const huge = harness({ maxMb: 0 })
    await expect(huge.svc.updateGroupPhoto(huge.acc, { group: GROUP, photo: PNG })).rejects.toMatchObject({ code: 'MEDIA_TOO_LARGE' })

    const denied = harness()
    denied.sock.failPhoto = denied.boom(403, 'forbidden')
    await expect(denied.svc.updateGroupPhoto(denied.acc, { group: GROUP, photo: PNG })).rejects.toMatchObject({ code: 'NOT_GROUP_ADMIN' })
    denied.sock.failPhoto = new Error('bad image')
    await expect(denied.svc.updateGroupPhoto(denied.acc, { group: GROUP, photo: PNG })).rejects.toMatchObject({ code: 'GROUP_PHOTO_FAILED' })
  })
})

describe('pinMessage', () => {
  it('pins and unpins a stored message, and only an admin can do it in a group', async () => {
    const h = harness()
    remember(h.rows, 'M1', GROUP)
    const pinned = await h.svc.pinMessage(h.acc, { chat: GROUP, messageId: 'M1', pin: true, duration: '7d' })
    expect(pinned).toMatchObject({ ok: true, chat: GROUP, messageId: 'M1', action: 'pin', duration: '7d', sent: false })
    expect(h.sent[0].content).toMatchObject({ type: proto.PinInChat.Type.PIN_FOR_ALL, time: PIN_SECONDS['7d'] })
    expect((h.sent[0].content.pin as { id: string }).id).toBe('M1')

    await h.svc.pinMessage(h.acc, { chat: GROUP, messageId: 'M1', pin: false })
    expect(h.sent[1].content.type).toBe(proto.PinInChat.Type.UNPIN_FOR_ALL)
    expect(h.sent[1].content.time).toBeUndefined()

    const member = harness({ participants: [{ id: `${ME}@s.whatsapp.net`, admin: null }] })
    remember(member.rows, 'M1', GROUP)
    await expect(member.svc.pinMessage(member.acc, { chat: GROUP, messageId: 'M1', pin: true, duration: '24h' })).rejects.toMatchObject({ code: 'NOT_GROUP_ADMIN' })
    expect(member.sent).toEqual([])
  })

  it('sends a text and pins that new message', async () => {
    const h = harness()
    const r = await h.svc.pinMessage(h.acc, { chat: GROUP, text: 'STATUS PRELIMINARY', pin: true, duration: '30d' })
    expect(r).toMatchObject({ messageId: 'SENT1', action: 'pin', duration: '30d', sent: true, chat: GROUP })
    expect(h.sent.map((s) => ('text' in s.content ? 'text' : 'pin'))).toEqual(['text', 'pin'])
    expect(h.sent[0].content.text).toBe('STATUS PRELIMINARY')
    expect(h.sent[1].content.time).toBe(PIN_SECONDS['30d'])
    expect((h.sent[1].content.pin as { id: string }).id).toBe('SENT1')
  })

  it('does not require admin in a direct chat, and rejects a bad target or a WhatsApp refusal', async () => {
    const h = harness()
    const direct = '393330000099@s.whatsapp.net'
    remember(h.rows, 'D1', direct)
    await expect(h.svc.pinMessage(h.acc, { chat: direct, messageId: 'D1', pin: true, duration: '24h' })).resolves.toMatchObject({ action: 'pin', duration: '24h' })

    await expect(h.svc.pinMessage(h.acc, { chat: GROUP, pin: true, duration: '24h' })).rejects.toMatchObject({ code: 'PIN_TARGET' })
    await expect(h.svc.pinMessage(h.acc, { chat: GROUP, messageId: 'M1', text: 'x', pin: true, duration: '24h' })).rejects.toMatchObject({ code: 'PIN_TARGET' })
    await expect(h.svc.pinMessage(h.acc, { chat: GROUP, text: 'x', pin: false })).rejects.toMatchObject({ code: 'PIN_TARGET' })
    await expect(h.svc.pinMessage(h.acc, { chat: GROUP, messageId: 'M1', pin: true })).rejects.toMatchObject({ code: 'PIN_DURATION' })
    await expect(h.svc.pinMessage(h.acc, { chat: GROUP, messageId: 'missing', pin: false })).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' })

    remember(h.rows, 'M1', GROUP)
    h.sock.failPin = h.boom(403, 'not-authorized')
    await expect(h.svc.pinMessage(h.acc, { chat: GROUP, messageId: 'M1', pin: true, duration: '24h' })).rejects.toMatchObject({ code: 'NOT_GROUP_ADMIN' })
    h.sock.failPin = h.boom(500, 'nope')
    await expect(h.svc.pinMessage(h.acc, { chat: GROUP, messageId: 'M1', pin: true, duration: '24h' })).rejects.toBeInstanceOf(AppError)
    await expect(h.svc.pinMessage(h.acc, { chat: GROUP, messageId: 'M1', pin: true, duration: '24h' })).rejects.toMatchObject({ code: 'PIN_FAILED' })

    h.sock.failPin = h.boom(403, 'forbidden')
    await expect(h.svc.pinMessage(h.acc, { chat: direct, messageId: 'D1', pin: true, duration: '7d' })).rejects.toMatchObject({ code: 'PIN_FAILED' })
  })

  it('accepts only the durations WhatsApp supports', () => {
    expect(Object.values(PIN_SECONDS)).toEqual([86400, 604800, 2592000])
    const durations: PinDuration[] = ['24h', '7d', '30d']
    expect(durations).toHaveLength(3)
  })
})
