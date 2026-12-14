import makeWASocket, {
  DisconnectReason,
  fetchLatestBaileysVersion,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  type WASocket,
  type WAVersion,
  type GroupMetadata,
  type WAMessage,
  type MessageUserReceiptUpdate,
  normalizeMessageContent,
} from '@whiskeysockets/baileys'
import NodeCache from 'node-cache'
import QRCode from 'qrcode'
import { getSetting, now, setSetting, type DbHandle } from '../db/index.js'
import type { EventBus } from '../events.js'
import { logger } from '../log.js'
import type { Settings } from '../settings.js'
import { AppError, bareJid, digits, sleep, userOf } from '../util.js'
import { useDbAuthState, wipeAuth } from './auth.js'
import { attachProbe, captureLocationKey, PROBE_ON, probeActiveShares, probeSubscribe } from './live-location-probe.js'
import { cleanName, isBuiltInFilter, linkLabel, listLabels, saveLabel } from './labels.js'
import { cardProgress, collectCards, localDay, quotaFor } from './contact-cards.js'
import { waError, withUploadRetry } from './errors.js'
import { recordStatusReaction, recordStatusReceipt, saveStatus, STATUS_JID, statusFromMessage, statusReactionFromMessage } from './statuses.js'
import { audioInfo, pollInfo, WaStore } from './store.js'

// what statuses of others normally carry (not logged)
const COMMON_STATUS_PARTS = new Set(['imageMessage', 'videoMessage', 'extendedTextMessage', 'conversation', 'audioMessage', 'stickerMessage', 'reactionMessage', 'protocolMessage', 'senderKeyDistributionMessage', 'messageContextInfo'])

export type AccountRow = {
  id: string
  label: string | null
  phone: string | null
  browser: string | null
  enabled: number
  sync_history: number
  is_default: number
  me_jid: string | null
  me_lid: string | null
  me_name: string | null
  status: string | null
  created_at: number
  updated_at: number
}

export type AccountState =
  | 'stopped'
  | 'not_linked'
  | 'connecting'
  | 'qr'
  | 'pairing_code'
  | 'open'
  | 'reconnecting'
  | 'logged_out'
  | 'replaced'
  | 'pairing_expired'
  | 'error'

export type Ctx = { h: DbHandle; bus: EventBus; settings: Settings; onLinked?: (acc: WaAccount) => void }

/** WhatsApp profile of the linked number (name = WhatsOps name, always the same). */
export type ProfileRow = { account_id: string; about: string | null; photo: string | null; photo_type: string | null; updated_at: number | null }
const BAD_NAMES = new Set(['', 'unknown', '~'])
const PROFILE_EVERY = 10 * 60_000
const PHOTO_EVERY = 60 * 60_000
/** wait before the second try of a media upload that failed on every host */
const UPLOAD_RETRY_MS = 5_000

// ------------------------------------------------------------------ WA version
let cachedVersion: { v: WAVersion; at: number } | null = null
async function waVersion(force = false): Promise<WAVersion | undefined> {
  if (!force && cachedVersion && now() - cachedVersion.at < 6 * 3600_000) return cachedVersion.v
  try {
    const r = await fetchLatestBaileysVersion()
    if (r?.version) {
      cachedVersion = { v: r.version, at: now() }
      return r.version
    }
  } catch (e) {
    logger.warn({ err: String(e) }, 'could not fetch latest WA web version; using Baileys default')
  }
  return cachedVersion?.v
}

const baileysLogger = logger.child({ mod: 'baileys' })
baileysLogger.level = process.env.WA_BAILEYS_LOG ?? 'warn'

// ------------------------------------------------------------------ rate limit
class SendLimiter {
  private tokens: number
  private last = Date.now()
  private chains = new Map<string, Promise<unknown>>()
  constructor(private settings: Settings) {
    this.tokens = settings.get().ratePerMin
  }
  private refill() {
    const rate = this.settings.get().ratePerMin
    const t = Date.now()
    this.tokens = Math.min(rate, this.tokens + ((t - this.last) / 60_000) * rate)
    this.last = t
  }
  private async take() {
    for (;;) {
      this.refill()
      if (this.tokens >= 1) {
        this.tokens -= 1
        return
      }
      const rate = this.settings.get().ratePerMin
      await sleep(Math.ceil(((1 - this.tokens) * 60_000) / rate))
    }
  }
  pending(): number {
    return this.chains.size
  }
  run<T>(chat: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(chat) ?? Promise.resolve()
    const p = prev
      .catch(() => undefined)
      .then(async () => {
        await this.take()
        try {
          return await fn()
        } finally {
          await sleep(this.settings.get().perChatGapMs)
        }
      })
    const tail = p.catch(() => undefined)
    this.chains.set(chat, tail)
    void tail.then(() => {
      if (this.chains.get(chat) === tail) this.chains.delete(chat)
    })
    return p
  }
}

// ------------------------------------------------------------------ account
export class WaAccount {
  sock?: WASocket
  state: AccountState = 'stopped'
  since = now()
  qr?: { value: string; at: number; png: string }
  pairingCode?: { code: string; at: number; phone: string }
  lastDisconnect?: { code: number | undefined; reason: string; at: number }
  history = { progress: 0, messages: 0, syncType: null as number | null, at: 0 }
  readonly store: WaStore
  readonly limiter: SendLimiter
  readonly groupCache = new NodeCache({ stdTTL: 600, useClones: false })
  private msgRetryCache = new NodeCache({ stdTTL: 600, useClones: false })
  private numberCache = new Map<string, { exists: boolean; jid: string; at: number }>()
  private stopping = false
  private retry = 0
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private pairing?: { method: 'qr' | 'code'; phone?: string; requested?: boolean }
  private generation = 0
  /** wait before the second try of a failed media upload (tests shorten it) */
  uploadRetryMs = UPLOAD_RETRY_MS

  constructor(
    public row: AccountRow,
    private ctx: Ctx,
  ) {
    this.store = new WaStore(ctx.h, row.id)
    this.limiter = new SendLimiter(ctx.settings)
    void this.loadProfile().catch(() => undefined)
  }

  get id(): string {
    return this.row.id
  }

  status() {
    return {
      id: this.row.id,
      // one name only: the WhatsApp profile name (label is kept for API compatibility)
      name: this.displayName(),
      label: this.displayName(),
      about: this.profileCache?.about ?? null,
      photo: !!this.profileCache?.photo,
      state: this.state,
      since: new Date(this.since).toISOString(),
      enabled: !!this.row.enabled,
      default: !!this.row.is_default,
      syncHistory: !!this.row.sync_history,
      me: this.row.me_jid
        ? { jid: bareJid(this.row.me_jid), phone: '+' + userOf(this.row.me_jid), lid: bareJid(this.row.me_lid), name: this.row.me_name }
        : null,
      phone: this.row.phone,
      lastDisconnect: this.lastDisconnect ? { ...this.lastDisconnect, at: new Date(this.lastDisconnect.at).toISOString() } : null,
      pairing: this.state === 'qr' ? { method: 'qr', at: new Date(this.qr?.at ?? 0).toISOString() } : this.state === 'pairing_code' ? { method: 'code', code: this.pairingCode?.code, phone: this.pairingCode?.phone } : null,
      history: this.history.at ? { ...this.history, at: new Date(this.history.at).toISOString() } : null,
      queue: { pendingChats: this.limiter.pending() },
    }
  }

  private setState(s: AccountState, extra: Record<string, unknown> = {}) {
    this.state = s
    this.since = now()
    void this.ctx.h.db.updateTable('accounts').set({ status: s, updated_at: now() }).where('id', '=', this.row.id).execute().catch(() => undefined)
    this.ctx.bus.publish('connection.update', this.row.id, { state: s, ...extra })
  }

  async isPaired(): Promise<boolean> {
    const r = await this.ctx.h.db.selectFrom('auth_creds').select('data').where('account_id', '=', this.row.id).executeTakeFirst()
    if (!r?.data) return false
    try {
      return !!JSON.parse(r.data)?.me?.id
    } catch {
      return false
    }
  }

  /** Start the socket. With `pairing`, (re)link the device by QR or by phone-number pairing code. */
  async start(pairing?: { method: 'qr' | 'code'; phone?: string; fresh?: boolean }): Promise<void> {
    await this.stop(false)
    this.stopping = false
    this.retry = 0
    await this.store.loadLidMap()
    const seeded = await this.store.seedLidMapFromAuth()
    const merged = await this.store.mergeLidAliases()
    if (seeded || merged.chats || merged.messages || merged.contacts) logger.info({ account: this.id, seeded, merged }, 'LID map seeded / LID chats merged')
    if (pairing) {
      if (pairing.method === 'code') {
        const ph = digits(pairing.phone ?? this.row.phone ?? '')
        if (ph.length < 7) throw new AppError('INVALID_PHONE', 'A phone number in international format is required for pairing-code login', 400)
        pairing.phone = ph
        await this.ctx.h.db.updateTable('accounts').set({ phone: ph }).where('id', '=', this.row.id).execute()
        this.row.phone = ph
      }
      if (pairing.fresh || !(await this.isPaired())) await wipeAuth(this.ctx.h, this.row.id)
      this.pairing = { method: pairing.method, phone: pairing.phone }
    } else if (!(await this.isPaired())) {
      this.setState('not_linked')
      return
    }
    await this.connect()
  }

  private browser(): [string, string, string] {
    try {
      const b = JSON.parse(this.row.browser || 'null')
      if (Array.isArray(b) && b.length === 3) return b as [string, string, string]
    } catch {
      /* default */
    }
    return [`WhatsOps ${this.row.id}`.slice(0, 40), 'Desktop', '1.0']
  }

  private async connect(forceVersion = false): Promise<void> {
    const gen = ++this.generation
    this.setState(this.state === 'reconnecting' ? 'reconnecting' : 'connecting')
    const { state, saveCreds } = await useDbAuthState(this.ctx.h, this.row.id)
    const version = await waVersion(forceVersion)
    const sync = !!this.row.sync_history
    const sock = makeWASocket({
      ...(version ? { version } : {}),
      logger: baileysLogger,
      browser: this.browser(),
      auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, baileysLogger) },
      markOnlineOnConnect: false,
      syncFullHistory: sync,
      // full sync only when wanted; never block the bootstrap types (they carry LID mappings)
      ...(sync ? { shouldSyncHistoryMessage: () => true } : {}),
      generateHighQualityLinkPreview: false,
      msgRetryCounterCache: this.msgRetryCache as never,
      getMessage: async (key) => this.store.getMessageContent(key),
      cachedGroupMetadata: async (jid) => this.groupCache.get<GroupMetadata>(jid),
      connectTimeoutMs: 30_000,
      keepAliveIntervalMs: 25_000,
    })
    this.sock = sock
    // research only (WA_LIVE_LOCATION_PROBE=1): what WhatsApp sends a linked device about live locations
    if (PROBE_ON) attachProbe(sock, this.row.id)

    sock.ev.process(async (events) => {
      if (gen !== this.generation) return
      try {
        // read before any await: labels coming from the one-time full read make no webhook events
        if (events['labels.edit'] || events['labels.association']) await this.onLabels(events, this.labelsQuiet)
        if (events['creds.update']) {
          await saveCreds()
          const n = events['creds.update'].me?.name
          if (n) await this.onProfileName(n, 'whatsapp')
        }

        if (events['connection.update']) await this.onConnection(events['connection.update'], sock, gen)

        if (events['lid-mapping.update']) {
          const added = await this.store.addLidMappings([events['lid-mapping.update']])
          if (added.length) await this.store.mergeLidAliases(added)
        }

        if (events['messaging-history.set']) {
          const { chats, contacts, messages, lidPnMappings, progress, syncType } = events['messaging-history.set']
          if (lidPnMappings?.length) {
            const added = await this.store.addLidMappings(lidPnMappings)
            if (added.length) await this.store.mergeLidAliases(added)
          }
          if (contacts?.length) await this.store.upsertContacts(contacts)
          if (chats?.length) await this.store.upsertChats(chats)
          const rows = messages?.length ? await this.store.upsertMessages(messages) : []
          await this.keepPollVotes(messages)
          this.history = { progress: progress ?? this.history.progress, messages: this.history.messages + rows.length, syncType: syncType ?? null, at: now() }
          this.ctx.bus.publish('history.sync', this.row.id, { chats: chats?.length ?? 0, contacts: contacts?.length ?? 0, messages: rows.length, progress, syncType })
        }

        if (events['messages.upsert']) {
          const { messages, type } = events['messages.upsert']
          // my own statuses (posted here or on another of my devices): kept to tell who saw them
          for (const m of messages) {
            const s = statusFromMessage(m)
            if (s) await saveStatus(this.ctx.h, this.row.id, { ...s, source: 'phone' })
            const like = statusReactionFromMessage(m)
            if (like) await this.onStatusLike(like)
            else if (m.key.remoteJid === STATUS_JID && !m.key.fromMe) {
              // statuses of others are not kept; an unusual kind is logged (kind only) to learn new status features
              const kind = m.message ? Object.keys(normalizeMessageContent(m.message) ?? {}).find((x) => !COMMON_STATUS_PARTS.has(x)) : undefined
              if (kind) logger.info({ account: this.row.id, kind }, 'status message of another kind')
            }
          }
          if (PROBE_ON) for (const m of messages) void captureLocationKey(sock.signalRepository, m, this.row.id).catch(() => undefined)
          const rows = await this.store.upsertMessages(messages)
          await this.keepPollVotes(messages)
          if (this.missingName()) {
            const own = messages.find((m) => m.key.fromMe && m.pushName && !BAD_NAMES.has(m.pushName))
            if (own?.pushName) await this.onProfileName(own.pushName, 'whatsapp')
          }
          for (const r of rows) {
            const summary = await this.summarize(r)
            this.ctx.bus.publish(r.from_me ? 'message.sent' : 'message.received', this.row.id, { ...summary, upsertType: type })
            if (PROBE_ON && r.type === 'liveLocationMessage' && !r.from_me && type === 'notify') {
              const k = (JSON.parse(r.raw) as { key?: { remoteJid?: string; remoteJidAlt?: string } }).key ?? {}
              void probeSubscribe(sock, [...new Set([r.chat_jid, k.remoteJid, k.remoteJidAlt].filter((x): x is string => !!x))], this.row.id).catch(() => undefined)
            }
          }
        }

        if (events['message-receipt.update']) await this.onStatusReceipts(events['message-receipt.update'])

        if (events['messages.update']) {
          await this.store.applyMessageUpdates(events['messages.update'])
          for (const u of events['messages.update']) {
            this.ctx.bus.publish('message.update', this.row.id, { id: u.key.id, chat: this.store.canonical(u.key.remoteJid, (u.key as { remoteJidAlt?: string }).remoteJidAlt), status: u.update.status ?? null, edited: !!u.update.message })
          }
        }

        if (events['messages.delete']) {
          const d = events['messages.delete']
          if ('keys' in d) await this.store.deleteMessages(d.keys)
        }

        if (events['chats.upsert']) await this.store.upsertChats(events['chats.upsert'])
        if (events['chats.update']) {
          await this.store.updateChats(events['chats.update'])
          this.ctx.bus.publish('chat.update', this.row.id, events['chats.update'].map((c) => ({ id: c.id, unread: c.unreadCount ?? undefined })))
        }
        if (events['chats.delete']) await this.store.deleteChats(events['chats.delete'])
        if (events['contacts.upsert']) await this.store.upsertContacts(events['contacts.upsert'])
        if (events['contacts.update']) await this.store.upsertContacts(events['contacts.update'])

        if (events['groups.upsert']) {
          for (const g of events['groups.upsert']) this.groupCache.set(g.id, g)
          await this.store.upsertGroups(events['groups.upsert'])
        }
        if (events['groups.update']) {
          for (const g of events['groups.update']) if (g.id) this.groupCache.del(g.id)
          await this.store.upsertGroups(events['groups.update'])
        }
        if (events['group-participants.update']) {
          const { id, action, participants } = events['group-participants.update']
          this.groupCache.del(id)
          void this.refreshGroupQuietly(id)
          // internal (plugins): who joined / left / changed role
          this.ctx.bus.publish(
            'group.participants',
            this.row.id,
            { group: id, action, participants: (participants ?? []).map((p) => ({ jid: p.id, phone: userOf(p.phoneNumber ?? (p.id?.endsWith('@s.whatsapp.net') ? p.id : '')) || null })) },
            true,
          )
        }
      } catch (e) {
        logger.error({ account: this.row.id, err: String((e as Error)?.stack ?? e) }, 'event processing failed')
      }
    })
  }

  private async onConnection(u: Partial<import('@whiskeysockets/baileys').ConnectionState>, sock: WASocket, gen: number) {
    if (u.qr) {
      if (this.pairing?.method === 'code') {
        if (!this.pairing.requested && this.pairing.phone) {
          this.pairing.requested = true
          try {
            const code = await sock.requestPairingCode(this.pairing.phone)
            this.pairingCode = { code, at: now(), phone: this.pairing.phone }
            this.setState('pairing_code', { code })
            this.ctx.bus.publish('pairing.code', this.row.id, { code, phone: this.pairing.phone }, true)
          } catch (e) {
            logger.error({ account: this.row.id, err: String(e) }, 'pairing code request failed')
            this.lastDisconnect = { code: undefined, reason: `pairing code failed: ${String((e as Error).message ?? e)}`, at: now() }
            this.setState('error')
          }
        }
      } else if (this.pairing?.method === 'qr' || !(await this.isPaired())) {
        const png = await QRCode.toDataURL(u.qr, { margin: 1, width: 360, errorCorrectionLevel: 'M' })
        this.qr = { value: u.qr, at: now(), png }
        if (this.state !== 'qr') this.setState('qr')
        this.ctx.bus.publish('pairing.qr', this.row.id, { qr: u.qr }, true)
      }
    }
    if (u.connection === 'open') {
      if (PROBE_ON) void probeActiveShares(sock, this.ctx.h, this.row.id).catch(() => undefined)
      this.retry = 0
      this.pairing = undefined
      this.qr = undefined
      this.pairingCode = undefined
      const me = sock.user
      if (me?.id) {
        this.row.me_jid = me.id
        this.row.me_lid = (me as { lid?: string }).lid ?? null
        this.row.me_name = me.name ?? me.notify ?? this.row.me_name
        if (!this.row.phone) this.row.phone = userOf(me.id)
        await this.ctx.h.db
          .updateTable('accounts')
          .set({ me_jid: this.row.me_jid, me_lid: this.row.me_lid, me_name: this.row.me_name, phone: this.row.phone, updated_at: now() })
          .where('id', '=', this.row.id)
          .execute()
        if (this.row.me_lid) await this.store.addLidMappings([{ lid: this.row.me_lid, pn: me.id }])
      }
      this.setState('open', { me: { jid: bareJid(me?.id), name: me?.name } })
      this.ctx.onLinked?.(this)
      let n = 0
      const refresh = () => {
        if (gen !== this.generation || this.state !== 'open') return
        void this.refreshProfile(n++ % (PHOTO_EVERY / PROFILE_EVERY) === 0).catch((e) => logger.debug({ account: this.row.id, err: String(e) }, 'profile refresh failed'))
        setTimeout(refresh, PROFILE_EVERY).unref()
      }
      setTimeout(refresh, 6000).unref()
      setTimeout(() => {
        if (gen === this.generation && this.state === 'open') void this.refreshGroups().catch((e) => logger.warn({ account: this.row.id, err: String((e as Error)?.message ?? e) }, 'group list not refreshed'))
      }, 8000).unref()
      setTimeout(() => {
        if (gen === this.generation && this.state === 'open') void this.readLabelsOnce()
      }, 12_000).unref()
      setTimeout(() => void this.collectContactCards(gen), 60_000).unref()
    }
    if (u.connection === 'close') {
      if (gen !== this.generation) return
      const err = u.lastDisconnect?.error as { output?: { statusCode?: number }; message?: string } | undefined
      const code = err?.output?.statusCode
      const reason = err?.message ?? 'closed'
      this.lastDisconnect = { code, reason, at: now() }
      this.sock = undefined
      if (this.stopping) {
        this.setState('stopped')
        return
      }
      const paired = await this.isPaired()
      logger.info({ account: this.row.id, code, reason, paired }, 'connection closed')
      if (code === DisconnectReason.loggedOut) {
        await wipeAuth(this.ctx.h, this.row.id)
        this.setState('logged_out', { code, reason })
        return
      }
      if (code === DisconnectReason.connectionReplaced) {
        this.setState('replaced', { code, reason })
        return
      }
      if (code === DisconnectReason.multideviceMismatch) {
        this.setState('error', { code, reason })
        return
      }
      if (code === DisconnectReason.restartRequired) {
        void this.connect()
        return
      }
      if (!paired && this.pairing) {
        // QR / pairing window expired
        if (code === DisconnectReason.timedOut || code === 401) {
          this.pairing = undefined
          this.setState('pairing_expired', { code, reason })
          return
        }
        if (this.retry >= 3) {
          this.pairing = undefined
          this.setState('error', { code, reason: `pairing failed: ${reason}` })
          return
        }
      }
      if (!paired && !this.pairing) {
        this.setState('not_linked')
        return
      }
      this.scheduleReconnect(code === 405)
    }
  }

  private scheduleReconnect(forceVersion: boolean) {
    const delay = Math.min(60_000, 1000 * 2 ** this.retry) + Math.floor(Math.random() * 1000)
    this.retry++
    this.setState('reconnecting', { inMs: delay })
    clearTimeout(this.reconnectTimer)
    const t = setTimeout(() => {
      if (!this.stopping) void this.connect(forceVersion).catch((e) => logger.error({ err: String(e) }, 'reconnect failed'))
    }, delay)
    t.unref?.()
    this.reconnectTimer = t
  }

  async stop(publish = true): Promise<void> {
    this.stopping = true
    clearTimeout(this.reconnectTimer)
    this.generation++
    const s = this.sock
    this.sock = undefined
    if (s) {
      try {
        s.end(undefined)
      } catch {
        /* ignore */
      }
    }
    if (publish) this.setState('stopped')
  }

  async logout(): Promise<void> {
    const s = this.sock
    if (s && this.state === 'open') {
      try {
        await s.logout()
      } catch (e) {
        logger.warn({ err: String(e) }, 'logout call failed')
      }
    }
    await this.stop(false)
    await wipeAuth(this.ctx.h, this.row.id)
    this.setState('logged_out', { reason: 'logged out by admin' })
  }

  // ---------------------------------------------------------------- profile (name · info · photo)
  private profileCache: ProfileRow | null = null
  private nameResynced = false
  private labelsQuiet = false
  private labelsAsked = false

  displayName(): string {
    if (this.row.me_name && !BAD_NAMES.has(this.row.me_name)) return this.row.me_name
    // linked but WhatsApp did not tell the name yet: the number, never a name of our own
    if (this.row.me_jid) return '+' + userOf(this.row.me_jid)
    return this.row.label || (this.row.phone ? '+' + this.row.phone : this.row.id)
  }

  private missingName(): boolean {
    return !this.row.me_name || BAD_NAMES.has(this.row.me_name)
  }

  async loadProfile(): Promise<ProfileRow | null> {
    this.profileCache = ((await this.ctx.h.db.selectFrom('profiles').selectAll().where('account_id', '=', this.row.id).executeTakeFirst()) as ProfileRow | undefined) ?? null
    return this.profileCache
  }

  private async saveProfile(p: { about?: string | null; photo?: Buffer | null; photoType?: string }): Promise<void> {
    const cur = this.profileCache ?? (await this.loadProfile()) ?? { account_id: this.row.id, about: null, photo: null, photo_type: null, updated_at: null }
    const next: ProfileRow = { ...cur, account_id: this.row.id, updated_at: now() }
    if (p.about !== undefined) next.about = p.about
    if (p.photo !== undefined) {
      next.photo = p.photo ? p.photo.toString('base64') : null
      next.photo_type = p.photo ? p.photoType ?? 'image/jpeg' : null
    }
    const changed = next.about !== cur.about || next.photo !== cur.photo
    await this.ctx.h.db.deleteFrom('profiles').where('account_id', '=', this.row.id).execute()
    await this.ctx.h.db.insertInto('profiles').values(next).execute()
    this.profileCache = next
    if (changed && cur.updated_at) this.ctx.bus.publish('profile.update', this.row.id, { name: this.displayName(), about: next.about, photo: !!next.photo })
  }

  /** WhatsApp told us the profile name (phone, other device, or our own edit). */
  async onProfileName(name: string, source: 'whatsapp' | 'whatsops'): Promise<void> {
    name = name.trim()
    if (BAD_NAMES.has(name) || name === this.row.me_name) return
    const before = this.displayName()
    this.row.me_name = name
    this.row.label = name
    await this.ctx.h.db.updateTable('accounts').set({ me_name: name, label: name, updated_at: now() }).where('id', '=', this.row.id).execute()
    logger.info({ account: this.row.id, source }, `profile name: ${before} → ${name}`)
    this.ctx.bus.publish('profile.update', this.row.id, { name, about: this.profileCache?.about ?? null, photo: !!this.profileCache?.photo })
  }

  // ------------------------------------------------------------------ labels
  /** Labels created/changed, and put on or taken off chats and messages (WhatsApp app state). */
  /**
   * Contact cards (.vcf): photo and business website of every contact, asked once each, slowly, while
   * connected; then again every 15 minutes for new contacts. A "slow down" from WhatsApp waits 15 minutes.
   */
  private cardsGen = -1
  private async collectContactCards(gen: number): Promise<void> {
    if (this.cardsGen === gen) return
    this.cardsGen = gen
    // a loop of an older connection stops by itself
    const alive = () => gen === this.generation && this.cardsGen === gen && this.state === 'open' && !!this.sock
    try {
      while (alive()) {
        const me = this.row.me_jid
        if (!me) break
        // a daily quota: once used, nothing more is asked until tomorrow
        const key = `cards_quota:${this.row.id}`
        const q = quotaFor(await getSetting(this.ctx.h, key), localDay())
        if (q.count < q.cap) {
          const before = await cardProgress(this.ctx.h, this.row.id, me)
          if (before.done < before.total) logger.info({ account: this.row.id, ...before, today: q.count, quota: q.cap }, 'contact cards: checking photos and websites')
          const r = await collectCards({
            h: this.ctx.h,
            accountId: this.row.id,
            meJid: me,
            sock: this.sock as never,
            alive,
            budget: q.cap - q.count,
            onChecked: async () => {
              q.count++
              await setSetting(this.ctx.h, key, JSON.stringify(q))
            },
          })
          if (r.checked) {
            const after = await cardProgress(this.ctx.h, this.row.id, me)
            logger.info({ account: this.row.id, checked: r.checked, limited: r.limited, ...after, today: q.count, quota: q.cap }, after.done >= after.total ? 'contact cards ready' : 'contact cards: paused')
          }
        }
        await sleep(15 * 60_000)
      }
    } catch (e) {
      logger.warn({ account: this.row.id, err: String(e) }, 'contact cards: stopped')
    } finally {
      if (this.cardsGen === gen) this.cardsGen = -1
    }
  }

  /**
   * Somebody got or opened one of my statuses: WhatsApp tells every device of mine (WhatsApp Web shows
   * the viewers the same way). Kept per person; status.view the first time each one opens it.
   */
  private async onStatusReceipts(list: MessageUserReceiptUpdate[]): Promise<void> {
    const h = this.ctx.h
    const me = new Set([bareJid(this.row.me_jid), bareJid(this.row.me_lid)].filter(Boolean))
    for (const u of list) {
      if (u.key?.remoteJid !== STATUS_JID || !u.key.id || !u.receipt?.userJid) continue
      const viewer = bareJid(u.receipt.userJid)
      if (!viewer || me.has(viewer)) continue
      const read = Number(u.receipt.readTimestamp ?? u.receipt.playedTimestamp ?? 0)
      const got = Number(u.receipt.receiptTimestamp ?? 0)
      const r = await recordStatusReceipt(h, this.row.id, { statusId: u.key.id, viewer, viewedAt: read ? read * 1000 : undefined, deliveredAt: got ? got * 1000 : undefined })
      if (r !== 'viewed') continue
      const s = await h.db.selectFrom('statuses').select(['type', 'text']).where('account_id', '=', this.row.id).where('id', '=', u.key.id).executeTakeFirst()
      const jid = this.store.canonical(viewer)
      this.ctx.bus.publish('status.view', this.row.id, {
        statusId: u.key.id,
        viewer: jid,
        viewerName: await this.store.nameOf(jid),
        viewerPhone: this.store.phoneOf(jid),
        viewedAt: new Date(read * 1000).toISOString(),
        statusType: (s?.type as string | null) ?? null,
        statusText: (s?.text as string | null) ?? null,
      })
    }
  }

  /** Somebody liked one of my statuses, or took the like back: kept with who it was, and status.like. */
  private async onStatusLike(l: { statusId: string; who: string; whoAlt: string | null; emoji: string; at: number }): Promise<void> {
    const h = this.ctx.h
    const who = this.store.canonical(l.who, l.whoAlt)
    const r = await recordStatusReaction(h, this.row.id, { statusId: l.statusId, who, emoji: l.emoji, at: l.at })
    if (!r) return
    const s = await h.db.selectFrom('statuses').select(['type', 'text']).where('account_id', '=', this.row.id).where('id', '=', l.statusId).executeTakeFirst()
    logger.info({ account: this.row.id, status: l.statusId, removed: r === 'unliked' }, 'status like')
    this.ctx.bus.publish('status.like', this.row.id, {
      statusId: l.statusId,
      liker: who,
      likerName: await this.store.nameOf(who),
      likerPhone: this.store.phoneOf(who),
      emoji: l.emoji || null,
      removed: r === 'unliked',
      likedAt: new Date(l.at).toISOString(),
      statusType: (s?.type as string | null) ?? null,
      statusText: (s?.text as string | null) ?? null,
    })
  }

  private async onLabels(events: { 'labels.edit'?: unknown; 'labels.association'?: unknown }, quiet: boolean): Promise<void> {
    type Edit = { id?: string; name?: string | null; color?: number | null; deleted?: boolean | null; predefinedId?: string | null }
    type Assoc = { type?: 'add' | 'remove'; association?: { type?: string; chatId?: string; labelId?: string; messageId?: string } }
    const h = this.ctx.h
    for (const l of ([] as Edit[]).concat((events['labels.edit'] as Edit | Edit[] | undefined) ?? [])) {
      if (!l?.id) continue
      const changed = await saveLabel(h, this.row.id, { id: l.id, name: l.name, color: l.color, deleted: l.deleted, predefinedId: l.predefinedId })
      if (changed && !quiet && !isBuiltInFilter({ name: l.name ?? null, predefined_id: l.predefinedId ?? null })) this.ctx.bus.publish('label.update', this.row.id, { action: l.deleted ? 'delete' : 'edit', label: { id: l.id, name: cleanName(l.name) || null } })
    }
    for (const x of ([] as Assoc[]).concat((events['labels.association'] as Assoc | Assoc[] | undefined) ?? [])) {
      const a = x?.association
      if (!a?.labelId || !a.chatId) continue
      // kept as WhatsApp writes it (phone number or LID): taking a label off needs the same form
      const raw = bareJid(a.chatId) ?? a.chatId
      const chat = this.store.canonical(raw)
      const messageId = a.type === 'label_message' ? a.messageId ?? null : null
      const changed = await linkLabel(h, this.row.id, { labelId: a.labelId, chat: raw, messageId }, x.type !== 'remove')
      if (!changed || quiet) continue
      const name = (await listLabels(h, this.row.id)).find((l) => l.id === a.labelId)?.name ?? null
      this.ctx.bus.publish('label.update', this.row.id, {
        action: x.type === 'remove' ? 'remove' : 'add',
        label: { id: a.labelId, name },
        chat,
        chatName: await this.store.nameOf(chat),
        chatPhone: chat.endsWith('@g.us') ? null : this.store.phoneOf(chat),
        messageId,
      })
    }
  }

  /** Once per number: the labels set before WhatsOps stored them. */
  private async readLabelsOnce(): Promise<void> {
    if (this.labelsAsked) return
    this.labelsAsked = true
    if (await getSetting(this.ctx.h, `labels_read:${this.row.id}`)) return
    await this.readAllLabels().catch((e) => logger.warn({ account: this.row.id, err: String(e) }, 'labels not read from WhatsApp'))
  }

  /**
   * All the labels and who carries them: WhatsApp keeps them in the app state collection "regular";
   * ask for a full copy of it (no webhook event for each label already there). If the copy cannot be
   * read, the previous state is put back.
   */
  async readAllLabels(): Promise<{ labels: number; chats: number; messages: number }> {
    const sock = this.requireOpen()
    const keys = sock.authState.keys
    const before = ((await keys.get('app-state-sync-version', ['regular'])) as Record<string, unknown>)['regular']
    // the full copy is the whole truth: start from no links, put the old ones back if it cannot be read
    const db = this.ctx.h.db
    const oldLinks = await db.selectFrom('label_links').selectAll().where('account_id', '=', this.row.id).execute()
    await db.deleteFrom('label_links').where('account_id', '=', this.row.id).execute()
    this.labelsQuiet = true
    try {
      await keys.set({ 'app-state-sync-version': { regular: null } } as never)
      await sock.resyncAppState(['regular'], true)
    } finally {
      this.labelsQuiet = false
      const after = ((await keys.get('app-state-sync-version', ['regular'])) as Record<string, unknown>)['regular']
      if (!after && before) {
        await keys.set({ 'app-state-sync-version': { regular: before } } as never)
        await db.deleteFrom('label_links').where('account_id', '=', this.row.id).execute()
        for (let i = 0; i < oldLinks.length; i += 200) await db.insertInto('label_links').values(oldLinks.slice(i, i + 200)).execute()
      }
    }
    await setSetting(this.ctx.h, `labels_read:${this.row.id}`, String(now()))
    const list = await listLabels(this.ctx.h, this.row.id)
    const out = { labels: list.length, chats: list.reduce((n, l) => n + l.chats, 0), messages: list.reduce((n, l) => n + l.messages, 0) }
    logger.info({ account: this.row.id, ...out }, `labels read from WhatsApp: ${out.labels}`)
    return out
  }

  /** Read name, info and (optionally) photo from WhatsApp. */
  async refreshProfile(withPhoto = true): Promise<ProfileRow | null> {
    const sock = this.sock
    if (!sock || this.state !== 'open' || !this.row.me_jid) return this.profileCache
    if (!this.profileCache) await this.loadProfile()
    const me = bareJid(this.row.me_jid)!
    const name = sock.authState.creds.me?.name
    if (name && !BAD_NAMES.has(name)) await this.onProfileName(name, 'whatsapp')
    else {
      // some sessions never get the name in their credentials: use the public name WhatsApp spreads for our own number
      const self = (await this.ctx.h.db.selectFrom('contacts').select('notify').where('account_id', '=', this.row.id).where('jid', '=', me).executeTakeFirst()) as { notify: string | null } | undefined
      if (self?.notify && !BAD_NAMES.has(self.notify.trim())) await this.onProfileName(self.notify, 'whatsapp')
    }
    if (this.missingName() && !this.nameResynced) {
      // the name lives in WhatsApp's account settings (app state "critical_block"): ask for a full copy once
      this.nameResynced = true
      try {
        await sock.authState.keys.set({ 'app-state-sync-version': { critical_block: null } } as never)
        await sock.resyncAppState(['critical_block'], true)
        logger.info({ account: this.row.id, found: !this.missingName() }, 'profile name requested from WhatsApp account settings')
      } catch (e) {
        logger.warn({ account: this.row.id, err: String(e) }, 'could not read the profile name from WhatsApp account settings')
      }
    }
    const patch: { about?: string | null; photo?: Buffer | null; photoType?: string } = {}
    try {
      const r = (await sock.fetchStatus(me)) as { status?: { status?: string | null } | null }[] | undefined
      if (r && r.length) patch.about = r[0]?.status?.status?.trim() || null
    } catch {
      /* keep the previous info */
    }
    if (withPhoto) {
      try {
        const url = await sock.profilePictureUrl(me, 'image', 15_000)
        if (url) {
          const res = await fetch(url, { signal: AbortSignal.timeout(20_000) })
          if (res.ok) {
            patch.photo = Buffer.from(await res.arrayBuffer())
            patch.photoType = res.headers.get('content-type') ?? 'image/jpeg'
          }
        } else patch.photo = null
      } catch (e) {
        const code = (e as { output?: { statusCode?: number }; message?: string })?.output?.statusCode
        if (code === 404 || /item-not-found|not-authorized/.test(String((e as Error)?.message))) patch.photo = null
      }
    }
    if (Object.keys(patch).length) await this.saveProfile(patch)
    return this.profileCache
  }

  async profile() {
    if (!this.profileCache) await this.loadProfile()
    const p = this.profileCache
    return {
      id: this.row.id,
      phone: this.row.me_jid ? '+' + userOf(this.row.me_jid) : this.row.phone ? '+' + this.row.phone : null,
      name: this.displayName(),
      about: p?.about ?? null,
      photo: !!p?.photo,
      updatedAt: p?.updated_at ? new Date(p.updated_at).toISOString() : null,
    }
  }

  photoData(): { data: Buffer; type: string } | null {
    const p = this.profileCache
    return p?.photo ? { data: Buffer.from(p.photo, 'base64'), type: p.photo_type ?? 'image/jpeg' } : null
  }

  /** Change the profile on WhatsApp itself (so WhatsOps and WhatsApp always show the same). */
  async editProfile(e: { name?: string; about?: string; photo?: Buffer | null }) {
    const sock = this.requireOpen()
    const me = bareJid(this.row.me_jid)!
    if (e.name !== undefined) {
      const name = e.name.trim()
      if (name.length < 1 || name.length > 25) throw new AppError('PROFILE_NAME', 'The name must be 1–25 characters', 400)
      await sock.updateProfileName(name)
      await this.onProfileName(name, 'whatsops')
    }
    if (e.about !== undefined) {
      const about = e.about.trim()
      if (about.length > 139) throw new AppError('PROFILE_ABOUT', 'The info must be at most 139 characters', 400)
      await sock.updateProfileStatus(about)
      await this.saveProfile({ about: about || null })
    }
    if (e.photo === null) {
      await sock.removeProfilePicture(me)
      await this.saveProfile({ photo: null })
    } else if (e.photo) {
      await sock.updateProfilePicture(me, e.photo)
      await sleep(1500)
      await this.refreshProfile(true)
    }
    logger.info({ account: this.row.id, name: e.name !== undefined, about: e.about !== undefined, photo: e.photo === undefined ? undefined : e.photo ? 'set' : 'removed' }, 'profile edited')
    return this.profile()
  }

  requireOpen(): WASocket {
    if (!this.sock || this.state !== 'open') {
      throw new AppError('NOT_CONNECTED', 'WhatsApp account "{0}" is not connected (state: {1})', 409, [this.row.id, this.state])
    }
    return this.sock
  }

  async refreshGroups(): Promise<number> {
    const sock = this.requireOpen()
    const all = await sock.groupFetchAllParticipating()
    const list = Object.values(all)
    for (const g of list) this.groupCache.set(g.id, g)
    await this.store.upsertGroups(list)
    return list.length
  }

  async refreshGroup(jid: string): Promise<GroupMetadata | undefined> {
    if (!this.sock || this.state !== 'open') return this.store.groupMeta(jid)
    const g = await this.sock.groupMetadata(jid)
    this.groupCache.set(jid, g)
    await this.store.upsertGroups([g])
    return g
  }

  /**
   * Re-read a group in the background (after a member change). It never rejects: when this number was
   * removed from the group or the group was deleted WhatsApp answers 403 forbidden / 404 item-not-found,
   * which is not a WhatsOps malfunction (it used to escape as an unhandled rejection).
   */
  async refreshGroupQuietly(jid: string): Promise<void> {
    try {
      await this.refreshGroup(jid)
    } catch (e) {
      const known = waError(e)
      const gone = known && (known.status === 403 || known.status === 404)
      logger[gone ? 'info' : 'warn']({ account: this.row.id, group: jid, err: String((e as Error)?.message ?? e) }, gone ? 'group no longer readable (left, removed or deleted)' : 'group not refreshed')
    }
  }

  /** Resolve and validate a recipient; checks onWhatsApp for phone numbers. */
  async resolveRecipient(jid: string): Promise<string> {
    if (!jid.endsWith('@s.whatsapp.net')) return jid
    const sock = this.requireOpen()
    const n = userOf(jid)
    const cached = this.numberCache.get(n)
    if (cached && now() - cached.at < 24 * 3600_000) {
      if (!cached.exists) throw new AppError('NOT_ON_WHATSAPP', '+{0} is not on WhatsApp', 404, [n])
      return cached.jid
    }
    const res = await sock.onWhatsApp(n)
    const r = res?.[0]
    const exists = !!r?.exists
    this.numberCache.set(n, { exists, jid: r?.jid ? bareJid(r.jid) : jid, at: now() })
    if (!exists) throw new AppError('NOT_ON_WHATSAPP', '+{0} is not on WhatsApp', 404, [n])
    return r?.jid ? bareJid(r.jid) : jid
  }

  async checkNumber(phone: string): Promise<{ phone: string; exists: boolean; jid: string | null; lid: string | null }> {
    const sock = this.requireOpen()
    const n = digits(phone)
    const res = await sock.onWhatsApp(n)
    const r = res?.[0]
    let lid: string | null = null
    if (r?.exists) {
      try {
        lid = (await sock.signalRepository.lidMapping.getLIDForPN(`${n}@s.whatsapp.net`)) ?? null
      } catch {
        lid = null
      }
    }
    this.numberCache.set(n, { exists: !!r?.exists, jid: r?.jid ? bareJid(r.jid) : `${n}@s.whatsapp.net`, at: now() })
    return { phone: '+' + n, exists: !!r?.exists, jid: r?.jid ? bareJid(r.jid) : null, lid: lid ? bareJid(lid) : null }
  }

  async summarize(r: { chat_jid: string; id: string; from_me: number; sender: string | null; ts: number; type: string; text: string | null; status: number | null; raw?: string }) {
    const isGroup = r.chat_jid.endsWith('@g.us')
    // voice notes: length and flag, so agents know there is something to listen to (whatsapp_transcribe_voice)
    const audio = r.type === 'audioMessage' ? audioInfo(r.raw) : null
    const poll = r.type.startsWith('pollCreation') ? pollInfo(r.raw, this.row.me_jid ? jidNormalizedUser(this.row.me_jid) : undefined) : null
    return {
      id: r.id,
      chat: r.chat_jid,
      chatName: await this.store.nameOf(r.chat_jid),
      chatPhone: isGroup ? null : this.store.phoneOf(r.chat_jid),
      fromMe: !!r.from_me,
      sender: r.from_me ? 'me' : r.sender,
      senderName: r.from_me ? this.row.me_name ?? 'me' : r.sender ? await this.store.nameOf(r.sender) : null,
      senderPhone: r.from_me ? '+' + userOf(this.row.me_jid) : r.sender ? this.store.phoneOf(r.sender) : null,
      timestamp: new Date(r.ts * 1000).toISOString(),
      ts: r.ts,
      type: r.type,
      text: r.text,
      hasMedia: ['imageMessage', 'videoMessage', 'audioMessage', 'documentMessage', 'stickerMessage', 'documentWithCaptionMessage', 'ptvMessage'].includes(r.type),
      status: r.status,
      ...(audio ? { seconds: audio.seconds, voiceNote: audio.voiceNote } : {}),
      ...(poll ? { poll } : {}),
    }
  }

  /** Votes arrive as pollUpdateMessage. Baileys does not decrypt them in this version; the store does, onto the poll. */
  private async keepPollVotes(messages: WAMessage[] | undefined): Promise<void> {
    if (!messages?.length) return
    const me = jidNormalizedUser(this.row.me_jid || this.sock?.user?.id || '')
    await this.store.recordPollVotes(messages, me)
  }

  async sendRaw(jid: string, content: Parameters<WASocket['sendMessage']>[1], opts?: Parameters<WASocket['sendMessage']>[2]): Promise<WAMessage> {
    return this.limiter.run(jid, async () => {
      // media is uploaded before anything is sent: when every media host refused it, nothing went out,
      // so one more try (with a fresh media connection) is safe and saves most flaky-network failures
      const msg = await withUploadRetry(() => this.requireOpen().sendMessage(jid, content, opts), {
        delayMs: this.uploadRetryMs,
        beforeRetry: async () => this.sock?.refreshMediaConn(true),
        onRetry: () => logger.warn({ account: this.row.id }, 'media upload failed on all hosts, trying once more'),
      })
      if (!msg) throw new AppError('SEND_FAILED', 'WhatsApp did not return a message', 400)
      await this.store.upsertMessages([msg])
      return msg
    })
  }
}
