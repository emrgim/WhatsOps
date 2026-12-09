import crypto from 'node:crypto'
import { downloadMediaMessage, getContentType, isWABusinessPlatform, jidNormalizedUser, normalizeMessageContent, proto, type AnyMessageContent, type WAMessageKey } from '@whiskeysockets/baileys'
import sharp from 'sharp'
import { sql } from 'kysely'
import { now, upsert, type DbHandle } from '../db/index.js'
import { logger } from '../log.js'
import type { Settings } from '../settings.js'
import { AppError, bareJid, digits, isGroupJid, isLidJid, isPnJid, toJid, userOf } from '../util.js'
import type { WaAccount } from './account.js'
import type { AccountManager } from './manager.js'
import { labelLinks, listLabels, pickLabel, type Label } from './labels.js'
import { cardProgress, loadCards, vcardFile } from './contact-cards.js'
import { loadStatuses, saveStatus, STATUS_LIFE_MS, statusReplyOf } from './statuses.js'
import { parseMessage, type MessageRow } from './store.js'
import { paceGroups, clip } from '../plugins/wagroups.js'

export type MediaType = 'image' | 'video' | 'audio' | 'document' | 'sticker'

/** How long WhatsApp keeps a pinned message. */
export const PIN_SECONDS = { '24h': 86400, '7d': 604800, '30d': 2592000 } as const
export type PinDuration = keyof typeof PIN_SECONDS

type GroupPart = { id: string; phoneNumber?: string | null; lid?: string | null; admin?: string | null; isAdmin?: boolean; isSuperAdmin?: boolean }

/** True when this linked number is an admin of the group (matched by phone JID, LID or phone number). */
export function accountIsGroupAdmin(me: { me_jid: string | null; me_lid: string | null; phone: string | null }, participants: GroupPart[]): boolean {
  const ids = new Set([bareJid(me.me_jid), bareJid(me.me_lid)].filter(Boolean))
  const phone = userOf(me.me_jid) || digits(me.phone ?? '')
  return participants.some((p) => {
    const jids = [p.id, p.phoneNumber, p.lid].filter((x): x is string => !!x)
    const same = jids.some((j) => ids.has(bareJid(j)) || (!!phone && (userOf(j) === phone || digits(j) === phone)))
    if (!same) return false
    return p.admin === 'admin' || p.admin === 'superadmin' || !!p.isAdmin || !!p.isSuperAdmin
  })
}

function whatsAppDenied(e: unknown): boolean {
  const err = e as { output?: { statusCode?: number }; message?: string }
  const code = err?.output?.statusCode
  return code === 401 || code === 403 || /not-authorized|forbidden/i.test(String(err?.message ?? ''))
}

async function assertImage(buf: Buffer, maxBytes: number, maxMb: number): Promise<void> {
  if (!buf.length) throw new AppError('GROUP_PHOTO_EMPTY', 'The photo is empty', 400)
  if (buf.length > maxBytes) throw new AppError('MEDIA_TOO_LARGE', 'Media larger than {0} MB', 413, [maxMb])
  try {
    const meta = await sharp(buf, { failOn: 'none' }).metadata()
    if (!meta.format) throw new Error('not an image')
  } catch (e) {
    if (e instanceof AppError) throw e
    throw new AppError('GROUP_PHOTO_INVALID', 'The photo is not a valid image', 400)
  }
}

function likeOp(h: DbHandle): 'ilike' | 'like' {
  return h.dialect === 'postgres' ? 'ilike' : 'like'
}

function escLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => '\\' + m)
}

/** WhatsApp contact names are short; the first name defaults to the first word of the full name. */
const CONTACT_NAME_MAX = 256

const POLL_QUESTION_MAX = 255
const POLL_OPTION_MAX = 100

/** Question 1–255, 2–12 unique options of 1–100, selectableCount 0..options.length (0 = any number). */
function pollContent(i: { question: string; options: string[]; selectableCount?: number }): { name: string; values: string[]; selectableCount: number } {
  const name = i.question?.trim() ?? ''
  if (!name || name.length > POLL_QUESTION_MAX) throw new AppError('POLL_QUESTION', 'The poll question must be 1–255 characters', 400)
  const values = (i.options ?? []).map((o) => String(o).trim())
  if (values.length < 2 || values.length > 12 || values.some((v) => !v || v.length > POLL_OPTION_MAX)) {
    throw new AppError('POLL_OPTIONS', 'A poll needs 2 to 12 options, each 1–100 characters', 400)
  }
  if (new Set(values).size !== values.length) throw new AppError('POLL_OPTIONS_DUPLICATE', 'Poll options must all be different', 400)
  const selectableCount = i.selectableCount ?? 1
  if (!Number.isInteger(selectableCount) || selectableCount < 0 || selectableCount > values.length) {
    throw new AppError('POLL_SELECTABLE', 'selectableCount must be a whole number from 0 to the number of options (0 means any number)', 400)
  }
  return { name, values, selectableCount }
}

function contactNames(full?: string, first?: string): { fullName: string; firstName: string } {
  const fullName = full?.trim() ?? ''
  if (!fullName) throw new AppError('CONTACT_NAME', 'A name is required to save a contact', 400)
  if (fullName.length > CONTACT_NAME_MAX) throw new AppError('CONTACT_NAME', 'The name is too long (max {0} characters)', 400, [CONTACT_NAME_MAX])
  const given = first?.trim() ?? ''
  if (given.length > CONTACT_NAME_MAX) throw new AppError('CONTACT_NAME', 'The first name is too long (max {0} characters)', 400, [CONTACT_NAME_MAX])
  return { fullName, firstName: given || fullName.split(/\s+/)[0] }
}

export class WaService {
  /** voice transcripts (set at start): attached to audio messages, searched with the text */
  voice?: { attach(accountId: string, msgs: { id: string; chat: string; type: string; transcript?: string | null }[]): Promise<void>; search(accountId: string, op: 'like' | 'ilike', pattern: string, limit: number): Promise<{ chat_jid: string; msg_id: string }[]> }

  constructor(
    public h: DbHandle,
    public accounts: AccountManager,
    public settings: Settings,
  ) {}

  // ------------------------------------------------------------ recipients
  /** Accepts phone / JID / LID / group id / exact chat or contact name. */
  async resolveChat(acc: WaAccount, input: string): Promise<string> {
    const s = String(input ?? '').trim()
    if (!s) throw new AppError('INVALID_CHAT', 'chat/recipient is required', 400)
    if (s.includes('@') || /^[+\d][\d\s().-]{5,}$/.test(s) || /^\d{6,}-\d{6,}$/.test(s)) {
      const jid = toJid(s)
      return acc.store.canonical(jid)
    }
    // name lookup
    const matches = await this.findContacts(acc, s, 6)
    const exact = matches.filter((m) => (m.name ?? '').toLowerCase() === s.toLowerCase())
    const pick = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : null
    if (pick) return pick.jid
    if (!matches.length) throw new AppError('CHAT_NOT_FOUND', 'No chat or contact named "{0}". Use a phone number in international format.', 404, [s])
    throw new AppError('AMBIGUOUS_CHAT', '"{0}" matches several chats: {1}. Use the phone number or JID.', 409, [s, matches.map((m) => `${m.name ?? '?'} (${m.phone ?? m.jid})`).join('; ')])
  }

  private checkAllowlist(jid: string): void {
    const al = this.settings.get().sendAllowlist.trim()
    if (!al || al === '*') return
    const entries = al.split(/[,\s]+/).filter(Boolean)
    const d = userOf(jid)
    const ok = entries.some((e) => (e.includes('@') ? bareJid(e) === bareJid(jid) : digits(e) === d))
    if (!ok) throw new AppError('NOT_ALLOWED', 'Sending to {0} is blocked by the send allowlist (config page → Settings).', 403, [jid])
  }

  private async checkCold(acc: WaAccount, jid: string): Promise<void> {
    if (this.settings.get().allowColdContacts || isGroupJid(jid)) return
    const aliases = acc.store.aliases(jid)
    const r = await this.h.db.selectFrom('messages').select('id').where('account_id', '=', acc.id).where('chat_jid', 'in', aliases).limit(1).executeTakeFirst()
    if (!r) throw new AppError('COLD_CONTACT', 'No previous conversation with {0}; cold messaging is disabled in settings.', 403, [jid])
  }

  private async prepareRecipient(acc: WaAccount, to: string): Promise<string> {
    let jid = await this.resolveChat(acc, to)
    this.checkAllowlist(jid)
    if (jid.endsWith('@s.whatsapp.net')) jid = await acc.resolveRecipient(jid)
    await this.checkCold(acc, jid)
    return jid
  }

  // ------------------------------------------------------------ idempotency
  private async withIdempotency<T extends { id: string }>(acc: WaAccount, key: string | undefined, chat: string, fn: () => Promise<T>): Promise<T & { duplicate?: boolean }> {
    if (!key) return fn()
    const k = key.slice(0, 180)
    const ex = await this.h.db.selectFrom('outbox').selectAll().where('account_id', '=', acc.id).where('idem_key', '=', k).executeTakeFirst()
    if (ex?.state === 'sent') return { id: ex.msg_id, chat: ex.chat_jid, duplicate: true } as unknown as T & { duplicate: boolean }
    if (ex?.state === 'pending' && now() - ex.updated_at < 120_000) throw new AppError('IN_FLIGHT', 'A send with this idempotency key is still in progress', 409)
    await upsert(this.h, 'outbox', { account_id: acc.id, idem_key: k, chat_jid: chat, state: 'pending', msg_id: null, error: null, created_at: ex?.created_at ?? now(), updated_at: now() }, ['account_id', 'idem_key'])
    try {
      const r = await fn()
      await this.h.db.updateTable('outbox').set({ state: 'sent', msg_id: r.id, updated_at: now() }).where('account_id', '=', acc.id).where('idem_key', '=', k).execute()
      return r
    } catch (e) {
      await this.h.db.updateTable('outbox').set({ state: 'failed', error: String((e as Error).message).slice(0, 500), updated_at: now() }).where('account_id', '=', acc.id).where('idem_key', '=', k).execute()
      throw e
    }
  }

  // ------------------------------------------------------------ reads
  async listChats(acc: WaAccount, o: { limit?: number; offset?: number; unreadOnly?: boolean; query?: string; type?: 'all' | 'groups' | 'direct'; label?: string }) {
    const labels = await listLabels(this.h, acc.id)
    let q = this.h.db.selectFrom('chats').selectAll().where('account_id', '=', acc.id)
    // chats carrying the label (stored under the phone number or the LID), also those with no message in WhatsOps
    let labelled: string[] | null = null
    if (o.label) {
      const l = pickLabel(labels, o.label)
      labelled = [...new Set((await labelLinks(this.h, acc.id, l.id)).filter((k) => !k.messageId).map((k) => acc.store.canonical(k.chat)))]
      if (!labelled.length) return []
      q = q.where('jid', 'in', [...new Set(labelled.flatMap((j) => acc.store.aliases(j)))])
    }
    if (o.unreadOnly) q = q.where('unread', '>', 0)
    if (o.type === 'groups') q = q.where('is_group', '=', 1)
    if (o.type === 'direct') q = q.where('is_group', '=', 0)
    if (o.query) q = q.where('name', likeOp(this.h), `%${escLike(o.query)}%`)
    const limit = Math.min(o.limit ?? 30, 200)
    let base = q.orderBy(sql`coalesce(last_ts, 0)`, 'desc')
    if (!labelled) base = base.limit(limit).offset(o.offset ?? 0) // a label has few chats: paged below, with the missing ones
    const rows = await base.execute()
    const onChat = await this.chatLabels(acc, labels, [...rows.map((r) => r.jid), ...(labelled ?? [])])
    const out = []
    for (const r of rows) {
      const last = await this.h.db
        .selectFrom('messages')
        .select(['id', 'from_me', 'text', 'type', 'ts', 'sender'])
        .where('account_id', '=', acc.id)
        .where('chat_jid', '=', r.jid)
        .orderBy('ts', 'desc')
        .limit(1)
        .executeTakeFirst()
      out.push({
        jid: r.jid,
        name: r.name ?? (await acc.store.nameOf(r.jid)),
        phone: r.is_group ? null : acc.store.phoneOf(r.jid),
        isGroup: !!r.is_group,
        unread: r.unread ?? 0,
        archived: !!r.archived,
        pinned: !!r.pinned,
        lastMessageAt: r.last_ts ? new Date(r.last_ts * 1000).toISOString() : null,
        lastMessage: last ? { id: last.id, fromMe: !!last.from_me, text: last.text, type: last.type } : null,
        labels: onChat.get(r.jid) ?? [],
      })
    }
    if (!labelled) return out
    // labelled on the phone, but without messages here (e.g. chats older than the link)
    const have = new Set(rows.flatMap((r) => acc.store.aliases(r.jid)))
    for (const jid of labelled) {
      if (have.has(jid)) continue
      const group = isGroupJid(jid)
      out.push({ jid, name: await acc.store.nameOf(jid), phone: group ? null : acc.store.phoneOf(jid), isGroup: group, unread: 0, archived: false, pinned: false, lastMessageAt: null, lastMessage: null, labels: onChat.get(jid) ?? [] })
    }
    return out.slice(o.offset ?? 0, (o.offset ?? 0) + limit)
  }

  /** Labels on these chats (not on their messages), by chat. */
  private async chatLabels(acc: WaAccount, labels: Label[], chats: string[]): Promise<Map<string, { id: string; name: string }[]>> {
    const out = new Map<string, { id: string; name: string }[]>()
    if (!labels.length || !chats.length) return out
    const owner = new Map<string, string>() // alias → chat as listed
    for (const c of chats) for (const j of acc.store.aliases(c)) owner.set(j, c)
    const names = new Map(labels.map((l) => [l.id, l.name]))
    for (const k of await labelLinks(this.h, acc.id, undefined, [...owner.keys()])) {
      const c = owner.get(k.chat)
      if (!c || k.messageId || !names.has(k.labelId)) continue
      const list = out.get(c) ?? []
      if (!list.some((x) => x.id === k.labelId)) list.push({ id: k.labelId, name: names.get(k.labelId)! })
      out.set(c, list)
    }
    return out
  }

  /**
   * Put labels on a chat (or one of its messages) or take them off: the change goes to WhatsApp, so the
   * phone and WhatsApp Web show it too. WhatsApp Business only (regular WhatsApp has chat lists instead).
   */
  async labelChat(acc: WaAccount, i: { chat: string; add?: string[]; remove?: string[]; messageId?: string }) {
    const sock = acc.requireOpen()
    const platform = (sock.authState.creds as { platform?: string }).platform
    if (platform && !isWABusinessPlatform(platform)) throw new AppError('LABELS_BUSINESS_ONLY', 'Labels can be changed only on a WhatsApp Business number', 400)
    if (!i.add?.length && !i.remove?.length) throw new AppError('LABELS_NOTHING', 'Say which labels to add or remove', 400)
    const chat = await this.resolveChat(acc, i.chat)
    const labels = await listLabels(this.h, acc.id)
    const add = (i.add ?? []).map((x) => pickLabel(labels, x))
    const remove = (i.remove ?? []).map((x) => pickLabel(labels, x))
    const msgId = i.messageId?.trim() || null
    const links = await labelLinks(this.h, acc.id, undefined, acc.store.aliases(chat))
    // WhatsApp keeps the labels of a chat under one form of its id (phone number or LID): keep using it
    const form = links[0]?.chat ?? chat
    const here = links.filter((k) => (k.messageId ?? null) === msgId)
    const has = new Set(here.map((k) => k.labelId))
    const added: string[] = []
    const removed: string[] = []
    for (const l of remove) {
      const forms = [...new Set(here.filter((k) => k.labelId === l.id).map((k) => k.chat))]
      for (const f of forms) {
        if (msgId) await sock.removeMessageLabel(f, msgId, l.id)
        else await sock.removeChatLabel(f, l.id)
      }
      if (forms.length) {
        removed.push(l.name)
        has.delete(l.id)
      }
    }
    for (const l of add) {
      if (has.has(l.id)) continue
      if (msgId) await sock.addMessageLabel(form, msgId, l.id)
      else await sock.addChatLabel(form, l.id)
      added.push(l.name)
      has.add(l.id)
    }
    if (added.length || removed.length) logger.info({ account: acc.id, added, removed, message: msgId }, 'labels changed on a chat')
    // the table follows from WhatsApp's own echo of the change (labels.association)
    return { chat, messageId: msgId, added, removed, labels: labels.filter((l) => has.has(l.id)).map((l) => ({ id: l.id, name: l.name })) }
  }

  /** Read every label again from WhatsApp (normally not needed: changes arrive by themselves). */
  async reloadLabels(acc: WaAccount) {
    return acc.readAllLabels()
  }

  /** The labels of the number; with a label (id or name), the chats and messages that carry it. */
  async labels(acc: WaAccount, labelInput?: string) {
    const labels = await listLabels(this.h, acc.id)
    if (!labelInput) return { labels }
    const label = pickLabel(labels, labelInput)
    const chats: { jid: string; name: string | null; phone: string | null; isGroup: boolean }[] = []
    const messages: { chat: string; chatName: string | null; id: string; message: unknown }[] = []
    for (const k of await labelLinks(this.h, acc.id, label.id)) {
      const jid = acc.store.canonical(k.chat)
      const name = await acc.store.nameOf(jid)
      if (!k.messageId) {
        if (!chats.some((c) => c.jid === jid)) chats.push({ jid, name, phone: isGroupJid(jid) ? null : acc.store.phoneOf(jid), isGroup: isGroupJid(jid) })
        continue
      }
      const row = await acc.store.loadRow(jid, k.messageId)
      messages.push({ chat: jid, chatName: name, id: k.messageId, message: row ? await acc.summarize(row) : null })
    }
    return { label, chats, messages }
  }

  async getMessages(acc: WaAccount, chatInput: string, o: { limit?: number; before?: string | number; after?: string | number }) {
    const chat = await this.resolveChat(acc, chatInput)
    const aliases = acc.store.aliases(chat)
    let q = this.h.db.selectFrom('messages').selectAll().where('account_id', '=', acc.id).where('chat_jid', 'in', aliases)
    const toTs = (v: string | number) => (typeof v === 'number' ? (v > 1e12 ? Math.floor(v / 1000) : v) : Math.floor(Date.parse(v) / 1000))
    if (o.before !== undefined && o.before !== '') q = q.where('ts', '<', toTs(o.before))
    if (o.after !== undefined && o.after !== '') q = q.where('ts', '>', toTs(o.after))
    const rows = (await q.orderBy('ts', 'desc').limit(Math.min(o.limit ?? 30, 500)).execute()) as MessageRow[]
    const msgs = []
    for (const r of rows.reverse()) msgs.push(await acc.summarize(r))
    await this.voice?.attach(acc.id, msgs)
    return { chat, chatName: await acc.store.nameOf(chat), messages: msgs }
  }

  async searchMessages(acc: WaAccount, query: string, o: { chat?: string; limit?: number; since?: string }) {
    const limit = Math.min(o.limit ?? 30, 200)
    const pattern = `%${escLike(query)}%`
    const chats = o.chat ? acc.store.aliases(await this.resolveChat(acc, o.chat)) : null
    const since = o.since ? Math.floor(Date.parse(o.since) / 1000) : null
    let q = this.h.db.selectFrom('messages').selectAll().where('account_id', '=', acc.id).where('text', likeOp(this.h), pattern)
    if (chats) q = q.where('chat_jid', 'in', chats)
    if (since) q = q.where('ts', '>=', since)
    const rows = (await q.orderBy('ts', 'desc').limit(limit).execute()) as MessageRow[]
    // what was said in voice messages is searchable too
    const hits = (await this.voice?.search(acc.id, likeOp(this.h), pattern, limit)) ?? []
    for (const hit of hits) {
      if (chats && !chats.includes(hit.chat_jid)) continue
      if (rows.some((r) => r.id === hit.msg_id && r.chat_jid === hit.chat_jid)) continue
      const r = await acc.store.loadRow(hit.chat_jid, hit.msg_id)
      if (r && (!since || r.ts >= since)) rows.push(r)
    }
    rows.sort((a, b) => b.ts - a.ts)
    const out = []
    for (const r of rows.slice(0, limit)) out.push(await acc.summarize(r))
    await this.voice?.attach(acc.id, out)
    return out
  }

  async findContacts(acc: WaAccount, query: string, limit = 20) {
    const s = query.trim()
    const d = digits(s)
    const op = likeOp(this.h)
    const pat = `%${escLike(s)}%`
    let q = this.h.db.selectFrom('contacts').selectAll().where('account_id', '=', acc.id)
    q = q.where((eb) => {
      const ors = [eb('name', op, pat), eb('notify', op, pat), eb('verified_name', op, pat)]
      if (d.length >= 4) ors.push(eb('jid', 'like', `%${d}%`), eb('pn', 'like', `%${d}%`))
      return eb.or(ors)
    })
    const contacts = await q.limit(limit).execute()
    const chats = await this.h.db.selectFrom('chats').select(['jid', 'name', 'is_group']).where('account_id', '=', acc.id).where('name', op, pat).limit(limit).execute()
    const seen = new Map<string, { jid: string; name: string | null; phone: string | null; isGroup: boolean; savedName: string | null; pushName: string | null; lid: string | null }>()
    for (const c of contacts) {
      const jid = c.pn ?? c.jid
      seen.set(jid, { jid, name: c.name || c.notify || c.verified_name, phone: acc.store.phoneOf(jid), isGroup: false, savedName: c.name, pushName: c.notify, lid: c.lid })
    }
    for (const c of chats) {
      if (!seen.has(c.jid)) seen.set(c.jid, { jid: c.jid, name: c.name, phone: c.is_group ? null : acc.store.phoneOf(c.jid), isGroup: !!c.is_group, savedName: null, pushName: null, lid: null })
    }
    return [...seen.values()].slice(0, limit)
  }

  /**
   * Save, update or remove a person in the owner's WhatsApp address book.
   *
   * Baileys `addOrEditContact` / `removeContact` (Socket/chats.js) send an app-state patch:
   * collection `critical_unblock_low`, index `['contact', jid]`, apiVersion 2, operation SET or
   * REMOVE. The contact payload is `proto.SyncActionValue.IContactAction`: `fullName`, `firstName`,
   * `lidJid` when we know it, and `saveOnPrimaryAddressbook: true` so the phone's WhatsApp can copy
   * it into the primary address book. Linked devices receive the same patch. This server does not
   * write the phone's OS contacts database itself — that copy happens on the phone, and only if
   * WhatsApp there is allowed to change contacts. `pnJid` is left unset: when the index jid is
   * already the phone JID, WhatsApp stores that field empty.
   *
   * The local `contacts.name` (and the 1:1 chat title) is updated in this call, so
   * `whatsapp_find_contact` shows the saved name without waiting for the app-state echo.
   * A number that is not on WhatsApp is not saved: there is no WhatsApp jid to sync.
   * Removing still targets the phone jid, so an address-book entry can be dropped after the
   * account is gone.
   */
  async saveContact(acc: WaAccount, i: { phone: string; name?: string; firstName?: string; remove?: boolean }) {
    const { pn, lidHint } = await this.resolveContactPn(acc, i.phone)
    const names = i.remove ? null : contactNames(i.name, i.firstName)
    const sock = acc.requireOpen()
    const n = userOf(pn)
    const hit = (await sock.onWhatsApp(n))?.[0]
    const onWhatsApp = !!hit?.exists
    const jid = hit?.jid ? bareJid(hit.jid) : onWhatsApp ? pn : null
    let lid = lidHint ?? acc.store.lidForPn(pn) ?? null
    if (onWhatsApp && jid) {
      try {
        const mapped = await sock.signalRepository.lidMapping.getLIDForPN(jid)
        if (mapped) lid = bareJid(mapped)
      } catch {
        /* the phone JID is enough; lidJid is optional */
      }
    }
    const phone = '+' + n
    // A save needs a WhatsApp jid to sync. A remove still targets the phone jid we were given:
    // the address-book entry can outlive the account.
    if (!i.remove && (!onWhatsApp || !jid)) {
      return { jid: null, phone, name: null, firstName: null, onWhatsApp: false, saved: false, removed: false, lid }
    }
    const target = jid ?? pn
    const sync = i.remove ? sock.removeContact : sock.addOrEditContact
    if (typeof sync !== 'function') throw new AppError('CONTACT_SAVE_FAILED', 'This WhatsApp connection cannot edit the address book', 502)
    const savedName = names?.fullName ?? null
    const savedFirst = names?.firstName ?? null
    try {
      if (i.remove) await sock.removeContact(target)
      else {
        await sock.addOrEditContact(target, {
          fullName: savedName!,
          firstName: savedFirst!,
          saveOnPrimaryAddressbook: true,
          ...(lid ? { lidJid: lid } : {}),
        })
      }
    } catch (e) {
      if (e instanceof AppError) throw e
      throw new AppError('CONTACT_SAVE_FAILED', i.remove ? 'Could not remove the contact: {0}' : 'Could not save the contact: {0}', 502, [String((e as Error)?.message ?? e)])
    }
    await acc.store.setSavedName(target, i.remove ? null : savedName, { lid })
    return {
      jid: target,
      phone,
      name: i.remove ? null : savedName,
      firstName: i.remove ? null : savedFirst,
      onWhatsApp,
      saved: !i.remove,
      removed: !!i.remove,
      lid,
    }
  }

  /** Phone number or person JID → the phone JID (`…@s.whatsapp.net`) and a LID hint, if we have one. */
  private async resolveContactPn(acc: WaAccount, input: string): Promise<{ pn: string; lidHint: string | null }> {
    const s = String(input ?? '').trim()
    if (!s) throw new AppError('INVALID_RECIPIENT', 'Recipient is empty', 400)
    const looksLikeId = s.includes('@') || /^[+\d][\d\s().-]{5,}$/.test(s)
    if (!looksLikeId) throw new AppError('INVALID_RECIPIENT', '"{0}" is not a valid phone number (use international format, e.g. +971501234567)', 400, [s])
    const jid = toJid(s)
    if (isGroupJid(jid)) throw new AppError('NOT_A_USER', '{0} is a group, not a person', 400, [s])
    if (isPnJid(jid)) return { pn: jid, lidHint: acc.store.lidForPn(jid) ?? null }
    if (isLidJid(jid)) {
      let pn = acc.store.pnForLid(jid) ?? null
      if (!pn) {
        try {
          const mapped = await acc.requireOpen().signalRepository.lidMapping.getPNForLID(jid)
          if (mapped) pn = bareJid(mapped)
        } catch {
          pn = null
        }
      }
      if (!pn || !isPnJid(pn)) throw new AppError('INVALID_RECIPIENT', 'No phone number is known for {0}. Use the phone number in international format.', 400, [jid])
      return { pn, lidHint: jid }
    }
    throw new AppError('NOT_A_USER', '{0} is not a person', 400, [s])
  }

  async listGroups(acc: WaAccount, o: { query?: string; refresh?: boolean }) {
    if (o.refresh) await acc.refreshGroups()
    let q = this.h.db.selectFrom('wa_groups').select(['jid', 'subject', 'data']).where('account_id', '=', acc.id)
    if (o.query) q = q.where('subject', likeOp(this.h), `%${escLike(o.query)}%`)
    const rows = await q.orderBy('subject').limit(500).execute()
    return rows.map((r) => {
      const g = JSON.parse(r.data || '{}')
      return { jid: r.jid, subject: r.subject, participants: Array.isArray(g.participants) ? g.participants.length : null, owner: g.owner ?? null, announce: !!g.announce }
    })
  }

  async getGroup(acc: WaAccount, input: string) {
    const jid = await this.resolveChat(acc, input)
    if (!isGroupJid(jid)) throw new AppError('NOT_A_GROUP', '{0} is not a group', 400, [jid])
    const g = (await acc.refreshGroup(jid).catch(() => undefined)) ?? (await acc.store.groupMeta(jid))
    if (!g) throw new AppError('GROUP_NOT_FOUND', 'Group {0} not found', 404, [jid])
    const participants = []
    for (const p of g.participants ?? []) {
      const pj = (p as { phoneNumber?: string }).phoneNumber ?? p.id
      participants.push({ jid: bareJid(p.id), phone: acc.store.phoneOf(pj) ?? (pj.endsWith('@s.whatsapp.net') ? '+' + userOf(pj) : null), name: await acc.store.nameOf(pj), admin: p.admin ?? null })
    }
    return { jid: g.id, subject: g.subject, description: g.desc ?? null, owner: g.owner ?? null, created: g.creation ? new Date(g.creation * 1000).toISOString() : null, announce: !!g.announce, restrict: !!g.restrict, participants }
  }

  // ------------------------------------------------------------ group writes (any MCP/REST client, not only plugins)
  /** Resolve a group input (JID or exact name) to a group JID, failing if it is not a group. */
  private async resolveGroupJid(acc: WaAccount, input: string): Promise<string> {
    const jid = await this.resolveChat(acc, input)
    if (!isGroupJid(jid)) throw new AppError('NOT_A_GROUP', '{0} is not a group', 400, [jid])
    return jid
  }

  /** Resolve a person input (phone / JID / name) to a user JID, failing if it is a group. */
  private async resolveUser(acc: WaAccount, input: string): Promise<string> {
    const jid = await this.resolveChat(acc, input)
    if (isGroupJid(jid)) throw new AppError('NOT_A_USER', '{0} is a group, not a person', 400, [input])
    return jid.endsWith('@s.whatsapp.net') ? acc.resolveRecipient(jid) : jid
  }

  private async resolveUsers(acc: WaAccount, inputs?: string[]): Promise<string[]> {
    const out: string[] = []
    for (const s of inputs ?? []) out.push(await this.resolveUser(acc, s))
    return [...new Set(out)]
  }

  /** Add people to a group. Those WhatsApp refuses (their privacy: 403, or left: 408) get the invite link privately. */
  private async addMembers(acc: WaAccount, group: string, jids: string[]): Promise<{ added: string[]; invited: string[]; failed: string[] }> {
    const out = { added: [] as string[], invited: [] as string[], failed: [] as string[] }
    if (!jids.length) return out
    const sock = acc.requireOpen()
    const res = (await sock.groupParticipantsUpdate(group, jids, 'add').catch(() => [])) as { status: string; jid?: string }[]
    const refused: string[] = []
    jids.forEach((jid, i) => {
      const r = res.find((x) => x.jid && bareJid(x.jid) === bareJid(jid)) ?? res[i]
      const st = String(r?.status ?? '')
      if (st === '200' || st === '409') out.added.push(bareJid(jid))
      else if (st === '403' || st === '408') refused.push(jid)
      else out.failed.push(bareJid(jid))
    })
    if (refused.length) {
      const code = await sock.groupInviteCode(group).catch(() => null)
      const subject = (await acc.refreshGroup(group).catch(() => undefined))?.subject ?? ''
      for (const jid of refused) {
        if (!code) {
          out.failed.push(bareJid(jid))
          continue
        }
        const text = `${subject ? subject + '\n' : ''}https://chat.whatsapp.com/${code}`
        const sent = await acc.sendRaw(jid, { text }).then(() => true, () => false)
        ;(sent ? out.invited : out.failed).push(bareJid(jid))
      }
    }
    return out
  }

  /** Create a new group (optionally with people). Group creation is paced across the whole app to avoid WhatsApp bans. */
  async createGroup(acc: WaAccount, i: { subject: string; participants?: string[]; description?: string }) {
    const subject = String(i.subject ?? '').trim()
    if (!subject) throw new AppError('INVALID_SUBJECT', 'A group name is required', 400)
    const jids = await this.resolveUsers(acc, i.participants)
    const sock = acc.requireOpen()
    await paceGroups()
    const meta = await sock.groupCreate(clip(subject, 100), [])
    if (!meta?.id) throw new AppError('GROUP_CREATE_FAILED', 'WhatsApp did not create the group', 502)
    if (i.description) await sock.groupUpdateDescription(meta.id, i.description).catch(() => undefined)
    const members = await this.addMembers(acc, meta.id, jids)
    await acc.refreshGroup(meta.id).catch(() => undefined)
    return { jid: meta.id, subject, ...members }
  }

  /** Add/remove members and promote/demote admins of a group (the number must be an admin). */
  async updateGroupParticipants(acc: WaAccount, i: { group: string; add?: string[]; remove?: string[]; promote?: string[]; demote?: string[] }) {
    const group = await this.resolveGroupJid(acc, i.group)
    if (!i.add?.length && !i.remove?.length && !i.promote?.length && !i.demote?.length)
      throw new AppError('NOTHING_TO_DO', 'Nothing to change: add, remove, promote or demote at least one person', 400)
    const sock = acc.requireOpen()
    const result: Record<string, unknown> = { group }
    if (i.add?.length) result.added = await this.addMembers(acc, group, await this.resolveUsers(acc, i.add))
    for (const [key, action, list] of [['removed', 'remove', i.remove], ['promoted', 'promote', i.promote], ['demoted', 'demote', i.demote]] as const) {
      if (!list?.length) continue
      const jids = await this.resolveUsers(acc, list)
      await sock.groupParticipantsUpdate(group, jids, action)
      result[key] = jids.map((j) => bareJid(j))
    }
    await acc.refreshGroup(group).catch(() => undefined)
    return result
  }

  /** Change a group: name, description, who can send/edit info, and the join/add policy (the number must be an admin). */
  async updateGroupSettings(acc: WaAccount, i: { group: string; subject?: string; description?: string; announce?: boolean; locked?: boolean; joinApproval?: boolean; memberAddMode?: 'admins' | 'everyone' }) {
    const group = await this.resolveGroupJid(acc, i.group)
    const sock = acc.requireOpen()
    const changed: string[] = []
    if (i.subject !== undefined) {
      const s = String(i.subject).trim()
      if (!s) throw new AppError('INVALID_SUBJECT', 'A group name is required', 400)
      await sock.groupUpdateSubject(group, clip(s, 100))
      changed.push('subject')
    }
    if (i.description !== undefined) {
      await sock.groupUpdateDescription(group, i.description)
      changed.push('description')
    }
    if (i.announce !== undefined) {
      await sock.groupSettingUpdate(group, i.announce ? 'announcement' : 'not_announcement')
      changed.push('announce')
    }
    if (i.locked !== undefined) {
      await sock.groupSettingUpdate(group, i.locked ? 'locked' : 'unlocked')
      changed.push('locked')
    }
    if (i.joinApproval !== undefined) {
      await sock.groupJoinApprovalMode(group, i.joinApproval ? 'on' : 'off')
      changed.push('joinApproval')
    }
    if (i.memberAddMode !== undefined) {
      await sock.groupMemberAddMode(group, i.memberAddMode === 'admins' ? 'admin_add' : 'all_member_add')
      changed.push('memberAddMode')
    }
    if (!changed.length) throw new AppError('GROUP_SETTINGS_EMPTY', 'Nothing to change: give a name, a description or a setting', 400)
    await acc.refreshGroup(group).catch(() => undefined)
    return { group, changed }
  }

  /** Get, or revoke and recreate, a group invite link (the number must be an admin). */
  async groupInvite(acc: WaAccount, i: { group: string; revoke?: boolean }) {
    const group = await this.resolveGroupJid(acc, i.group)
    const sock = acc.requireOpen()
    const code = i.revoke ? await sock.groupRevokeInvite(group) : await sock.groupInviteCode(group)
    if (!code) throw new AppError('INVITE_FAILED', 'Could not get the invite link (is this number an admin of the group?)', 502)
    return { group, code, link: `https://chat.whatsapp.com/${code}`, revoked: !!i.revoke }
  }

  /** Join a group from an invite link or code. If the group needs approval, this sends a join request. */
  async joinGroup(acc: WaAccount, i: { invite: string }) {
    const sock = acc.requireOpen()
    const code = String(i.invite ?? '')
      .trim()
      .replace(/^https?:\/\/chat\.whatsapp\.com\//i, '')
      .replace(/^.*\//, '')
    if (!code) throw new AppError('INVALID_INVITE', 'An invite link or code is required', 400)
    const group = await sock.groupAcceptInvite(code).catch((e) => {
      throw new AppError('JOIN_FAILED', 'Could not join with this invite: {0}', 502, [String((e as Error)?.message ?? e)])
    })
    if (group) await acc.refreshGroup(group).catch(() => undefined)
    return { joined: !!group, group: group ?? null }
  }

  /** Leave a group (it stays for everyone else). */
  async leaveGroup(acc: WaAccount, i: { group: string }) {
    const group = await this.resolveGroupJid(acc, i.group)
    await acc.requireOpen().groupLeave(group)
    return { group, left: true }
  }

  /** The linked number has to be a group admin. Direct chats are not checked. */
  private async assertGroupAdmin(acc: WaAccount, jid: string, action: 'photo' | 'pin'): Promise<void> {
    if (!isGroupJid(jid)) return
    acc.requireOpen()
    const meta = await acc.refreshGroup(jid)
    if (!meta) throw new AppError('GROUP_NOT_FOUND', 'Group {0} not found', 404, [jid])
    if (accountIsGroupAdmin(acc.row, meta.participants ?? [])) return
    throw new AppError(
      'NOT_GROUP_ADMIN',
      action === 'photo'
        ? 'This number is not an admin of the group, so it cannot change the group photo'
        : 'This number is not an admin of the group, so it cannot pin messages',
      403,
    )
  }

  /**
   * Set or remove a group's profile photo. `photo` null removes it.
   * WhatsApp only allows this from a group admin (`updateProfilePicture` / `removeProfilePicture` on the group JID).
   */
  async updateGroupPhoto(acc: WaAccount, i: { group: string; photo: Buffer | null }) {
    const group = await this.resolveGroupJid(acc, i.group)
    await this.assertGroupAdmin(acc, group, 'photo')
    const sock = acc.requireOpen()
    try {
      if (i.photo === null) await sock.removeProfilePicture(group)
      else {
        const maxMb = this.settings.get().maxMediaMb
        await assertImage(i.photo, maxMb * 1024 * 1024, maxMb)
        await sock.updateProfilePicture(group, i.photo)
      }
    } catch (e) {
      if (e instanceof AppError) throw e
      if (whatsAppDenied(e)) throw new AppError('NOT_GROUP_ADMIN', 'This number is not an admin of the group, so it cannot change the group photo', 403)
      throw new AppError('GROUP_PHOTO_FAILED', 'Could not change the group photo: {0}', 502, [String((e as Error)?.message ?? e)])
    }
    return { group, photo: i.photo ? 'set' : 'removed' }
  }

  // ------------------------------------------------------------ writes
  private async quoted(acc: WaAccount, chat: string, id?: string) {
    if (!id) return undefined
    const m = await acc.store.loadMessage(chat, id)
    if (!m) throw new AppError('MESSAGE_NOT_FOUND', 'Message {0} not found in {1}', 404, [id, chat])
    return m
  }

  async sendText(acc: WaAccount, i: { to: string; text: string; replyTo?: string; mentions?: string[]; idempotencyKey?: string; linkPreview?: boolean }) {
    if (!i.text?.trim()) throw new AppError('EMPTY_TEXT', 'text is required', 400)
    const jid = await this.prepareRecipient(acc, i.to)
    return this.withIdempotency(acc, i.idempotencyKey, jid, async () => {
      const quoted = await this.quoted(acc, jid, i.replyTo)
      const mentions = (i.mentions ?? []).map((m) => toJid(m))
      const msg = await acc.sendRaw(jid, { text: i.text, ...(mentions.length ? { mentions } : {}) } as AnyMessageContent, quoted ? { quoted } : undefined)
      return { id: msg.key.id!, chat: jid, timestamp: new Date().toISOString(), status: 'sent' }
    })
  }

  /**
   * Send a native WhatsApp poll. Baileys `sendMessage(jid, { poll: { name, values, selectableCount } })`.
   * `selectableCount` 1 is one choice (`pollCreationMessageV3`); 0 means any number (`pollCreationMessage`).
   * The outgoing message is stored by `sendRaw`, the same way as a text.
   */
  async sendPoll(acc: WaAccount, i: { chat: string; question: string; options: string[]; selectableCount?: number }) {
    const poll = pollContent(i)
    const jid = await this.prepareRecipient(acc, i.chat)
    const msg = await acc.sendRaw(jid, { poll })
    if (!msg.key?.id) throw new AppError('SEND_FAILED', 'WhatsApp did not return a message', 400)
    return { id: msg.key.id, chat: jid, timestamp: new Date().toISOString(), status: 'sent' }
  }

  async fetchMedia(url: string): Promise<{ buf: Buffer; mimetype?: string; fileName?: string }> {
    let u: URL
    try {
      u = new URL(url)
    } catch {
      throw new AppError('INVALID_URL', 'media url is not a valid URL', 400)
    }
    if (!['http:', 'https:'].includes(u.protocol)) throw new AppError('INVALID_URL', 'Only http(s) media URLs are allowed', 400)
    const max = this.settings.get().maxMediaMb * 1024 * 1024
    const res = await fetch(u, { signal: AbortSignal.timeout(60_000), redirect: 'follow' })
    if (!res.ok) throw new AppError('MEDIA_FETCH_FAILED', 'Fetching media failed: HTTP {0}', 502, [res.status])
    const len = Number(res.headers.get('content-length') ?? 0)
    if (len > max) throw new AppError('MEDIA_TOO_LARGE', 'Media larger than {0} MB', 413, [this.settings.get().maxMediaMb])
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > max) throw new AppError('MEDIA_TOO_LARGE', 'Media larger than {0} MB', 413, [this.settings.get().maxMediaMb])
    const fileName = decodeURIComponent(u.pathname.split('/').pop() || '') || undefined
    return { buf, mimetype: res.headers.get('content-type')?.split(';')[0] ?? undefined, fileName }
  }

  async sendMedia(
    acc: WaAccount,
    i: { to: string; type: MediaType; url?: string; base64?: string; mimetype?: string; fileName?: string; caption?: string; ptt?: boolean; replyTo?: string; idempotencyKey?: string },
  ) {
    const jid = await this.prepareRecipient(acc, i.to)
    const { buf, mimetype, fileName } = await this.loadMedia(i)
    let content: AnyMessageContent
    switch (i.type) {
      case 'image':
        content = { image: buf, caption: i.caption, ...(mimetype ? { mimetype } : {}) }
        break
      case 'video':
        content = { video: buf, caption: i.caption, ...(mimetype ? { mimetype } : {}) }
        break
      case 'audio':
        content = { audio: buf, mimetype: mimetype ?? (i.ptt ? 'audio/ogg; codecs=opus' : 'audio/mp4'), ptt: !!i.ptt }
        break
      case 'sticker':
        content = { sticker: buf }
        break
      case 'document':
      default:
        content = { document: buf, mimetype: mimetype ?? 'application/octet-stream', fileName: fileName ?? 'file', caption: i.caption }
    }
    return this.withIdempotency(acc, i.idempotencyKey, jid, async () => {
      const quoted = await this.quoted(acc, jid, i.replyTo)
      const msg = await acc.sendRaw(jid, content, quoted ? { quoted } : undefined)
      return { id: msg.key.id!, chat: jid, timestamp: new Date().toISOString(), status: 'sent', bytes: buf.length }
    })
  }

  /** The file of a media message: from base64 (or a data: URL) or downloaded from a URL, within the size limit. */
  private async loadMedia(i: { url?: string; base64?: string; mimetype?: string; fileName?: string }): Promise<{ buf: Buffer; mimetype?: string; fileName?: string }> {
    let buf: Buffer
    let mimetype = i.mimetype
    let fileName = i.fileName
    if (i.base64) {
      const b64 = i.base64.replace(/^data:([^;]+);base64,/, (_m, mt) => {
        mimetype = mimetype ?? mt
        return ''
      })
      buf = Buffer.from(b64, 'base64')
      if (buf.length > this.settings.get().maxMediaMb * 1024 * 1024) throw new AppError('MEDIA_TOO_LARGE', 'media too large', 413)
    } else if (i.url) {
      const f = await this.fetchMedia(i.url)
      buf = f.buf
      mimetype = mimetype ?? f.mimetype
      fileName = fileName ?? f.fileName
    } else throw new AppError('NO_MEDIA', 'Provide url or base64', 400)
    if (!buf.length) throw new AppError('NO_MEDIA', 'media is empty', 400)
    return { buf, mimetype, fileName }
  }

  /**
   * Post a status (story) that only the listed people can see: WhatsApp delivers it to them and to my own
   * devices, nobody else. Text, image or video; it disappears after 24 hours like any status.
   */
  async postStatus(
    acc: WaAccount,
    i: { audience: string[]; type: 'text' | 'image' | 'video'; text?: string; url?: string; base64?: string; mimetype?: string; caption?: string },
  ) {
    if (!i.audience?.length) throw new AppError('STATUS_AUDIENCE_REQUIRED', 'Say who may see the status: at least one phone number or contact', 400)
    const audience: string[] = []
    for (const who of i.audience) {
      const jid = await this.prepareRecipient(acc, who)
      if (isGroupJid(jid)) throw new AppError('STATUS_AUDIENCE_GROUP', 'A status is seen by people, not groups: {0}', 400, [who])
      if (!audience.includes(jid)) audience.push(jid)
    }
    let content: AnyMessageContent
    if (i.type === 'text') {
      if (!i.text?.trim()) throw new AppError('EMPTY_TEXT', 'text is required', 400)
      content = { text: i.text }
    } else {
      const { buf, mimetype } = await this.loadMedia(i)
      content = i.type === 'video' ? { video: buf, caption: i.caption, ...(mimetype ? { mimetype } : {}) } : { image: buf, caption: i.caption, ...(mimetype ? { mimetype } : {}) }
    }
    const me = acc.requireOpen().user?.id
    const statusJidList = [...audience, ...(me ? [jidNormalizedUser(me)] : [])]
    const msg = await acc.sendRaw('status@broadcast', content, { broadcast: true, statusJidList })
    const at = Date.now()
    await saveStatus(this.h, acc.id, { id: msg.key.id!, ts: at, type: i.type, text: (i.type === 'text' ? i.text : i.caption) || null, audience, source: 'whatsops' })
    return { id: msg.key.id!, audience, type: i.type, timestamp: new Date(at).toISOString(), status: 'sent' }
  }

  /**
   * My statuses (default: the ones still visible, last 24 hours) with who opened and who liked each,
   * the replies they got and, when the audience is known, who did not open them yet; `people` = who saw
   * and liked how many of them (the whole story).
   */
  async statusViews(acc: WaAccount, q: { statusId?: string; since?: string }) {
    let since: number | undefined
    if (q.since) {
      since = Date.parse(q.since)
      if (!Number.isFinite(since)) throw new AppError('INVALID_INPUT', 'since must be an ISO date', 400)
    }
    const { statuses, views } = await loadStatuses(this.h, acc.id, { id: q.statusId?.trim() || undefined, since })
    if (q.statusId && !statuses.length) throw new AppError('STATUS_NOT_FOUND', 'No status {0} of this number', 404, [q.statusId])
    const st = acc.store
    const known = new Map<string, { jid: string; name: string | null; phone: string | null }>()
    const person = async (jid: string) => {
      if (!known.has(jid)) known.set(jid, { jid, name: await st.nameOf(jid), phone: st.phoneOf(jid) })
      return { ...known.get(jid)! }
    }
    const iso = (ms: number | null | undefined) => (ms ? new Date(Number(ms)).toISOString() : null)

    // replies (an emoji or a text sent from the status) arrive in the chat with that person, quoting the status
    const ids = new Set(statuses.map((x) => x.id))
    const replies = new Map<string, { jid: string; name: string | null; phone: string | null; text: string | null; at: string | null; messageId: string }[]>()
    if (statuses.length) {
      const from = Math.floor(Math.min(...statuses.map((x) => Number(x.ts) || Date.now())) / 1000) - 60
      const rows = await this.h.db
        .selectFrom('messages')
        .select(['chat_jid', 'id', 'sender', 'ts', 'type', 'text', 'raw'])
        .where('account_id', '=', acc.id)
        .where('from_me', '=', 0)
        .where('ts', '>=', from)
        .where('raw', 'like', '%status@broadcast%')
        .orderBy('ts')
        .execute()
      for (const r of rows as { chat_jid: string; id: string; sender: string | null; ts: number; type: string; text: string | null; raw: string }[]) {
        const sid = statusReplyOf(r.raw)
        if (!sid || !ids.has(sid)) continue
        const list = replies.get(sid) ?? []
        list.push({ ...(await person(st.canonical(r.sender || r.chat_jid))), text: r.text ?? r.type, at: iso(Number(r.ts) * 1000), messageId: r.id })
        replies.set(sid, list)
      }
    }

    const people = new Map<string, { jid: string; name: string | null; phone: string | null; saw: number; of: number; liked: number; last: number }>()
    const out = []
    for (const s of statuses) {
      const audience = s.audience ? (JSON.parse(s.audience) as string[]).map((j) => st.canonical(j)) : null
      // one person can answer under the phone number and under the LID: the first opening and the last like count
      const seen = new Map<string, { viewedAt: number | null; liked: string | null; likedAt: number | null }>()
      for (const v of views) {
        if (v.status_id !== s.id || (!v.viewed_at && !v.reaction)) continue
        const jid = st.canonical(v.viewer)
        const e = seen.get(jid) ?? { viewedAt: null, liked: null, likedAt: null }
        if (v.viewed_at && (!e.viewedAt || Number(v.viewed_at) < e.viewedAt)) e.viewedAt = Number(v.viewed_at)
        if (v.reaction && (!e.likedAt || Number(v.reacted_at) > e.likedAt)) {
          e.liked = v.reaction
          e.likedAt = Number(v.reacted_at) || null
        }
        seen.set(jid, e)
      }
      const order = [...seen].sort((a, b) => (a[1].viewedAt ?? a[1].likedAt ?? 0) - (b[1].viewedAt ?? b[1].likedAt ?? 0))
      const viewers = []
      for (const [jid, e] of order) {
        viewers.push({ ...(await person(jid)), viewedAt: iso(e.viewedAt), liked: e.liked, likedAt: iso(e.likedAt) })
        const p = people.get(jid) ?? { ...(await person(jid)), saw: 0, of: 0, liked: 0, last: 0 }
        p.saw++
        if (e.liked) p.liked++
        p.last = Math.max(p.last, e.viewedAt ?? e.likedAt ?? 0)
        people.set(jid, p)
      }
      const likedBy = []
      for (const [jid, e] of order.filter(([, e]) => e.liked).sort((a, b) => (a[1].likedAt ?? 0) - (b[1].likedAt ?? 0))) {
        likedBy.push({ ...(await person(jid)), emoji: e.liked, likedAt: iso(e.likedAt) })
      }
      const notViewed = audience ? await Promise.all([...new Set(audience)].filter((j) => !seen.has(j)).map(person)) : null
      const ts = Number(s.ts ?? 0)
      out.push({
        id: s.id,
        postedAt: iso(ts),
        type: s.type,
        text: s.text && s.text.length > 300 ? `${s.text.slice(0, 300)}…` : s.text,
        postedFrom: s.source,
        active: !!ts && Date.now() - ts < STATUS_LIFE_MS && !Number(s.deleted),
        audience: audience ? new Set(audience).size : null,
        views: viewers.length,
        likes: likedBy.length,
        viewers,
        likedBy,
        replies: replies.get(s.id) ?? [],
        notViewed,
        _audience: audience,
      })
    }
    // how many of the listed statuses each viewer could see (all, when the audience is unknown)
    for (const p of people.values()) p.of = out.filter((s) => !s._audience || s._audience.includes(p.jid)).length
    return {
      statuses: out.map(({ _audience, ...s }) => s),
      people: [...people.values()]
        .sort((a, b) => b.saw - a.saw || b.liked - a.liked || b.last - a.last)
        .map((p) => ({ jid: p.jid, name: p.name, phone: p.phone, saw: p.saw, of: p.of, liked: p.liked, lastViewedAt: iso(p.last) })),
    }
  }

  async sendLocation(acc: WaAccount, i: { to: string; latitude: number; longitude: number; name?: string; address?: string }) {
    const jid = await this.prepareRecipient(acc, i.to)
    const msg = await acc.sendRaw(jid, { location: { degreesLatitude: i.latitude, degreesLongitude: i.longitude, name: i.name, address: i.address } })
    return { id: msg.key.id!, chat: jid, status: 'sent' }
  }

  private async keyFor(acc: WaAccount, chatInput: string, messageId: string): Promise<{ chat: string; key: WAMessageKey }> {
    const chat = await this.resolveChat(acc, chatInput)
    const row = await acc.store.loadRow(chat, messageId)
    if (!row) throw new AppError('MESSAGE_NOT_FOUND', 'Message {0} not found in {1}', 404, [messageId, chat])
    const m = parseMessage(row.raw)
    return { chat: m.key.remoteJid ?? chat, key: m.key as WAMessageKey }
  }

  async react(acc: WaAccount, i: { chat: string; messageId: string; emoji: string }) {
    const { chat, key } = await this.keyFor(acc, i.chat, i.messageId)
    this.checkAllowlist(chat)
    await acc.sendRaw(chat, { react: { text: i.emoji ?? '', key } })
    return { ok: true, chat, messageId: i.messageId, emoji: i.emoji }
  }

  async markRead(acc: WaAccount, i: { chat: string; messageIds?: string[] }) {
    const sock = acc.requireOpen()
    const chat = await this.resolveChat(acc, i.chat)
    let rows: MessageRow[]
    if (i.messageIds?.length) {
      rows = (await this.h.db.selectFrom('messages').selectAll().where('account_id', '=', acc.id).where('chat_jid', 'in', acc.store.aliases(chat)).where('id', 'in', i.messageIds).execute()) as MessageRow[]
    } else {
      rows = (await this.h.db.selectFrom('messages').selectAll().where('account_id', '=', acc.id).where('chat_jid', 'in', acc.store.aliases(chat)).where('from_me', '=', 0).orderBy('ts', 'desc').limit(20).execute()) as MessageRow[]
    }
    const keys = rows.map((r) => parseMessage(r.raw).key as WAMessageKey)
    if (keys.length) await sock.readMessages(keys)
    await this.h.db.updateTable('chats').set({ unread: 0 }).where('account_id', '=', acc.id).where('jid', '=', chat).execute()
    return { ok: true, chat, read: keys.length }
  }

  async editMessage(acc: WaAccount, i: { chat: string; messageId: string; text: string }) {
    const { chat, key } = await this.keyFor(acc, i.chat, i.messageId)
    if (!key.fromMe) throw new AppError('NOT_OWN_MESSAGE', 'Only messages sent by this account can be edited', 403)
    await acc.sendRaw(chat, { text: i.text, edit: key })
    return { ok: true, chat, messageId: i.messageId }
  }

  async deleteMessage(acc: WaAccount, i: { chat: string; messageId: string }) {
    const { chat, key } = await this.keyFor(acc, i.chat, i.messageId)
    if (!key.fromMe && !isGroupJid(chat)) throw new AppError('NOT_OWN_MESSAGE', 'Only your own messages can be deleted for everyone', 403)
    await acc.sendRaw(chat, { delete: key })
    return { ok: true, chat, messageId: i.messageId }
  }

  /**
   * Pin or unpin a message. WhatsApp allows 24h, 7d or 30d (`pin` + `type` + `time` on sendMessage).
   * In a group the number must be an admin. `text` sends that text first and pins the new message.
   */
  async pinMessage(acc: WaAccount, i: { chat: string; messageId?: string; text?: string; pin: boolean; duration?: PinDuration }) {
    const text = i.text?.trim() || undefined
    const messageId = i.messageId?.trim() || undefined
    if (!i.pin && text) throw new AppError('PIN_TARGET', 'To unpin, pass the message id and not a text', 400)
    if (text && messageId) throw new AppError('PIN_TARGET', 'Give a message id or a text, not both', 400)
    if (!i.pin && !messageId) throw new AppError('PIN_TARGET', 'Unpin needs the message id of the pinned message', 400)
    if (i.pin && !text && !messageId) throw new AppError('PIN_TARGET', 'Give a message id, or a text to send and pin', 400)
    if (i.pin && !(i.duration && i.duration in PIN_SECONDS)) throw new AppError('PIN_DURATION', 'Say how long to pin it: 24h, 7d or 30d', 400)
    let chat: string
    let key: WAMessageKey
    let id: string
    let sent = false
    if (text) {
      const jid = await this.prepareRecipient(acc, i.chat)
      await this.assertGroupAdmin(acc, jid, 'pin')
      const msg = await acc.sendRaw(jid, { text })
      if (!msg.key?.id) throw new AppError('SEND_FAILED', 'WhatsApp did not return a message', 400)
      const remote = msg.key.remoteJid || jid
      key = { ...msg.key, remoteJid: remote }
      chat = remote
      id = msg.key.id
      sent = true
    } else {
      const loaded = await this.keyFor(acc, i.chat, messageId!)
      chat = loaded.chat
      key = loaded.key
      id = messageId!
      this.checkAllowlist(chat)
      await this.assertGroupAdmin(acc, chat, 'pin')
    }
    const content: AnyMessageContent = i.pin
      ? { pin: key, type: proto.PinInChat.Type.PIN_FOR_ALL, time: PIN_SECONDS[i.duration!] }
      : { pin: key, type: proto.PinInChat.Type.UNPIN_FOR_ALL }
    try {
      await acc.sendRaw(chat, content)
    } catch (e) {
      if (e instanceof AppError) throw e
      if (isGroupJid(chat) && whatsAppDenied(e)) throw new AppError('NOT_GROUP_ADMIN', 'This number is not an admin of the group, so it cannot pin messages', 403)
      throw new AppError('PIN_FAILED', 'Could not change the pin: {0}', 502, [String((e as Error)?.message ?? e)])
    }
    return { ok: true, chat, messageId: id, action: i.pin ? 'pin' : 'unpin', duration: i.pin ? i.duration! : null, sent }
  }

  /** Set disappearing-messages duration for a chat and/or the account default for new chats. */
  async setDisappearing(acc: WaAccount, i: { chat?: string; seconds: number; accountDefault?: boolean }) {
    const seconds = i.seconds
    if (!Number.isInteger(seconds) || seconds < 0) {
      throw new AppError(
        'INVALID_DURATION',
        'seconds must be a non-negative integer (0 = off, 86400 = 24 hours, 604800 = 7 days, 7776000 = 90 days)',
        400,
      )
    }
    if (!i.chat && !i.accountDefault) {
      throw new AppError('INVALID_INPUT', 'Provide a chat, or set accountDefault to true, or both.', 400)
    }
    const out: { ok: true; seconds: number; accountDefault?: boolean; chat?: string; messageId?: string } = { ok: true, seconds }
    if (i.accountDefault) {
      const sock = acc.requireOpen()
      await sock.updateDefaultDisappearingMode(seconds)
      out.accountDefault = true
    }
    if (i.chat) {
      const jid = await this.resolveChat(acc, i.chat)
      const msg = await acc.sendRaw(jid, { disappearingMessagesInChat: seconds })
      out.chat = jid
      out.messageId = msg.key?.id ?? undefined
    }
    return out
  }

  // ------------------------------------------------------------ media
  async downloadMedia(acc: WaAccount, chatInput: string | undefined, messageId: string): Promise<{ buf: Buffer; mimetype: string; fileName: string }> {
    const chat = chatInput ? await this.resolveChat(acc, chatInput) : undefined
    const m = await acc.store.loadMessage(chat, messageId)
    if (!m) throw new AppError('MESSAGE_NOT_FOUND', 'Message {0} not found', 404, [messageId])
    const content = normalizeMessageContent(m.message)
    const type = content ? getContentType(content) : undefined
    const inner = type ? ((content as Record<string, unknown>)[type] as { mimetype?: string; fileName?: string; fileLength?: number } | undefined) : undefined
    const media = type === 'documentWithCaptionMessage' ? content?.documentWithCaptionMessage?.message?.documentMessage : inner
    if (!media || !type || !/image|video|audio|document|sticker|ptv/i.test(type)) throw new AppError('NO_MEDIA', 'This message has no media', 400)
    const max = this.settings.get().maxMediaMb * 1024 * 1024
    if (Number(media.fileLength ?? 0) > max) throw new AppError('MEDIA_TOO_LARGE', 'media larger than the configured cap', 413)
    const sock = acc.sock
    let buf: Buffer
    try {
      buf = (await downloadMediaMessage(m, 'buffer', {}, { logger: logger as never, reuploadRequest: sock ? sock.updateMediaMessage : async (x) => x })) as Buffer
    } catch (e) {
      throw new AppError('MEDIA_DOWNLOAD_FAILED', 'Media download failed: {0}', 502, [String((e as Error).message ?? e)])
    }
    const mimetype = media.mimetype?.split(';')[0] ?? 'application/octet-stream'
    const ext = mimetype.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'bin'
    return { buf, mimetype, fileName: media.fileName ?? `${messageId}.${ext}` }
  }

  signMediaToken(account: string, chat: string, id: string, ttlSec = 3600): string {
    const payload = Buffer.from(JSON.stringify({ a: account, c: chat, i: id, e: Math.floor(Date.now() / 1000) + ttlSec })).toString('base64url')
    const sig = crypto.createHmac('sha256', this.settings.secret).update(payload).digest('base64url').slice(0, 32)
    return `${payload}.${sig}`
  }

  verifyMediaToken(token: string): { a: string; c: string; i: string } {
    const [payload, sig] = String(token).split('.')
    if (!payload || !sig) throw new AppError('INVALID_TOKEN', 'invalid media link', 403)
    const exp = crypto.createHmac('sha256', this.settings.secret).update(payload).digest('base64url').slice(0, 32)
    if (sig.length !== exp.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) throw new AppError('INVALID_TOKEN', 'invalid media link', 403)
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString())
    if (d.e < Date.now() / 1000) throw new AppError('EXPIRED', 'media link expired', 410)
    return d
  }

  async stats(acc: WaAccount) {
    const count = async (t: string) => Number((await this.h.db.selectFrom(t).select((eb) => eb.fn.countAll().as('n')).where('account_id', '=', acc.id).executeTakeFirst())?.n ?? 0)
    const cards = acc.row.me_jid ? await cardProgress(this.h, acc.id, acc.row.me_jid) : { total: 0, done: 0, addressBook: 0 }
    return { messages: await count('messages'), chats: await count('chats'), contacts: await count('contacts'), groups: await count('wa_groups'), cards: { ...cards, ready: cards.total > 0 && cards.done >= cards.total } }
  }

  /**
   * Every contact of the number as one .vcf file (macOS Contacts / iPhone), made from the database only:
   * name and surname, WhatsApp number, profile photo, website. Only when every contact has been checked.
   */
  async contactsVcf(acc: WaAccount, q: { only?: 'addressbook' }): Promise<{ filename: string; body: string; count: number }> {
    const me = acc.row.me_jid
    if (!me) throw new AppError('NOT_LINKED', 'This number is not linked yet', 409)
    const p = await cardProgress(this.h, acc.id, me)
    if (!p.total || p.done < p.total) throw new AppError('CARDS_NOT_READY', 'The contact cards are not ready yet: {0} of {1}', 409, [p.done, p.total])
    const cards = await loadCards(this.h, acc.id, me, q.only)
    const phone = userOf(me).replace(/\D/g, '')
    return { filename: `WhatsOps-${phone}-${q.only === 'addressbook' ? 'address-book' : 'contacts'}.vcf`, body: vcardFile(cards), count: cards.length }
  }
}
