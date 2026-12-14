import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { VERSION } from '../config.js'
import { logger } from '../log.js'
import { accountFor, authenticate, requireScope, visibleAccounts, type App } from '../app.js'
import type { Principal } from '../security/auth.js'
import { publicOrigin } from '../security/auth.js'
import { localizeError, reqLang, tr, type Lang } from '../i18n.js'
import { AppError } from '../util.js'
import { waError } from '../wa/errors.js'
import { LEVEL_TYPES } from '../plugins/currentrms.js'

type ToolResult = { content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string } | { type: 'audio'; data: string; mimeType: string })[]; isError?: boolean }

function ok(data: unknown): ToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] }
}

/** The scope each tool needs (filled when the tools are registered; read by the skill builder). */
export const TOOL_SCOPES = new Map<string, 'read' | 'send'>()

/** Build a per-request MCP server; titles, descriptions and errors follow `lang`. */
export function buildMcpServer(app: App, p: Principal, origin: string, lang: Lang): McpServer {
  const L = (s: string) => tr(lang, s)
  const server = new McpServer(
    {
      name: 'mcp-mrg-whatsops',
      title: 'WhatsOps',
      version: VERSION,
      description: L('Read and send WhatsApp messages from your own numbers (multi-account, Baileys).'),
      websiteUrl: origin,
      icons: [
        { src: `${origin}/favicon.svg`, mimeType: 'image/svg+xml', sizes: ['any'] },
        { src: `${origin}/favicon-192.png`, mimeType: 'image/png', sizes: ['192x192'] },
      ],
    },
    { capabilities: { tools: {}, logging: {} }, instructions: L('@instructions') },
  )

  const account = z.string().optional().describe(L('WhatsApp account id or phone number to use. Omit for the default account (see whatsapp_accounts).'))
  const chatArg = z.string().describe(L('Chat: phone number, JID or exact chat name'))

  const tool = <S extends z.ZodRawShape>(
    name: string,
    title: string,
    description: string,
    scope: 'read' | 'send',
    shape: S,
    annotations: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean },
    fn: (args: z.infer<z.ZodObject<S>>) => Promise<unknown | ToolResult>,
  ) => {
    const t = L(title)
    TOOL_SCOPES.set(name, scope)
    server.registerTool(name, { title: t, description: L(description), inputSchema: shape, annotations: { title: t, ...annotations } }, (async (args: z.infer<z.ZodObject<S>>) => {
      try {
        requireScope(p, scope)
        const r = await fn(args)
        if (r && typeof r === 'object' && 'content' in (r as object) && Array.isArray((r as ToolResult).content)) return r
        return ok(r)
      } catch (e) {
        const known = e instanceof AppError ? e : waError(e)
        const msg = known ? `${known.code}: ${localizeError(known, lang)}` : `ERROR: ${String((e as Error)?.message ?? e)}`
        if (!known) logger.warn({ tool: name, err: String((e as Error)?.stack ?? e) }, 'tool failed')
        return { isError: true, content: [{ type: 'text', text: msg }] }
      }
    }) as never)
  }

  const acc = (id?: string) => accountFor(app, p, id)

  tool('whatsapp_accounts', 'List WhatsApp numbers', 'List the WhatsApp numbers (accounts) configured on this server with their connection state.', 'read', {}, { readOnlyHint: true }, async () =>
    visibleAccounts(app, p).map((a) => {
      const s = a.status()
      return { id: s.id, name: s.name, phone: s.me?.phone ?? (s.phone ? '+' + s.phone : null), about: s.about, state: s.state, default: s.default }
    }),
  )

  tool(
    'whatsapp_get_profile',
    'Get a number\'s profile',
    'Read the WhatsApp profile of one of the owner\'s numbers: name (the same name WhatsOps shows), info/about text and profile photo.',
    'read',
    { account, include_photo: z.boolean().optional().describe(L('Also return the profile photo as an image (default false)')) },
    { readOnlyHint: true },
    async (a) => {
      const ac = acc(a.account)
      const p = await ac.profile()
      const photo = a.include_photo ? ac.photoData() : null
      if (!photo) return p
      return { content: [{ type: 'text', text: JSON.stringify(p, null, 2) }, { type: 'image', data: photo.data.toString('base64'), mimeType: photo.type }] }
    },
  )

  tool(
    'whatsapp_update_profile',
    'Edit a number\'s profile',
    'Change the WhatsApp profile of one of the owner\'s numbers ON WHATSAPP ITSELF (all contacts see it): name (1–25 characters, also the name in WhatsOps), info/about text (max 139) and/or profile photo (an http(s) image URL or a data: URL / base64), or remove the photo. Confirm the change with the user first.',
    'send',
    {
      account,
      name: z.string().min(1).max(25).optional().describe(L('New profile name')),
      about: z.string().max(139).optional().describe(L('New info/about text (empty string clears it)')),
      photo: z.string().optional().describe(L('New profile photo: http(s) image URL, data: URL or base64')),
      remove_photo: z.boolean().optional().describe(L('Remove the profile photo')),
    },
    { destructiveHint: false, idempotentHint: true },
    async (a) => {
      const ac = acc(a.account)
      let photo: Buffer | null | undefined
      if (a.remove_photo) photo = null
      else if (a.photo) photo = /^https?:\/\//i.test(a.photo) ? (await app.svc.fetchMedia(a.photo)).buf : Buffer.from(a.photo.replace(/^data:[^;]+;base64,/, ''), 'base64')
      if (a.name === undefined && a.about === undefined && photo === undefined) throw new AppError('PROFILE_EMPTY', 'Nothing to change: give a name, an info text or a photo', 400)
      return ac.editProfile({ name: a.name, about: a.about, photo })
    },
  )

  tool(
    'currentrms_discussions',
    'Current RMS discussions',
    'List the discussions of Current RMS (OnRent Events) grouped by the record they belong to (opportunity, project, contact, invoice…), with whether each one is synced with a WhatsApp group.',
    'read',
    { search: z.string().max(200).optional().describe(L('Filter by record name or discussion subject')) },
    { readOnlyHint: true },
    async (a) => {
      const pl = app.plugins.currentrms
      if (!pl.configured()) throw new AppError('CRMS_NOT_CONFIGURED', 'Connect Current RMS first (subdomain and API key)', 409)
      return pl.tree(a.search)
    },
  )

  tool(
    'currentrms_set_sync',
    'Sync a Current RMS discussion',
    'Turn the WhatsApp sync of a Current RMS discussion on or off. On: WhatsOps creates the WhatsApp group (or a group in the record\'s Community, per the plugin settings) and adds the participants that have a WhatsApp number; when the plugin mirrors messages for that kind of record, it also posts the whole discussion and then mirrors new messages both ways. Confirm with the user first.',
    'send',
    { discussion_id: z.string().describe(L('Discussion id (from currentrms_discussions)')), sync: z.boolean().describe(L('true = sync on, false = sync off')) },
    { openWorldHint: true },
    async (a) => app.plugins.currentrms.setSync(a.discussion_id, a.sync),
  )

  tool(
    'currentrms_record_group',
    'WhatsApp group of a Current RMS record',
    'Create the WhatsApp group of a Current RMS record (e.g. an opportunity or a product), or stop managing it (the group stays on WhatsApp). The plugin\'s main number creates it, inside the record\'s Community when the plugin uses Communities; the record\'s owner and the backup number become admins. New records get their group by themselves when the plugin settings say so. Confirm with the user first.',
    'send',
    {
      type: z.enum(LEVEL_TYPES).describe(L('Record type in Current RMS')),
      record_id: z.string().max(40).describe(L('Record id in Current RMS (from currentrms_discussions)')),
      group: z.boolean().describe(L('true = create the group, false = stop managing it')),
    },
    { openWorldHint: true },
    async (a) => app.plugins.currentrms.setObjectGroup(a.type, a.record_id, a.group),
  )

  tool(
    'rentman_projects',
    'Rentman projects',
    'List the current and upcoming Rentman projects (or the ones matching a search) with their WhatsApp groups: state, structure, crew planned and confirmed, crew without a phone number.',
    'read',
    { search: z.string().max(200).optional().describe(L('Filter by project name, number or id')) },
    { readOnlyHint: true },
    async (a) => {
      const pl = app.plugins.rentman
      if (!pl.configured()) throw new AppError('RM_NOT_CONFIGURED', 'Connect Rentman first (API token)', 409)
      return pl.projects(a.search)
    },
  )

  tool(
    'rentman_project_group',
    'WhatsApp groups of a Rentman project',
    'Create the WhatsApp groups of a Rentman project (structure from the plugin settings: one group, or a Community with a group per subproject or per department) with the crew that accepted the invitation, or stop managing them (the groups stay on WhatsApp). WhatsOps then keeps the crew in line with the planning and posts the project card and its updates. Confirm with the user first.',
    'send',
    { project_id: z.string().max(20).describe(L('Rentman project id (from rentman_projects)')), group: z.boolean().describe(L('true = create the groups, false = stop managing them')) },
    { openWorldHint: true },
    async (a) => app.plugins.rentman.setGroup(a.project_id, a.group),
  )

  tool(
    'currentrms_users',
    'Current RMS users',
    'List the Current RMS users with their WhatsApp number (confirmed through their invite link, or from the contacts custom field), the records they own and their access to WhatsOps.',
    'read',
    {},
    { readOnlyHint: true },
    async () => {
      const pl = app.plugins.currentrms
      if (!pl.configured()) throw new AppError('CRMS_NOT_CONFIGURED', 'Connect Current RMS first (subdomain and API key)', 409)
      return pl.users()
    },
  )

  tool(
    'currentrms_user_invite',
    'Invite a Current RMS user',
    'Create the personal link (valid 14 days) where a Current RMS user registers their WhatsApp number with a code sent on WhatsApp. They then become admin of the groups of the records they own. Give the link only to that user: a new link cancels the previous one.',
    'send',
    { user_id: z.string().describe(L('Current RMS user id (from currentrms_users)')) },
    { openWorldHint: false },
    async (a) => app.plugins.currentrms.invite(a.user_id, origin),
  )

  tool(
    'whatsops_feedback',
    'Send feedback about WhatsOps',
    'Send feedback about WhatsOps itself (a bug, an idea, anything else) to its developers. It opens a PUBLIC issue in the GitHub repository emrgim/WhatsOps, signed only with this installation code: never put phone numbers, names, message contents or keys in it. Show the text to the user and get their OK before sending.',
    'read',
    {
      kind: z.enum(['bug', 'idea', 'other']).describe(L('bug = something does not work, idea = a request or an improvement, other = anything else')),
      title: z.string().min(3).max(120).describe(L('Short title (3–120 characters)')),
      message: z.string().min(5).max(8000).describe(L('What happened or what you would like, in detail')),
      include_diagnostics: z.boolean().optional().describe(L('Attach technical info: WhatsOps version, operating system, database type, how many numbers are linked (no phone numbers, no messages). Default true.')),
    },
    { openWorldHint: true },
    async (a) => {
      const r = await app.reports.sendFeedback({ kind: a.kind, title: a.title, message: a.message, diagnostics: a.include_diagnostics ?? true }, 'mcp')
      return { issue: r.number, url: r.url, installation: app.reports.code }
    },
  )

  tool(
    'whatsapp_list_chats',
    'List chats',
    'List recent chats (most recent first) with the last message preview, unread count and labels.',
    'read',
    {
      account,
      limit: z.number().int().min(1).max(200).optional().describe(L('Max chats (default 30)')),
      offset: z.number().int().min(0).optional().describe(L('Skip this many chats (paging)')),
      unread_only: z.boolean().optional().describe(L('Only chats with unread messages')),
      query: z.string().optional().describe(L('Filter by chat name')),
      type: z.enum(['all', 'groups', 'direct']).optional().describe(L('Chat type: all, groups or direct')),
      label: z.string().optional().describe(L('Only chats with this label (name or id, see whatsapp_list_labels)')),
    },
    { readOnlyHint: true },
    async (a) => app.svc.listChats(acc(a.account), { limit: a.limit, offset: a.offset, unreadOnly: a.unread_only, query: a.query, type: a.type, label: a.label }),
  )

  tool(
    'whatsapp_list_labels',
    'List labels',
    'WhatsApp labels of the number (WhatsApp Business labels such as New customer or Paid; on regular WhatsApp the chat lists) with how many chats and messages carry each. With label (name or id): the chats and the messages that carry it.',
    'read',
    {
      account,
      label: z.string().optional().describe(L('A label (name or id): its chats and messages')),
    },
    { readOnlyHint: true },
    async (a) => app.svc.labels(acc(a.account), a.label),
  )

  tool(
    'whatsapp_label_chat',
    'Label a chat',
    'Put WhatsApp Business labels on a chat, or one of its messages, or take them off (labels by name or id, see whatsapp_list_labels). To change a label, remove the old one and add the new one in the same call. The phone and WhatsApp Web show the change too.',
    'send',
    {
      chat: z.string().describe(L('Phone number (+971…), JID or exact chat/contact name')),
      add: z.array(z.string()).optional().describe(L('Labels to put on (name or id)')),
      remove: z.array(z.string()).optional().describe(L('Labels to take off (name or id)')),
      message_id: z.string().optional().describe(L('A message of the chat to label instead of the whole chat')),
      account,
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async (a) => app.svc.labelChat(acc(a.account), { chat: a.chat, add: a.add, remove: a.remove, messageId: a.message_id }),
  )

  tool(
    'whatsapp_get_messages',
    'Read chat messages',
    'Get messages of one chat in chronological order (oldest → newest). Use before/after (ISO date) to page. Voice messages (type audioMessage, with seconds) carry their transcript when it is ready; when transcript is null, call whatsapp_transcribe_voice to get what was said.',
    'read',
    {
      chat: z.string().describe(L('Phone number (+971…), JID or exact chat/contact name')),
      account,
      limit: z.number().int().min(1).max(500).optional().describe(L('Max messages (default 30)')),
      before: z.string().optional().describe(L('Only messages before this ISO timestamp')),
      after: z.string().optional().describe(L('Only messages after this ISO timestamp')),
    },
    { readOnlyHint: true },
    async (a) => app.svc.getMessages(acc(a.account), a.chat, { limit: a.limit, before: a.before, after: a.after }),
  )

  tool(
    'whatsapp_search_messages',
    'Search messages',
    'Full-text search across stored WhatsApp messages (newest first), including what was said in transcribed voice messages.',
    'read',
    {
      query: z.string().min(1).describe(L('Text to search for')),
      chat: z.string().optional().describe(L('Restrict to one chat (number, JID or name)')),
      since: z.string().optional().describe(L('ISO date lower bound')),
      limit: z.number().int().min(1).max(200).optional().describe(L('Max results (default 30)')),
      account,
    },
    { readOnlyHint: true },
    async (a) => app.svc.searchMessages(acc(a.account), a.query, { chat: a.chat, since: a.since, limit: a.limit }),
  )

  tool(
    'whatsapp_find_contact',
    'Find contact',
    'Find contacts, chats and groups by name or (partial) phone number. Returns JIDs and phone numbers to use with other tools.',
    'read',
    { query: z.string().min(1).describe(L('Name or phone number')), limit: z.number().int().min(1).max(100).optional().describe(L('Max results (default 20)')), account },
    { readOnlyHint: true },
    async (a) => app.svc.findContacts(acc(a.account), a.query, a.limit ?? 20),
  )

  tool(
    'whatsapp_check_number',
    'Check number on WhatsApp',
    'Check whether a phone number has WhatsApp.',
    'read',
    { phone: z.string().describe(L('Phone number in international format')), account },
    { readOnlyHint: true, openWorldHint: true },
    async (a) => acc(a.account).checkNumber(a.phone),
  )

  tool(
    'whatsapp_save_contact',
    'Save a contact',
    'Save or update a person in the owner\'s WhatsApp address book so the name syncs to linked devices and, when the phone allows it, to the phone address book. Pass a phone number (E.164, with or without +) or a JID and the full name. remove: true takes the contact out of the address book. The result says whether the number is on WhatsApp. Confirm with the user first.',
    'send',
    {
      phone: z.string().describe(L('Phone number (E.164, with or without +) or a JID')),
      name: z.string().min(1).max(256).optional().describe(L('Full name to save in the address book')),
      first_name: z.string().min(1).max(256).optional().describe(L('First name (default: the first word of the full name)')),
      remove: z.boolean().optional().describe(L('Remove this contact from the address book')),
      account,
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async (a) => app.svc.saveContact(acc(a.account), { phone: a.phone, name: a.name, firstName: a.first_name, remove: a.remove }),
  )

  tool(
    'whatsapp_list_groups',
    'List groups',
    'List the WhatsApp groups this number participates in.',
    'read',
    { query: z.string().optional().describe(L('Filter by group name')), refresh: z.boolean().optional().describe(L('Re-fetch from WhatsApp first')), account },
    { readOnlyHint: true },
    async (a) => app.svc.listGroups(acc(a.account), { query: a.query, refresh: a.refresh }),
  )

  tool(
    'whatsapp_get_group',
    'Group details',
    'Group metadata with participants (names, phone numbers, admins).',
    'read',
    { group: z.string().describe(L('Group JID (…@g.us) or exact group name')), account },
    { readOnlyHint: true },
    async (a) => app.svc.getGroup(acc(a.account), a.group),
  )

  tool(
    'whatsapp_create_group',
    'Create group',
    'Create a new WhatsApp group as the owner, with a name and, optionally, people to add (phone numbers, JIDs or exact contact names). People whose privacy blocks being added get the invite link in a private message. Group creation is rate-limited to avoid WhatsApp bans. Confirm the name and the people with the user first.',
    'send',
    {
      subject: z.string().min(1).max(100).describe(L('Group name (1–100 characters)')),
      participants: z.array(z.string()).optional().describe(L('People to add: phone numbers, JIDs or exact contact names')),
      description: z.string().max(2000).optional().describe(L('Group description')),
      account,
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (a) => app.svc.createGroup(acc(a.account), { subject: a.subject, participants: a.participants, description: a.description }),
  )

  tool(
    'whatsapp_group_participants',
    'Add or remove group members',
    'Add or remove people in a WhatsApp group, and make them admins (promote) or remove admin (demote). The number must be an admin of the group. People whose privacy blocks being added get the invite link in a private message. Confirm with the user first.',
    'send',
    {
      group: z.string().describe(L('Group JID (…@g.us) or exact group name')),
      add: z.array(z.string()).optional().describe(L('People to add (phone numbers, JIDs or names)')),
      remove: z.array(z.string()).optional().describe(L('People to remove (phone numbers, JIDs or names)')),
      promote: z.array(z.string()).optional().describe(L('People to make admin (phone numbers, JIDs or names)')),
      demote: z.array(z.string()).optional().describe(L('Admins to remove admin from (phone numbers, JIDs or names)')),
      account,
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (a) => app.svc.updateGroupParticipants(acc(a.account), { group: a.group, add: a.add, remove: a.remove, promote: a.promote, demote: a.demote }),
  )

  tool(
    'whatsapp_group_settings',
    'Change group settings',
    'Change a WhatsApp group: its name, its description, and who can do what — who can send messages (only admins or everyone), who can edit the group info, and whether people joining via the invite link need admin approval, or members can only be added by admins. The number must be an admin. Confirm with the user first.',
    'send',
    {
      group: z.string().describe(L('Group JID (…@g.us) or exact group name')),
      subject: z.string().min(1).max(100).optional().describe(L('New group name (1–100 characters)')),
      description: z.string().max(2000).optional().describe(L('New group description (empty string clears it)')),
      announce: z.boolean().optional().describe(L('true = only admins can send messages, false = everyone can')),
      locked: z.boolean().optional().describe(L('true = only admins can edit the group info, false = everyone can')),
      join_approval: z.boolean().optional().describe(L('true = people joining via the invite link need admin approval')),
      member_add_mode: z.enum(['admins', 'everyone']).optional().describe(L('Who can add members: admins or everyone')),
      account,
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (a) =>
      app.svc.updateGroupSettings(acc(a.account), {
        group: a.group,
        subject: a.subject,
        description: a.description,
        announce: a.announce,
        locked: a.locked,
        joinApproval: a.join_approval,
        memberAddMode: a.member_add_mode,
      }),
  )

  tool(
    'whatsapp_group_photo',
    'Change group photo',
    'Set or remove a WhatsApp group\'s profile photo (an http(s) image URL, a data: URL or base64). The number must be an admin of the group. Confirm with the user first.',
    'send',
    {
      group: z.string().describe(L('Group JID (…@g.us) or exact group name')),
      photo: z.string().optional().describe(L('New group photo: http(s) image URL, data: URL or base64')),
      remove: z.boolean().optional().describe(L('Remove the group photo')),
      account,
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async (a) => {
      const ac = acc(a.account)
      if (a.remove) return app.svc.updateGroupPhoto(ac, { group: a.group, photo: null })
      if (!a.photo) throw new AppError('GROUP_PHOTO_EMPTY', 'Nothing to change: give a photo or remove it', 400)
      const photo = /^https?:\/\//i.test(a.photo) ? (await app.svc.fetchMedia(a.photo)).buf : Buffer.from(a.photo.replace(/^data:[^;]+;base64,/, ''), 'base64')
      return app.svc.updateGroupPhoto(ac, { group: a.group, photo })
    },
  )

  tool(
    'whatsapp_group_invite',
    'Group invite link',
    'Get the invite link of a WhatsApp group, or revoke it (revoke makes a new link and kills the old one). The number must be an admin of the group.',
    'send',
    {
      group: z.string().describe(L('Group JID (…@g.us) or exact group name')),
      revoke: z.boolean().optional().describe(L('true = revoke the current link and create a new one')),
      account,
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    async (a) => app.svc.groupInvite(acc(a.account), { group: a.group, revoke: a.revoke }),
  )

  tool(
    'whatsapp_join_group',
    'Join a group by invite',
    'Join a WhatsApp group from its invite link or code. If the group needs admin approval, this sends a join request instead.',
    'send',
    {
      invite: z.string().min(1).describe(L('Invite link (https://chat.whatsapp.com/…) or just its code')),
      account,
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (a) => app.svc.joinGroup(acc(a.account), { invite: a.invite }),
  )

  tool(
    'whatsapp_leave_group',
    'Leave group',
    'Leave a WhatsApp group. The group stays for everyone else.',
    'send',
    {
      group: z.string().describe(L('Group JID (…@g.us) or exact group name')),
      account,
    },
    { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async (a) => app.svc.leaveGroup(acc(a.account), { group: a.group }),
  )

  tool(
    'whatsapp_send_text',
    'Send text message',
    'Send a WhatsApp text message as the owner. Confirm recipient and text with the user first.',
    'send',
    {
      to: z.string().describe(L('Phone number (+971…), JID, group JID or exact chat name')),
      text: z.string().min(1).max(65000).describe(L('Message text')),
      reply_to: z.string().optional().describe(L('Message id to quote')),
      mentions: z.array(z.string()).optional().describe(L('Phone numbers/JIDs to @mention (groups)')),
      idempotency_key: z.string().optional().describe(L('Same key = sent at most once')),
      account,
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (a) => app.svc.sendText(acc(a.account), { to: a.to, text: a.text, replyTo: a.reply_to, mentions: a.mentions, idempotencyKey: a.idempotency_key }),
  )

  tool(
    'whatsapp_send_poll',
    'Send a poll',
    'Send a native WhatsApp poll as the owner. The question is 1–255 characters. options are 2 to 12 different choices, each 1–100 characters. selectable_count is how many a person may pick (default 1; 0 means any number). Confirm the chat, the question and the options with the user first.',
    'send',
    {
      chat: z.string().describe(L('Phone number (+971…), JID, group JID or exact chat name')),
      question: z.string().min(1).max(255).describe(L('The question people vote on (1–255 characters)')),
      options: z.array(z.string().min(1).max(100)).min(2).max(12).describe(L('The choices, 2 to 12, each 1–100 characters and all different')),
      selectable_count: z.number().int().min(0).max(12).optional().describe(L('How many options one person may pick (default 1). 0 means any number.')),
      account,
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (a) => app.svc.sendPoll(acc(a.account), { chat: a.chat, question: a.question, options: a.options, selectableCount: a.selectable_count }),
  )

  tool(
    'whatsapp_send_media',
    'Send media',
    'Send an image, video, audio/voice note, document or sticker from a public URL or base64.',
    'send',
    {
      to: z.string().describe(L('Recipient: phone number, JID or exact chat name')),
      type: z.enum(['image', 'video', 'audio', 'document', 'sticker']).describe(L('Media type')),
      url: z.string().optional().describe(L('http(s) URL of the file')),
      base64: z.string().optional().describe(L('File content as base64 (or data: URL)')),
      mimetype: z.string().optional().describe(L('MIME type, e.g. image/jpeg')),
      file_name: z.string().optional().describe(L('File name (documents)')),
      caption: z.string().optional().describe(L('Caption')),
      ptt: z.boolean().optional().describe(L('Send audio as a voice note')),
      reply_to: z.string().optional().describe(L('Message id to quote')),
      idempotency_key: z.string().optional().describe(L('Same key = sent at most once')),
      account,
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (a) =>
      app.svc.sendMedia(acc(a.account), {
        to: a.to,
        type: a.type,
        url: a.url,
        base64: a.base64,
        mimetype: a.mimetype,
        fileName: a.file_name,
        caption: a.caption,
        ptt: a.ptt,
        replyTo: a.reply_to,
        idempotencyKey: a.idempotency_key,
      }),
  )

  tool(
    'whatsapp_post_status',
    'Post status',
    'Post a WhatsApp status (story: text, image or video, gone after 24 hours) that ONLY the people in audience can see, whatever the status privacy set on the phone. Image/video from a public URL or base64.',
    'send',
    {
      audience: z.array(z.string()).min(1).describe(L('Who may see it: phone numbers, JIDs or exact contact names')),
      type: z.enum(['text', 'image', 'video']).describe(L('Status type')),
      text: z.string().optional().describe(L('Text of a text status')),
      url: z.string().optional().describe(L('http(s) URL of the file')),
      base64: z.string().optional().describe(L('File content as base64 (or data: URL)')),
      mimetype: z.string().optional().describe(L('MIME type, e.g. image/jpeg')),
      caption: z.string().optional().describe(L('Caption')),
      account,
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (a) => app.svc.postStatus(acc(a.account), { audience: a.audience, type: a.type, text: a.text, url: a.url, base64: a.base64, mimetype: a.mimetype, caption: a.caption }),
  )

  tool(
    'whatsapp_status_views',
    'Who saw and liked my statuses',
    'My WhatsApp statuses (stories) and who saw and liked them: for each status who opened it and when, who liked it (likedBy: the contact and the emoji), the replies it got (an emoji or a text sent from the status) and who of its audience did not open it yet; people = who saw and liked how many of the statuses listed (the whole story). Default: the statuses still visible (last 24 hours). Views and likes are known for statuses posted since WhatsOps keeps them; the phone shows them too.',
    'read',
    {
      status_id: z.string().optional().describe(L('One status only (id from whatsapp_post_status or from this list)')),
      since: z.string().optional().describe(L('Statuses posted since this ISO date (default: the last 24 hours)')),
      account,
    },
    { readOnlyHint: true },
    async (a) => app.svc.statusViews(acc(a.account), { statusId: a.status_id, since: a.since }),
  )

  tool(
    'whatsapp_send_location',
    'Send location',
    'Send a location pin.',
    'send',
    {
      to: z.string().describe(L('Recipient: phone number, JID or exact chat name')),
      latitude: z.number().describe(L('Latitude')),
      longitude: z.number().describe(L('Longitude')),
      name: z.string().optional().describe(L('Place name')),
      address: z.string().optional().describe(L('Address')),
      account,
    },
    { readOnlyHint: false, openWorldHint: true },
    async (a) => app.svc.sendLocation(acc(a.account), a),
  )

  tool(
    'whatsapp_set_disappearing',
    'Set disappearing messages',
    'Set the disappearing-messages duration for a chat (this posts a system notice in that chat) and/or the account default for new chats. 0 = off, 86400 = 24 hours, 604800 = 7 days, 7776000 = 90 days. Confirm with the user first.',
    'send',
    {
      chat: z.string().optional().describe(L('Chat: phone number, JID or exact chat name')),
      seconds: z.number().int().min(0).describe(L('Duration in seconds: 0 = off, 86400 = 24 hours, 604800 = 7 days, 7776000 = 90 days')),
      account_default: z.boolean().optional().describe(L('If true, set the account default for new chats (can be combined with chat)')),
      account,
    },
    { readOnlyHint: false, openWorldHint: true },
    async (a) => app.svc.setDisappearing(acc(a.account), { chat: a.chat, seconds: a.seconds, accountDefault: a.account_default }),
  )

  tool(
    'whatsapp_react',
    'React to message',
    'React to a message with an emoji (empty emoji removes the reaction).',
    'send',
    { chat: chatArg, message_id: z.string().describe(L('Message id')), emoji: z.string().describe(L('e.g. 👍 — empty string removes')), account },
    { readOnlyHint: false, openWorldHint: true },
    async (a) => app.svc.react(acc(a.account), { chat: a.chat, messageId: a.message_id, emoji: a.emoji }),
  )

  tool(
    'whatsapp_mark_read',
    'Mark as read',
    'Mark a chat (or specific messages) as read — sends blue ticks.',
    'send',
    { chat: chatArg, message_ids: z.array(z.string()).optional().describe(L('Message ids (default: latest received)')), account },
    { readOnlyHint: false, idempotentHint: true },
    async (a) => app.svc.markRead(acc(a.account), { chat: a.chat, messageIds: a.message_ids }),
  )

  tool(
    'whatsapp_edit_message',
    'Edit message',
    'Edit the text of a message previously sent by this number.',
    'send',
    { chat: chatArg, message_id: z.string().describe(L('Message id')), text: z.string().min(1).describe(L('New text')), account },
    { readOnlyHint: false, openWorldHint: true },
    async (a) => app.svc.editMessage(acc(a.account), { chat: a.chat, messageId: a.message_id, text: a.text }),
  )

  tool(
    'whatsapp_delete_message',
    'Delete message for everyone',
    'Delete (revoke) a message for everyone.',
    'send',
    { chat: chatArg, message_id: z.string().describe(L('Message id')), account },
    { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    async (a) => app.svc.deleteMessage(acc(a.account), { chat: a.chat, messageId: a.message_id }),
  )

  tool(
    'whatsapp_pin_message',
    'Pin or unpin a message',
    'Pin or unpin a WhatsApp message in a chat or a group. A pin lasts 24 hours, 7 days or 30 days. In a group the number must be an admin. Pass text instead of message_id to send that text and pin it. Confirm with the user first.',
    'send',
    {
      chat: chatArg,
      message_id: z.string().min(1).optional().describe(L('Message id of the message to pin or unpin')),
      text: z.string().min(1).max(65000).optional().describe(L('Text to send and then pin, instead of message_id')),
      action: z.enum(['pin', 'unpin']).describe(L('pin or unpin')),
      duration: z.enum(['24h', '7d', '30d']).optional().describe(L('How long the pin lasts: 24h, 7d or 30d (required when pinning)')),
      account,
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    async (a) =>
      app.svc.pinMessage(acc(a.account), {
        chat: a.chat,
        messageId: a.message_id,
        text: a.text,
        pin: a.action === 'pin',
        duration: a.duration,
      }),
  )

  tool(
    'whatsapp_download_media',
    'Download media',
    'Get the media of a message: returns a temporary download link (1 h) and, for small images, the image itself. For a voice or audio message it also returns what was said (transcript) and, with include_audio, the audio itself.',
    'read',
    {
      message_id: z.string().describe(L('Message id')),
      chat: z.string().optional().describe(L('Chat: phone number, JID or exact chat name')),
      include_audio: z.boolean().optional().describe(L('For voice / audio messages: also return the audio itself (only for clients that can play or process audio; default false)')),
      account,
    },
    { readOnlyHint: true },
    async (a) => {
      const ac = acc(a.account)
      const m = await app.svc.downloadMedia(ac, a.chat, a.message_id)
      const row = a.chat ? await ac.store.loadRow(await app.svc.resolveChat(ac, a.chat), a.message_id) : await ac.store.loadById(a.message_id)
      const link = `${origin}/media/${app.svc.signMediaToken(ac.id, row?.chat_jid ?? '', a.message_id)}`
      const info: Record<string, unknown> = { fileName: m.fileName, mimetype: m.mimetype, bytes: m.buf.length, url: link, expiresIn: '1h' }
      if (row?.type === 'audioMessage') {
        // an agent that cannot hear still gets what was said
        try {
          const t = await app.voice.transcribe(ac, row.chat_jid, row.id)
          Object.assign(info, { transcript: t.text, language: t.language, seconds: t.seconds })
        } catch (e) {
          info.transcript = null
          info.transcriptError = e instanceof AppError ? localizeError(e, lang) : String((e as Error)?.message ?? e)
        }
      }
      const content: ToolResult['content'] = [{ type: 'text', text: JSON.stringify(info, null, 2) }]
      if (m.mimetype.startsWith('image/') && m.buf.length < 1_500_000) content.push({ type: 'image', data: m.buf.toString('base64'), mimeType: m.mimetype })
      if (a.include_audio && m.mimetype.startsWith('audio/') && m.buf.length < 8_000_000) content.push({ type: 'audio', data: m.buf.toString('base64'), mimeType: m.mimetype })
      return { content }
    },
  )

  tool(
    'whatsapp_transcribe_voice',
    'Listen to a voice message',
    'Transcribe a WhatsApp voice or audio message (type audioMessage) to text, so you know what was said. Returns the transcript, the language and the length in seconds. Transcripts are kept: asking again is instant. Use force to transcribe again.',
    'read',
    {
      message_id: z.string().describe(L('Message id')),
      chat: z.string().optional().describe(L('Chat: phone number, JID or exact chat name')),
      force: z.boolean().optional().describe(L('Transcribe again even if a transcript is already stored')),
      account,
    },
    { readOnlyHint: true, openWorldHint: true },
    async (a) => {
      const t = await app.voice.transcribe(acc(a.account), a.chat, a.message_id, { force: a.force })
      return { messageId: t.id, chat: t.chat, transcript: t.text, language: t.language, seconds: t.seconds, engine: t.engine, cached: t.cached }
    },
  )

  return server
}

/** Stateless Streamable HTTP endpoint (POST /mcp and POST /). */
export async function handleMcpRequest(app: App, req: FastifyRequest, reply: FastifyReply, path: string): Promise<unknown> {
  const lang = reqLang(req)
  const p = await authenticate(app, req, false)
  if (!p) {
    return reply
      .code(401)
      .header('www-authenticate', app.oauth.wwwAuthenticate(req, path))
      .header('access-control-expose-headers', 'WWW-Authenticate')
      .header('cache-control', 'no-store')
      .send({ jsonrpc: '2.0', error: { code: -32001, message: tr(lang, 'Unauthorized: sign in with OAuth or send Authorization: Bearer <API key>') }, id: null })
  }
  if (req.method !== 'POST') {
    return reply.code(405).header('allow', 'POST').send({ jsonrpc: '2.0', error: { code: -32000, message: tr(lang, 'Method not allowed (stateless server: use POST)') }, id: null })
  }
  const origin = publicOrigin(req, app.settings.get().publicUrl)
  const server = buildMcpServer(app, p, origin, lang)
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  try {
    await server.connect(transport)
    const headers = new Headers()
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || k === 'content-length' || k === 'transfer-encoding') continue
      headers.set(k, Array.isArray(v) ? v.join(', ') : String(v))
    }
    // be lenient with clients that send only one of the two required Accept types
    headers.set('accept', 'application/json, text/event-stream')
    headers.set('content-type', 'application/json')
    const request = new Request(`${origin}${req.url}`, { method: 'POST', headers, body: JSON.stringify(req.body ?? {}) })
    const res = await transport.handleRequest(request, { parsedBody: req.body })
    reply.code(res.status)
    res.headers.forEach((v, k) => {
      if (k !== 'content-length') reply.header(k, v)
    })
    return reply.send(await res.text())
  } finally {
    void transport.close().catch(() => undefined)
    void server.close().catch(() => undefined)
  }
}
