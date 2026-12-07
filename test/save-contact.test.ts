import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrate, openDb, type DbHandle } from '../src/db/index.js'
import type { Settings } from '../src/settings.js'
import type { AccountManager } from '../src/wa/manager.js'
import type { WaAccount } from '../src/wa/account.js'
import { WaStore } from '../src/wa/store.js'
import { WaService } from '../src/wa/service.js'

const A = '971500000001'
const MARIO = '393330000001@s.whatsapp.net'
const MARIO_LID = '111111111111111@lid'
const GHOST = '393339999999'
const GROUP = '120363198851684748@g.us'

describe('saveContact', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-contact-'))
  let h: DbHandle
  let svc: WaService
  let store: WaStore
  const saved: { jid: string; contact: Record<string, unknown> }[] = []
  const removed: string[] = []
  const probed: string[] = []
  const sock = {
    fail: null as Error | null,
    onWhatsApp: async (n: string) => {
      probed.push(n)
      if (n === GHOST) return [{ jid: `${n}@s.whatsapp.net`, exists: false }]
      return [{ jid: `${n}@s.whatsapp.net`, exists: true }]
    },
    addOrEditContact: async (jid: string, contact: Record<string, unknown>) => {
      if (sock.fail) throw sock.fail
      saved.push({ jid, contact })
    },
    removeContact: async (jid: string) => {
      if (sock.fail) throw sock.fail
      removed.push(jid)
    },
    signalRepository: {
      lidMapping: {
        getLIDForPN: async (pn: string) => (pn.startsWith('393330000001') ? MARIO_LID : null),
        getPNForLID: async (lid: string) => (lid === MARIO_LID ? MARIO : null),
      },
    },
  }
  const acc = {
    id: A,
    requireOpen: () => sock,
    get store() {
      return store
    },
  }

  beforeAll(async () => {
    h = await openDb(`sqlite://${path.join(tmp, 'wa.db')}`)
    await migrate(h)
    store = new WaStore(h, A)
    svc = new WaService(h, {} as AccountManager, { get: () => ({ sendAllowlist: '*' }) } as unknown as Settings)
    await store.upsertContacts([{ id: MARIO, name: 'Old Name', notify: 'Pushy', phoneNumber: MARIO }])
    await store.upsertChats([{ id: MARIO, name: 'Old Name' }])
    await h.db.updateTable('contacts').set({ data: '{"username":"ada"}' }).where('account_id', '=', A).where('jid', '=', MARIO).execute()
  })
  afterAll(async () => {
    await h.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('saves a contact from a phone number, with or without +, and find_contact shows that name', async () => {
    saved.length = 0
    probed.length = 0
    const r = await svc.saveContact(acc as unknown as WaAccount, { phone: '+39 333 000 0001', name: 'Ada Lovelace' })
    expect(r).toEqual({
      jid: MARIO,
      phone: '+393330000001',
      name: 'Ada Lovelace',
      firstName: 'Ada',
      onWhatsApp: true,
      saved: true,
      removed: false,
      lid: MARIO_LID,
    })
    expect(probed).toEqual(['393330000001'])
    expect(saved).toEqual([
      {
        jid: MARIO,
        contact: { fullName: 'Ada Lovelace', firstName: 'Ada', saveOnPrimaryAddressbook: true, lidJid: MARIO_LID },
      },
    ])
    expect(saved[0].contact).not.toHaveProperty('pnJid')

    const byName = await svc.findContacts(acc as unknown as WaAccount, 'Ada Lovelace')
    expect(byName).toEqual([expect.objectContaining({ jid: MARIO, name: 'Ada Lovelace', savedName: 'Ada Lovelace', pushName: 'Pushy', phone: '+393330000001', lid: MARIO_LID })])
    expect(await svc.findContacts(acc as unknown as WaAccount, 'Old Name')).toEqual([])
    expect(await svc.findContacts(acc as unknown as WaAccount, 'Pushy')).toEqual([
      expect.objectContaining({ jid: MARIO, name: 'Ada Lovelace', savedName: 'Ada Lovelace', pushName: 'Pushy' }),
    ])
    const row = await h.db.selectFrom('contacts').select(['name', 'notify', 'data']).where('account_id', '=', A).where('jid', '=', MARIO).executeTakeFirst()
    expect(row).toMatchObject({ name: 'Ada Lovelace', notify: 'Pushy', data: '{"username":"ada"}' })
  })

  it('accepts a bare number, a phone JID and an explicit first name, and updates the saved name', async () => {
    saved.length = 0
    await svc.saveContact(acc as unknown as WaAccount, { phone: '393330000001', name: 'Ada Lovelace' })
    await svc.saveContact(acc as unknown as WaAccount, { phone: MARIO, name: 'Niels Bohr', firstName: 'Niels' })
    expect(saved.at(-1)?.contact).toMatchObject({ fullName: 'Niels Bohr', firstName: 'Niels', saveOnPrimaryAddressbook: true })
    expect(await svc.findContacts(acc as unknown as WaAccount, 'Niels Bohr')).toEqual([
      expect.objectContaining({ savedName: 'Niels Bohr', name: 'Niels Bohr' }),
    ])
    expect(await svc.findContacts(acc as unknown as WaAccount, 'Ada Lovelace')).toEqual([])
  })

  it('resolves a LID to the phone number before checking WhatsApp', async () => {
    saved.length = 0
    probed.length = 0
    const r = await svc.saveContact(acc as unknown as WaAccount, { phone: MARIO_LID, name: 'Ada Lovelace', firstName: 'Ada' })
    expect(probed).toEqual(['393330000001'])
    expect(r).toMatchObject({ jid: MARIO, onWhatsApp: true, saved: true, lid: MARIO_LID })
    expect(saved[0].jid).toBe(MARIO)
  })

  it('does not write a number that is not on WhatsApp, and omits lidJid when none is known', async () => {
    saved.length = 0
    const missing = await svc.saveContact(acc as unknown as WaAccount, { phone: `+${GHOST}`, name: 'Nobody' })
    expect(missing).toMatchObject({ jid: null, phone: `+${GHOST}`, onWhatsApp: false, saved: false, removed: false, name: null })
    expect(saved).toEqual([])
    expect(await svc.findContacts(acc as unknown as WaAccount, 'Nobody')).toEqual([])

    const other = '393330000088'
    const r = await svc.saveContact(acc as unknown as WaAccount, { phone: other, name: 'Grace Hopper' })
    expect(r).toMatchObject({ jid: `${other}@s.whatsapp.net`, onWhatsApp: true, saved: true, lid: null, firstName: 'Grace' })
    expect(saved.at(-1)?.contact).toEqual({ fullName: 'Grace Hopper', firstName: 'Grace', saveOnPrimaryAddressbook: true })
    expect(await svc.findContacts(acc as unknown as WaAccount, 'Grace Hopper')).toEqual([
      expect.objectContaining({ jid: `${other}@s.whatsapp.net`, savedName: 'Grace Hopper' }),
    ])
  })

  it('removes the contact from WhatsApp and from find_contact, and remove wins over a name', async () => {
    removed.length = 0
    const r = await svc.saveContact(acc as unknown as WaAccount, { phone: '+393330000001', name: 'Ignored', remove: true })
    expect(r).toMatchObject({ jid: MARIO, name: null, firstName: null, onWhatsApp: true, saved: false, removed: true, lid: MARIO_LID })
    expect(removed).toEqual([MARIO])
    expect(await svc.findContacts(acc as unknown as WaAccount, 'Ada Lovelace')).toEqual([])
    expect(await svc.findContacts(acc as unknown as WaAccount, 'Ignored')).toEqual([])
    const still = await svc.findContacts(acc as unknown as WaAccount, 'Pushy')
    expect(still).toEqual([expect.objectContaining({ jid: MARIO, name: 'Pushy', savedName: null, pushName: 'Pushy' })])
  })

  it('rejects a group, a name, a missing name, a too-long name, an unknown LID and a WhatsApp failure', async () => {
    await expect(svc.saveContact(acc as unknown as WaAccount, { phone: GROUP, name: 'Crew' })).rejects.toMatchObject({ code: 'NOT_A_USER' })
    await expect(svc.saveContact(acc as unknown as WaAccount, { phone: 'Ada', name: 'Ada' })).rejects.toMatchObject({ code: 'INVALID_RECIPIENT' })
    await expect(svc.saveContact(acc as unknown as WaAccount, { phone: '+393330000001' })).rejects.toMatchObject({ code: 'CONTACT_NAME' })
    await expect(svc.saveContact(acc as unknown as WaAccount, { phone: '+393330000001', name: '  ' })).rejects.toMatchObject({ code: 'CONTACT_NAME' })
    await expect(svc.saveContact(acc as unknown as WaAccount, { phone: '+393330000001', name: 'A'.repeat(257) })).rejects.toMatchObject({ code: 'CONTACT_NAME' })
    await expect(svc.saveContact(acc as unknown as WaAccount, { phone: '+393330000001', name: 'Ada', firstName: 'B'.repeat(257) })).rejects.toMatchObject({ code: 'CONTACT_NAME' })
    await expect(svc.saveContact(acc as unknown as WaAccount, { phone: '999999999999999@lid', name: 'X' })).rejects.toMatchObject({ code: 'INVALID_RECIPIENT' })

    const before = saved.length
    sock.fail = new Error('App state key not present!')
    await expect(svc.saveContact(acc as unknown as WaAccount, { phone: '+393330000088', name: 'Should Not Stick' })).rejects.toMatchObject({ code: 'CONTACT_SAVE_FAILED' })
    expect(saved).toHaveLength(before)
    expect(await svc.findContacts(acc as unknown as WaAccount, 'Should Not Stick')).toEqual([])
    sock.fail = null

    const gone = sock.addOrEditContact
    ;(sock as { addOrEditContact?: typeof gone }).addOrEditContact = undefined
    await expect(svc.saveContact(acc as unknown as WaAccount, { phone: '+393330000088', name: 'Nope' })).rejects.toMatchObject({ code: 'CONTACT_SAVE_FAILED' })
    sock.addOrEditContact = gone
  })
})
