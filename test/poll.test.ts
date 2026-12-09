import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { aesEncryptGCM, generateWAMessage, hmacSign, proto, sha256, type WAMessage } from '@whiskeysockets/baileys'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { migrate, openDb, type DbHandle } from '../src/db/index.js'
import type { Settings } from '../src/settings.js'
import type { AccountManager } from '../src/wa/manager.js'
import { WaAccount } from '../src/wa/account.js'
import type { WaAccount as WaAccountType } from '../src/wa/account.js'
import { parseMessage, WaStore } from '../src/wa/store.js'
import { WaService } from '../src/wa/service.js'
import { AppError } from '../src/util.js'

const ME = '393330000001'
const ME_JID = `${ME}@s.whatsapp.net`
const MARIO = '393330000088@s.whatsapp.net'
const GROUP = '120363198851684748@g.us'
const VOTER = '393330000099@s.whatsapp.net'
const VOTER_2 = '393330000077@s.whatsapp.net'

/** The same key Baileys uses in decryptPollVote, so a test can build a vote WhatsApp would send. */
function encryptVote(selected: string[], ctx: { pollEncKey: Uint8Array; pollCreatorJid: string; pollMsgId: string; voterJid: string }) {
  const vote = proto.Message.PollVoteMessage.encode({ selectedOptions: selected.map((name) => sha256(Buffer.from(name))) }).finish()
  const sign = Buffer.concat([Buffer.from(ctx.pollMsgId), Buffer.from(ctx.pollCreatorJid), Buffer.from(ctx.voterJid), Buffer.from('Poll Vote'), new Uint8Array([1])])
  const key0 = hmacSign(ctx.pollEncKey, new Uint8Array(32), 'sha256')
  const decKey = hmacSign(sign, key0, 'sha256')
  const iv = randomBytes(12)
  const encPayload = aesEncryptGCM(Buffer.from(vote), decKey, iv, Buffer.from(`${ctx.pollMsgId}\u0000${ctx.voterJid}`))
  return { encPayload, encIv: iv }
}

function voteMessage(chat: string, pollId: string, voterJid: string, vote: { encPayload: Uint8Array; encIv: Uint8Array }, id: string, direct = false): WAMessage {
  return {
    key: { remoteJid: direct ? voterJid : chat, fromMe: false, id, ...(direct ? {} : { participant: voterJid }) },
    messageTimestamp: 1_700_000_100,
    message: {
      pollUpdateMessage: {
        pollCreationMessageKey: { remoteJid: chat, fromMe: true, id: pollId },
        vote,
        senderTimestampMs: 1_700_000_100_000,
      },
    },
  } as WAMessage
}

describe('sendPoll', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-poll-'))
  let h: DbHandle
  let store: WaStore
  let svc: WaService
  const sent: { jid: string; poll: { name: string; values: string[]; selectableCount: number } }[] = []
  let seq = 0
  const settings = { sendAllowlist: '*', allowColdContacts: true, maxMediaMb: 16 }
  const acc = {
    id: ME,
    row: { me_jid: ME_JID, me_name: 'Me', me_lid: null, phone: ME },
    get store() {
      return store
    },
    summarize: WaAccount.prototype.summarize,
    resolveRecipient: async (jid: string) => {
      if (jid.startsWith('393339999999')) throw new AppError('NOT_ON_WHATSAPP', '+{0} is not on WhatsApp', 404, ['393339999999'])
      return jid
    },
    sendRaw: async (jid: string, content: { poll: { name: string; values: string[]; selectableCount: number } }) => {
      // copy before Baileys adds its own fields onto the same object
      sent.push({ jid, poll: { name: content.poll.name, values: [...content.poll.values], selectableCount: content.poll.selectableCount } })
      const msg = await generateWAMessage(jid, content, { userJid: ME_JID })
      msg.key = { ...msg.key, remoteJid: jid, fromMe: true, id: `POLL${++seq}` }
      await store.upsertMessages([msg])
      return msg
    },
  }

  beforeAll(async () => {
    h = await openDb(`sqlite://${path.join(tmp, 'wa.db')}`)
    await migrate(h)
    store = new WaStore(h, ME)
    svc = new WaService(h, {} as AccountManager, { get: () => settings } as unknown as Settings)
    await store.upsertChats([{ id: GROUP, name: 'Crew' }])
  })
  afterAll(async () => {
    await h.close()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('sends a single-choice poll to a number or a group, and stores it like a text', async () => {
    sent.length = 0
    const r = await svc.sendPoll(acc as unknown as WaAccountType, { chat: '+39 333 000 0088', question: 'Lunch?', options: ['Pizza', 'Sushi'] })
    expect(r.id).toBe('POLL1')
    expect(r.chat).toBe(MARIO)
    expect(r.status).toBe('sent')
    expect(r.timestamp).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(sent[0]).toEqual({ jid: MARIO, poll: { name: 'Lunch?', values: ['Pizza', 'Sushi'], selectableCount: 1 } })

    await svc.sendPoll(acc as unknown as WaAccountType, { chat: 'Crew', question: 'Where?', options: ['Here', 'There', 'Away'], selectableCount: 0 })
    expect(sent[1].poll).toEqual({ name: 'Where?', values: ['Here', 'There', 'Away'], selectableCount: 0 })
    expect(sent[1].jid).toBe(GROUP)

    const direct = await svc.getMessages(acc as unknown as WaAccountType, MARIO, {})
    expect(direct.messages.map((m) => ({ id: m.id, type: m.type, text: m.text, poll: m.poll }))).toEqual([
      {
        id: 'POLL1',
        type: 'pollCreationMessageV3',
        text: '[poll] Lunch?: Pizza / Sushi',
        poll: {
          question: 'Lunch?',
          selectableCount: 1,
          options: [
            { name: 'Pizza', voters: [] },
            { name: 'Sushi', voters: [] },
          ],
        },
      },
    ])
    const group = await svc.getMessages(acc as unknown as WaAccountType, GROUP, {})
    expect(group.messages[0]).toMatchObject({ id: 'POLL2', type: 'pollCreationMessage', text: '[poll] Where?: Here / There / Away', poll: { selectableCount: 0 } })

    const found = await svc.searchMessages(acc as unknown as WaAccountType, 'Lunch', {})
    expect(found).toEqual([expect.objectContaining({ id: 'POLL1', type: 'pollCreationMessageV3' })])
  })

  it('trims the question and the options, and accepts the ends of each limit', async () => {
    sent.length = 0
    const question = 'Q'.repeat(255)
    const option = 'O'.repeat(100)
    await svc.sendPoll(acc as unknown as WaAccountType, { chat: GROUP, question: `  ${question}  `, options: [` ${option} `, 'No'], selectableCount: 2 })
    expect(sent[0].poll).toEqual({ name: question, values: [option, 'No'], selectableCount: 2 })
    const twelve = Array.from({ length: 12 }, (_, i) => `o${i}`)
    await svc.sendPoll(acc as unknown as WaAccountType, { chat: GROUP, question: 'All', options: twelve, selectableCount: 12 })
    expect(sent[1].poll.values).toHaveLength(12)
    expect(sent[1].poll.selectableCount).toBe(12)
  })

  it('rejects a bad question, options or selectableCount, and a recipient send_text would reject', async () => {
    sent.length = 0
    const ok = { chat: GROUP, question: 'Lunch?', options: ['Pizza', 'Sushi'] }
    await expect(svc.sendPoll(acc as unknown as WaAccountType, { ...ok, question: '   ' })).rejects.toMatchObject({ code: 'POLL_QUESTION' })
    await expect(svc.sendPoll(acc as unknown as WaAccountType, { ...ok, question: 'Q'.repeat(256) })).rejects.toMatchObject({ code: 'POLL_QUESTION' })
    await expect(svc.sendPoll(acc as unknown as WaAccountType, { ...ok, options: ['Only'] })).rejects.toMatchObject({ code: 'POLL_OPTIONS' })
    await expect(svc.sendPoll(acc as unknown as WaAccountType, { ...ok, options: Array.from({ length: 13 }, (_, i) => `o${i}`) })).rejects.toMatchObject({ code: 'POLL_OPTIONS' })
    await expect(svc.sendPoll(acc as unknown as WaAccountType, { ...ok, options: ['Pizza', ' '] })).rejects.toMatchObject({ code: 'POLL_OPTIONS' })
    await expect(svc.sendPoll(acc as unknown as WaAccountType, { ...ok, options: ['Pizza', 'P'.repeat(101)] })).rejects.toMatchObject({ code: 'POLL_OPTIONS' })
    await expect(svc.sendPoll(acc as unknown as WaAccountType, { ...ok, options: [' Pizza ', 'Pizza'] })).rejects.toMatchObject({ code: 'POLL_OPTIONS_DUPLICATE' })
    await expect(svc.sendPoll(acc as unknown as WaAccountType, { ...ok, selectableCount: -1 })).rejects.toMatchObject({ code: 'POLL_SELECTABLE' })
    await expect(svc.sendPoll(acc as unknown as WaAccountType, { ...ok, selectableCount: 1.5 })).rejects.toMatchObject({ code: 'POLL_SELECTABLE' })
    await expect(svc.sendPoll(acc as unknown as WaAccountType, { ...ok, selectableCount: 3 })).rejects.toMatchObject({ code: 'POLL_SELECTABLE' })
    await expect(svc.sendPoll(acc as unknown as WaAccountType, { ...ok, chat: '+393339999999' })).rejects.toMatchObject({ code: 'NOT_ON_WHATSAPP' })

    settings.sendAllowlist = '+971500000099'
    await expect(svc.sendPoll(acc as unknown as WaAccountType, ok)).rejects.toMatchObject({ code: 'NOT_ALLOWED' })
    settings.sendAllowlist = '*'
    settings.allowColdContacts = false
    await expect(svc.sendPoll(acc as unknown as WaAccountType, { ...ok, chat: '+393330000066' })).rejects.toMatchObject({ code: 'COLD_CONTACT' })
    settings.allowColdContacts = true
    expect(sent).toEqual([])
  })

  it('stores an incoming vote on the poll, replaces that person\'s previous vote, and does not keep the vote as its own message', async () => {
    const row = await store.loadRow(GROUP, 'POLL2')
    expect(row?.type).toBe('pollCreationMessage')
    const secret = parseMessage(row!.raw).message?.messageContextInfo?.messageSecret
    expect(secret).toBeTruthy()
    const ctx = { pollEncKey: secret as Uint8Array, pollCreatorJid: ME_JID, pollMsgId: 'POLL2' }
    const first = voteMessage(GROUP, 'POLL2', VOTER, encryptVote(['Here'], { ...ctx, voterJid: VOTER }), 'V1')
    expect(await store.upsertMessages([first])).toEqual([])
    expect(await store.loadById('V1')).toBeUndefined()
    expect(await store.recordPollVote(first, ME_JID)).toBe(true)

    const second = voteMessage(GROUP, 'POLL2', VOTER, encryptVote(['Away'], { ...ctx, voterJid: VOTER }), 'V2')
    expect(await store.recordPollVote(second, ME_JID)).toBe(true)
    const other = voteMessage(GROUP, 'POLL2', VOTER_2, encryptVote(['Here', 'There'], { ...ctx, voterJid: VOTER_2 }), 'V3')
    expect(await store.recordPollVotes([other], ME_JID)).toBe(1)

    const view = await svc.getMessages(acc as unknown as WaAccountType, 'Crew', {})
    const poll = view.messages.find((m) => m.id === 'POLL2')
    expect(poll?.text).toBe('[poll] Where?: Here (1) / There (1) / Away (1)')
    expect(poll?.poll).toEqual({
      question: 'Where?',
      selectableCount: 0,
      options: [
        { name: 'Here', voters: [VOTER_2] },
        { name: 'There', voters: [VOTER_2] },
        { name: 'Away', voters: [VOTER] },
      ],
    })

    const cleared = voteMessage(GROUP, 'POLL2', VOTER, encryptVote([], { ...ctx, voterJid: VOTER }), 'V4')
    expect(await store.recordPollVote(cleared, ME_JID)).toBe(true)
    const after = (await svc.getMessages(acc as unknown as WaAccountType, GROUP, {})).messages.find((m) => m.id === 'POLL2')
    expect(after?.poll?.options).toEqual([
      { name: 'Here', voters: [VOTER_2] },
      { name: 'There', voters: [VOTER_2] },
      { name: 'Away', voters: [] },
    ])
  })

  it('ignores a vote that arrives before the poll, or that cannot be decrypted', async () => {
    const early = voteMessage(GROUP, 'MISSING', VOTER, { encPayload: randomBytes(32), encIv: randomBytes(12) }, 'EARLY')
    expect(await store.recordPollVote(early, ME_JID)).toBe(false)
    const row = await store.loadRow(MARIO, 'POLL1')
    const secret = parseMessage(row!.raw).message?.messageContextInfo?.messageSecret as Uint8Array
    const bad = voteMessage(MARIO, 'POLL1', MARIO, { encPayload: randomBytes(48), encIv: randomBytes(12) }, 'BAD', true)
    expect(await store.recordPollVote(bad, ME_JID)).toBe(false)
    const direct = voteMessage(MARIO, 'POLL1', MARIO, encryptVote(['Sushi'], { pollEncKey: secret, pollCreatorJid: ME_JID, pollMsgId: 'POLL1', voterJid: MARIO }), 'VD', true)
    expect(await store.recordPollVote(direct, ME_JID)).toBe(true)
    const one = (await svc.getMessages(acc as unknown as WaAccountType, MARIO, {})).messages.find((m) => m.id === 'POLL1')
    expect(one?.text).toBe('[poll] Lunch?: Pizza (0) / Sushi (1)')
    expect(one?.poll?.options).toEqual([
      { name: 'Pizza', voters: [] },
      { name: 'Sushi', voters: [MARIO] },
    ])
  })
})
