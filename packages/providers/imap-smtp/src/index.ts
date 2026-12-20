import { ImapFlow } from 'imapflow';
import type { FetchMessageObject, ListResponse, MessageStructureObject, SearchObject, StatusObject } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer from 'nodemailer';
import type { TransportOptions } from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';
import { UNKNOWN_COUNT } from '@mcp-ecc/core';
import type {
  AccountCredentials,
  IMailProvider,
  ICalendarProvider,
  IContactsProvider,
  EmailMessage,
  MailFolder,
  CalendarEvent,
  Calendar,
  Contact,
  EmailAddress,
  ListMessagesOptions,
  ListFoldersOptions,
  GetMessageOptions,
  SearchOptions,
  SendMessageInput,
} from '@mcp-ecc/core';
import {
  clampMaxBodyChars,
  clampSnippetLength,
  extractEnvelopeAddresses,
  extractMailparserAddresses,
  findSnippetPart,
  formatMessageId,
  hasAttachmentsInStructure,
  htmlToPlainText,
  makeSnippet,
  parseIsoDateFilter,
  parseMessageRef,
} from './helpers.js';

export {
  DEFAULT_MAX_BODY_CHARS,
  DEFAULT_SNIPPET_LENGTH,
  MAX_SNIPPET_LENGTH,
  clampMaxBodyChars,
  clampSnippetLength,
  decodeHtmlEntities,
  extractEnvelopeAddresses,
  extractMailparserAddresses,
  findSnippetPart,
  formatMessageId,
  hasAttachmentsInStructure,
  htmlToPlainText,
  makeSnippet,
  parseIsoDateFilter,
  parseMessageRef,
} from './helpers.js';

/** Result of measuring one folder's unread count. `unread` is absent when the measurement failed. */
interface FolderUnreadMeasurement {
  unread?: number;
  total?: number;
  error?: string;
}

/** Read up to `maxBytes` from a Node Readable stream into a UTF-8 string. */
async function readStreamCapped(stream: NodeJS.ReadableStream, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of stream) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = maxBytes - total;
    if (remaining <= 0) break;
    if (buf.length > remaining) {
      chunks.push(buf.subarray(0, remaining));
      total += remaining;
      break;
    }
    chunks.push(buf);
    total += buf.length;
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

function toTimestampMs(value: Date | string | number | undefined): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (value instanceof Date && Number.isFinite(value.getTime())) return value.getTime();
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}

export class ImapSmtpProvider implements IMailProvider, ICalendarProvider, IContactsProvider {
  private imapConfig: ConstructorParameters<typeof ImapFlow>[0];
  private smtpConfig: TransportOptions;

  /** Shared IMAP connection: connected lazily, reused across calls, dropped on error/idle. */
  private imapClient: ImapFlow | null = null;
  private pendingConnect: Promise<ImapFlow> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** Short-lived cache of LIST metadata (folders rarely change; counts are never cached). */
  private folderListCache: { at: number; boxes: ListResponse[] } | null = null;

  /** Mailbox login name. Resolved from config, never assumed to be the account id. */
  private readonly authUser: string;
  /** Address used as the From on outbound mail. */
  private readonly mailboxAddress: string;
  /** Optional display name applied to the From address. */
  private readonly senderName: string;

  /** How long a cached mailbox list may be reused. */
  private static readonly FOLDER_LIST_TTL_MS = 30_000;
  /** Close the shared connection after this long without a call. */
  private static readonly IDLE_CLOSE_MS = 5 * 60_000;
  /** Folders whose STATUS is fetched in parallel when the server has no LIST-STATUS. */
  private static readonly COUNT_CONCURRENCY = 5;
  /** Wall-clock budget for the whole per-folder count pass. */
  private static readonly COUNT_BUDGET_MS = 20_000;
  /** Max bytes downloaded per text/html part when extracting a list snippet. */
  private static readonly HTML_SNIPPET_MAX_BYTES = 131_072;
  /** Batch size when fetching INTERNALDATE for time-range filtering. */
  private static readonly DATE_FILTER_BATCH_SIZE = 500;

  constructor(private accountId: string, private credentials: AccountCredentials) {
    const config = credentials.config || {};
    const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

    // The mailbox login is not necessarily the internal account id. Accounts created
    // through the web UI get a random UUID as their id, which no mail server accepts
    // as a username. Resolution order: an explicitly configured username, then the
    // mailbox address, then the account id — accounts created by the CLI use the
    // email address as their id, so that last fallback keeps them working.
    this.authUser = str(config.username) || str(config.email) || accountId;
    this.mailboxAddress = str(config.email) || accountId;
    this.senderName = str(config.displayName);

    this.imapConfig = {
      host: config.imapHost || 'imap.gmail.com',
      port: config.imapPort || 993,
      secure: config.imapTls !== false,
      auth: {
        user: this.authUser,
        pass: credentials.appPassword || '',
      },
      logger: false,
      // Explicit, tight bounds. ImapFlow's defaults would let a single MCP tool call wait 90s
      // for a transport and 5 minutes for socket silence.
      connectionTimeout: 20_000,
      greetingTimeout: 10_000,
      socketTimeout: 60_000,
      // This provider only issues request/response commands, so auto-IDLE would merely add an
      // enter+break round-trip around every burst of calls.
      disableAutoIdle: true,
    };

    this.smtpConfig = {
      host: config.smtpHost || 'smtp.gmail.com',
      port: config.smtpPort || 465,
      secure: config.smtpSecure !== false,
      auth: {
        user: this.authUser,
        pass: credentials.appPassword || '',
      },
      tls: { rejectUnauthorized: false },
    } as TransportOptions;
  }

  /**
   * The sender identity for outbound mail. Never the internal account id: an account
   * with no resolvable address fails loudly here rather than emitting a UUID as From.
   */
  private senderFrom(): { name?: string; address: string } {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(this.mailboxAddress)) {
      throw new Error(
        `Cannot send from this account: no valid mailbox email address is configured for '${this.accountId}'. ` +
          'Set the account email (or a username) in the account settings.',
      );
    }
    return this.senderName
      ? { name: this.senderName, address: this.mailboxAddress }
      : { address: this.mailboxAddress };
  }

  /**
   * Returns the shared connection, connecting only when there is none (or the last one died).
   */
  private async getClient(): Promise<ImapFlow> {
    if (this.imapClient && this.imapClient.usable && this.imapClient.authenticated) {
      this.touchIdleTimer();
      return this.imapClient;
    }
    if (this.pendingConnect) return this.pendingConnect;

    this.pendingConnect = (async () => {
      const client = new ImapFlow(this.imapConfig);
      client.on('error', (err: Error) => {
        if (this.imapClient === client) this.imapClient = null;
        console.warn(`IMAP connection error for ${this.accountId}: ${err?.message || String(err)}`);
      });
      client.on('close', () => {
        if (this.imapClient === client) this.imapClient = null;
      });
      await client.connect();
      this.imapClient = client;
      this.touchIdleTimer();
      return client;
    })();

    try {
      return await this.pendingConnect;
    } finally {
      this.pendingConnect = null;
    }
  }

  /** Runs `fn` against the shared connection, reconnecting first if it is not usable. */
  private async withClient<T>(fn: (client: ImapFlow) => Promise<T>): Promise<T> {
    const client = await this.getClient();
    try {
      const result = await fn(client);
      this.touchIdleTimer();
      return result;
    } catch (err) {
      if (!client.usable) await this.close();
      throw err;
    }
  }

  /**
   * Runs `fn` with `path` selected. Resolves logical folder aliases (e.g. `Sent` -> `INBOX.Sent`
   * or `[Gmail]/Sent Mail`) via cached LIST metadata when needed.
   */
  private async withMailbox<T>(
    folderId: string,
    fn: (client: ImapFlow, resolvedPath: string) => Promise<T>
  ): Promise<T> {
    return this.withClient(async client => {
      const resolvedPath = await this.resolveFolderPath(client, folderId);
      const lock = await client.getMailboxLock(resolvedPath);
      try {
        return await fn(client, resolvedPath);
      } finally {
        lock.release();
      }
    });
  }

  /**
   * Resolve a caller-provided folder id/name to the server's actual mailbox path.
   * Exact path match wins; otherwise falls back to case-insensitive path/name match
   * or RFC 6154 special-use match (e.g. "Sent" -> "\Sent").
   */
  private async resolveFolderPath(client: ImapFlow, folderId: string): Promise<string> {
    const trimmed = (folderId || 'INBOX').trim();
    if (!trimmed || trimmed.toUpperCase() === 'INBOX') return 'INBOX';

    let boxes: ListResponse[] = [];
    try {
      boxes = await this.listBoxes(client, false);
    } catch {
      return trimmed;
    }
    if (!boxes.length) return trimmed;

    // 1. Exact path match
    const exact = boxes.find(b => b.path === trimmed);
    if (exact) return exact.path;

    // 2. Case-insensitive path or display name match
    const lower = trimmed.toLowerCase();
    const byName = boxes.find(
      b => b.path.toLowerCase() === lower || (b.name || '').toLowerCase() === lower
    );
    if (byName) return byName.path;

    // 3. Special-use match for well-known folder aliases
    const aliasSpecialUse: Record<string, string> = {
      sent: '\\sent',
      drafts: '\\drafts',
      trash: '\\trash',
      spam: '\\junk',
      junk: '\\junk',
      archive: '\\archive',
    };
    const wantedSpecial = aliasSpecialUse[lower];
    if (wantedSpecial) {
      const bySpecial = boxes.find(b => b.specialUse?.toLowerCase() === wantedSpecial);
      if (bySpecial) return bySpecial.path;
      const byType = boxes.find(b => this.mapFolderType(b.name || b.path, b.specialUse) === (lower === 'junk' ? 'spam' : lower));
      if (byType) return byType.path;
    }

    return trimmed;
  }

  /** Locate the Sent mailbox path for IMAP APPEND. */
  private async findSentFolder(client: ImapFlow): Promise<string> {
    try {
      const boxes = await this.listBoxes(client, false);
      const special = boxes.find(b => b.specialUse?.toLowerCase() === '\\sent');
      if (special) return special.path;
      const byType = boxes.find(
        b => !this.isContainer(b) && this.mapFolderType(b.name || b.path, b.specialUse) === 'sent'
      );
      if (byType) return byType.path;
    } catch {
      // Fall back to standard folder name if LIST is unavailable.
    }
    return 'Sent';
  }

  /** Closes the shared connection. Safe to call at any time; the next call reconnects. */
  async close(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const client = this.imapClient;
    this.imapClient = null;
    if (!client) return;
    try {
      await client.logout();
    } catch {
      try {
        client.close();
      } catch {
        // Already gone.
      }
    }
  }

  /** Keeps the shared connection from living forever without traffic. */
  private touchIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const timer = setTimeout(() => {
      void this.close();
    }, ImapSmtpProvider.IDLE_CLOSE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    this.idleTimer = timer;
  }

  // --- IMailProvider ---

  async listFolders(options: ListFoldersOptions = {}): Promise<MailFolder[]> {
    const withCounts = options.withUnreadCounts !== false;

    return this.withClient(async client => {
      const boxes = await this.listBoxes(client, withCounts);
      const selected = options.folderId
        ? boxes.filter(box => this.matchesFolderFilter(box.path, box.name, options.folderId))
        : boxes;

      const statuses = withCounts
        ? await this.collectStatuses(client, selected)
        : new Map<string, FolderUnreadMeasurement>();

      return selected.map(box => this.toMailFolder(box, withCounts, statuses.get(box.path)));
    });
  }

  /** LIST metadata, cached briefly for cheap (count-free) listings. */
  private async listBoxes(client: ImapFlow, withCounts: boolean): Promise<ListResponse[]> {
    if (!withCounts) {
      const cached = this.folderListCache;
      if (cached && Date.now() - cached.at < ImapSmtpProvider.FOLDER_LIST_TTL_MS) {
        return cached.boxes;
      }
    }

    const useInlineStatus = withCounts && this.supportsListStatus(client);
    const boxes = await client.list(
      useInlineStatus ? { statusQuery: { unseen: true, messages: true } } : undefined
    );

    this.folderListCache = { at: Date.now(), boxes };
    return boxes;
  }

  private supportsListStatus(client: ImapFlow): boolean {
    const capabilities = client.capabilities;
    if (!capabilities) return false;
    if (capabilities.has('LIST-STATUS')) return true;
    const rev2Active =
      client.enabled?.has('IMAP4REV2') === true ||
      (capabilities.has('IMAP4rev2') && !capabilities.has('IMAP4rev1'));
    return Boolean(rev2Active);
  }

  private async collectStatuses(
    client: ImapFlow,
    boxes: ListResponse[]
  ): Promise<Map<string, FolderUnreadMeasurement>> {
    const results = new Map<string, FolderUnreadMeasurement>();
    const pending: ListResponse[] = [];

    for (const box of boxes) {
      if (this.isContainer(box)) {
        results.set(box.path, { unread: 0, total: 0 });
        continue;
      }

      const inline = box.status as (StatusObject & { error?: unknown }) | undefined;
      if (typeof inline?.unseen === 'number') {
        results.set(box.path, {
          unread: inline.unseen,
          total: typeof inline.messages === 'number' ? inline.messages : undefined,
        });
      } else {
        pending.push(box);
      }
    }

    if (!pending.length) return results;

    const deadline = Date.now() + ImapSmtpProvider.COUNT_BUDGET_MS;
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(ImapSmtpProvider.COUNT_CONCURRENCY, pending.length) },
      async () => {
        while (cursor < pending.length) {
          const box = pending[cursor++];
          if (Date.now() > deadline) {
            results.set(box.path, {
              error: `STATUS lookup skipped: ${ImapSmtpProvider.COUNT_BUDGET_MS}ms budget exhausted`,
            });
            continue;
          }
          try {
            const status = await client.status(box.path, { unseen: true, messages: true });
            if (!status) {
              results.set(box.path, { error: 'STATUS returned no data for this folder' });
              continue;
            }
            results.set(box.path, {
              unread: typeof status.unseen === 'number' ? status.unseen : undefined,
              total: typeof status.messages === 'number' ? status.messages : undefined,
            });
          } catch (err) {
            results.set(box.path, {
              error: `STATUS failed: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }
      }
    );
    await Promise.all(workers);

    return results;
  }

  private isContainer(box: ListResponse): boolean {
    return box.flags?.has('\\Noselect') === true || box.flags?.has('\\NonExistent') === true;
  }

  private matchesFolderFilter(path: string, name: string, folderId?: string): boolean {
    if (!folderId) return true;
    const wanted = folderId.trim().toLowerCase();
    return path.toLowerCase() === wanted || (name || '').toLowerCase() === wanted;
  }

  private toMailFolder(
    box: ListResponse,
    withCounts: boolean,
    status?: FolderUnreadMeasurement
  ): MailFolder {
    const name = box.name || box.path;
    const folder: MailFolder = {
      id: box.path,
      name,
      type: this.mapFolderType(name, box.specialUse),
      unreadCount: UNKNOWN_COUNT,
      totalCount: UNKNOWN_COUNT,
      createdAt: 0,
      updatedAt: 0,
    };

    if (!withCounts) return folder;

    if (status?.unread !== undefined) {
      folder.unreadCount = status.unread;
      if (status.total !== undefined) folder.totalCount = status.total;
      return folder;
    }

    folder.unreadCountError = status?.error || 'server did not report an UNSEEN count for this folder';
    return folder;
  }

  async listMessages(
    folderId: string,
    options: ListMessagesOptions = {}
  ): Promise<{ items: EmailMessage[]; nextCursor?: string; total?: number }> {
    const sinceFilter = options.since ? parseIsoDateFilter(options.since, 'since') : null;
    const beforeFilter = options.before ? parseIsoDateFilter(options.before, 'before') : null;
    const includeBody = options.includeBody === true;
    const snippetLength = clampSnippetLength(options.snippetLength);

    return this.withMailbox(folderId, async (client, resolvedFolder) => {
      const search: SearchObject = {};
      if (options.query) {
        const q = options.query.trim();
        if (q.toLowerCase() === 'is:unread') {
          search.seen = false;
        } else if (q.length > 0) {
          search.text = q;
        }
      }
      if (options.unreadOnly) {
        search.seen = false;
      }
      if (sinceFilter) {
        search.since = sinceFilter.imapDate;
      }
      if (beforeFilter) {
        search.before = beforeFilter.imapDate;
      }
      if (Object.keys(search).length === 0) {
        search.all = true;
      }

      const rawSearch = await client.search(search, { uid: true });
      let uids: number[] = Array.isArray(rawSearch) ? rawSearch : [];

      // When a time component was specified on `since` or `before`, refine the IMAP
      // date-level SEARCH results by exact INTERNALDATE before paginating.
      const needSinceTime = Boolean(sinceFilter && !sinceFilter.dateOnly);
      const needBeforeTime = Boolean(beforeFilter && !beforeFilter.dateOnly);
      if (uids.length > 0 && (needSinceTime || needBeforeTime)) {
        uids = await this.filterUidsByInternalDate(
          client,
          uids,
          needSinceTime ? sinceFilter!.ms : undefined,
          needBeforeTime ? beforeFilter!.ms : undefined
        );
      }

      const offset = options.cursor ? Number(options.cursor) : 0;
      const pageSize = options.limit || 50;
      const startIdx = Math.max(0, uids.length - offset - pageSize);
      const endIdx = Math.max(0, uids.length - offset);
      const sliced = uids.slice(startIdx, endIdx).reverse();

      const emailMessages: EmailMessage[] = [];
      if (sliced.length > 0) {
        if (includeBody) {
          for (const uid of sliced) {
            try {
              const fetched = await client.fetchOne(
                String(uid),
                { source: true, flags: true, internalDate: true },
                { uid: true }
              );
              if (!fetched || !fetched.source) continue;
              const parsed = await simpleParser(fetched.source, { skipHtmlToText: true });
              emailMessages.push(
                this.mapParsedMessage(
                  parsed,
                  formatMessageId(resolvedFolder, fetched.uid),
                  resolvedFolder,
                  fetched.flags,
                  { includeBody: true, snippetLength, internalDate: fetched.internalDate }
                )
              );
            } catch (err) {
              console.error(`Failed to parse message ${uid}:`, err);
            }
          }
        } else {
          const fetchedByUid = await this.fetchMetadataBatch(client, sliced);
          for (const uid of sliced) {
            const fetched = fetchedByUid.get(uid);
            if (!fetched) continue;
            try {
              if (fetched.envelope) {
                const snippet = await this.fetchSnippetForMessage(
                  client,
                  fetched.uid,
                  fetched.bodyStructure,
                  snippetLength
                );
                emailMessages.push(
                  this.mapEnvelopeMessage(fetched, resolvedFolder, snippet)
                );
              } else if (fetched.source) {
                const parsed = await simpleParser(fetched.source, { skipHtmlToText: true });
                emailMessages.push(
                  this.mapParsedMessage(
                    parsed,
                    formatMessageId(resolvedFolder, fetched.uid),
                    resolvedFolder,
                    fetched.flags,
                    { includeBody: false, snippetLength, internalDate: fetched.internalDate }
                  )
                );
              }
            } catch (err) {
              console.error(`Failed to build header summary for message ${uid}:`, err);
            }
          }
        }
      }

      return {
        items: emailMessages,
        nextCursor: offset + sliced.length < uids.length ? String(offset + sliced.length) : undefined,
        total: uids.length,
      };
    });
  }

  /** Filter UIDs by exact INTERNALDATE bounds in batches so pagination counts stay exact. */
  private async filterUidsByInternalDate(
    client: ImapFlow,
    uids: number[],
    sinceMs?: number,
    beforeMs?: number
  ): Promise<number[]> {
    const keep = new Set<number>();
    for (let i = 0; i < uids.length; i += ImapSmtpProvider.DATE_FILTER_BATCH_SIZE) {
      const chunk = uids.slice(i, i + ImapSmtpProvider.DATE_FILTER_BATCH_SIZE);
      const items = await this.fetchBatch(client, chunk, { uid: true, internalDate: true });
      for (const msg of items) {
        if (!msg.internalDate) {
          keep.add(msg.uid);
          continue;
        }
        const ts = toTimestampMs(msg.internalDate);
        if (sinceMs !== undefined && ts < sinceMs) continue;
        if (beforeMs !== undefined && ts >= beforeMs) continue;
        keep.add(msg.uid);
      }
    }
    return uids.filter(uid => keep.has(uid));
  }

  private async fetchBatch(
    client: ImapFlow,
    uids: number[],
    query: Parameters<ImapFlow['fetchAll']>[1]
  ): Promise<FetchMessageObject[]> {
    if (!uids.length) return [];
    if (typeof client.fetchAll === 'function') {
      return client.fetchAll(uids.join(','), query, { uid: true });
    }
    const results: FetchMessageObject[] = [];
    for (const uid of uids) {
      const fetched = await client.fetchOne(String(uid), query, { uid: true });
      if (fetched) results.push(fetched);
    }
    return results;
  }

  private async fetchMetadataBatch(
    client: ImapFlow,
    uids: number[]
  ): Promise<Map<number, FetchMessageObject>> {
    const fetched = await this.fetchBatch(client, uids, {
      uid: true,
      flags: true,
      envelope: true,
      internalDate: true,
      bodyStructure: true,
    });
    const byUid = new Map<number, FetchMessageObject>();
    for (const msg of fetched) {
      byUid.set(msg.uid, msg);
    }
    return byUid;
  }

  /**
   * Fetch only the preferred text body part (capped in bytes) to construct a plain-text
   * snippet without downloading full RFC 822 sources or attachments.
   */
  private async fetchSnippetForMessage(
    client: ImapFlow,
    uid: number,
    bodyStructure: MessageStructureObject | undefined,
    snippetLength: number
  ): Promise<string> {
    if (snippetLength <= 0) return '';

    const partInfo = findSnippetPart(bodyStructure);
    if (!partInfo) return '';

    const maxBytes = partInfo.isHtml
      ? ImapSmtpProvider.HTML_SNIPPET_MAX_BYTES
      : Math.max(8192, snippetLength * 8);

    try {
      if (typeof client.download === 'function') {
        const dl = await client.download(String(uid), partInfo.part, {
          uid: true,
          maxBytes,
        });
        if (dl && dl.content) {
          const raw = await readStreamCapped(dl.content, maxBytes);
          return partInfo.isHtml
            ? makeSnippet(undefined, raw, snippetLength)
            : makeSnippet(raw, undefined, snippetLength);
        }
      }
    } catch {
      // Fall through to bodyParts fallback if download() is unsupported or fails.
    }

    try {
      const partial = await client.fetchOne(
        String(uid),
        { bodyParts: [{ key: partInfo.part, start: 0, maxLength: maxBytes }] },
        { uid: true }
      );
      const buf = partial && partial.bodyParts?.get(partInfo.part);
      if (buf) {
        const raw = buf.toString('utf8');
        return partInfo.isHtml
          ? makeSnippet(undefined, raw, snippetLength)
          : makeSnippet(raw, undefined, snippetLength);
      }
    } catch {
      // Leave snippet empty if body part cannot be fetched.
    }

    return '';
  }

  async getMessage(messageId: string, options: GetMessageOptions = {}): Promise<EmailMessage> {
    const { folder, uid } = parseMessageRef(messageId, options.folderId);
    const maxBodyChars = clampMaxBodyChars(options.maxBodyChars);

    return this.withMailbox(folder, async (client, resolvedFolder) => {
      const fetched = await client.fetchOne(
        uid,
        { source: true, flags: true, internalDate: true },
        { uid: true }
      );
      if (!fetched || !fetched.source) {
        throw new Error(`Message ${messageId} not found`);
      }
      const parsed = await simpleParser(fetched.source, { skipHtmlToText: true });
      const flagList = Array.isArray(fetched.flags) ? fetched.flags : Array.from(fetched.flags || []);

      const plainText = typeof parsed.text === 'string' && parsed.text.trim().length > 0
        ? parsed.text
        : '';
      const htmlText = typeof parsed.html === 'string' && parsed.html.trim().length > 0
        ? parsed.html
        : '';
      const fullBody = plainText || (htmlText ? htmlToPlainText(htmlText) : '');
      const truncated = fullBody.length > maxBodyChars;
      const body = truncated ? fullBody.slice(0, maxBodyChars) : fullBody;

      const fromList = extractMailparserAddresses(parsed.from);
      const toList = extractMailparserAddresses(parsed.to);
      const ccList = extractMailparserAddresses(parsed.cc);
      const attachments = parsed.attachments?.map((a: any) => ({
        filename: a.filename || 'attachment',
        mimeType: a.contentType,
        size: a.size,
        contentId: a.contentId,
      }));

      const msg: EmailMessage = {
        id: formatMessageId(resolvedFolder, fetched.uid),
        folder: resolvedFolder,
        threadId: Array.isArray(parsed.references)
          ? parsed.references[0]
          : typeof parsed.references === 'string'
            ? parsed.references
            : undefined,
        from: fromList[0] || { address: '' },
        to: toList,
        cc: ccList,
        subject: parsed.subject || '',
        snippet: makeSnippet(plainText || undefined, htmlText || undefined),
        body,
        truncated,
        date: parsed.date ? toTimestampMs(parsed.date) : toTimestampMs(fetched.internalDate),
        unread: !flagList.includes('\\Seen'),
        starred: flagList.includes('\\Flagged'),
        flags: flagList,
        hasAttachments: Boolean(attachments && attachments.length > 0),
        labelsOrFolders: [resolvedFolder],
        attachments: attachments && attachments.length > 0 ? attachments : undefined,
      };

      if (options.includeHtml && htmlText) {
        msg.htmlBody = htmlText;
      }

      return msg;
    });
  }

  async sendMessage(message: SendMessageInput): Promise<EmailMessage> {
    const from = this.senderFrom();
    const transporter = nodemailer.createTransport(this.smtpConfig);
    const sentAt = new Date();

    const mailOptions = {
      from,
      to: message.to.map(a => (a.name ? `"${a.name.replace(/"/g, '\\"')}" <${a.address}>` : a.address)).join(', '),
      cc: message.cc?.length
        ? message.cc.map(a => (a.name ? `"${a.name.replace(/"/g, '\\"')}" <${a.address}>` : a.address)).join(', ')
        : undefined,
      bcc: message.bcc?.length
        ? message.bcc.map(a => (a.name ? `"${a.name.replace(/"/g, '\\"')}" <${a.address}>` : a.address)).join(', ')
        : undefined,
      subject: message.subject,
      text: message.body,
      html: message.htmlBody,
      inReplyTo: message.inReplyTo,
      references: message.references?.join(' '),
      date: sentAt,
    };

    const info = await transporter.sendMail(mailOptions);
    transporter.close();

    const messageId = info?.messageId || 'sent';
    let sentFolder = 'Sent';

    try {
      const rawMessage = await this.buildRawRfc822({
        ...mailOptions,
        messageId: info?.messageId,
      });
      sentFolder = await this.withClient(async client => {
        const target = await this.findSentFolder(client);
        await client.append(target, rawMessage, ['\\Seen'], sentAt);
        return target;
      });
    } catch (err) {
      // SMTP delivery already succeeded; do not fail the send call (which could trigger
      // duplicate sends), but log the failure clearly.
      console.warn(
        `SMTP send succeeded for ${this.accountId} (${messageId}), but IMAP APPEND to Sent failed: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    }

    return {
      id: messageId,
      folder: sentFolder,
      from,
      to: message.to,
      cc: message.cc,
      bcc: message.bcc,
      subject: message.subject,
      body: message.body,
      htmlBody: message.htmlBody,
      date: sentAt.getTime(),
      unread: false,
      starred: false,
      flags: ['\\Seen'],
      labelsOrFolders: [sentFolder],
    };
  }

  /** Compile a nodemailer message options object into an RFC 822 Buffer for IMAP APPEND. */
  private async buildRawRfc822(mailOptions: Record<string, unknown>): Promise<Buffer> {
    const composer = new MailComposer(mailOptions);
    return composer.compile().build();
  }

  async searchMessages(
    query: string,
    options: SearchOptions = {}
  ): Promise<{ items: EmailMessage[]; nextCursor?: string; total?: number }> {
    const targetFolder = options.folderId || 'INBOX';
    return this.listMessages(targetFolder, {
      limit: options.limit,
      cursor: options.cursor,
      query,
      unreadOnly: options.unreadOnly,
      since: options.since,
      before: options.before,
      includeBody: options.includeBody,
      snippetLength: options.snippetLength,
    });
  }

  async moveMessage(messageId: string, folderId: string): Promise<void> {
    const { folder, uid } = parseMessageRef(messageId);
    return this.withMailbox(folder, async client => {
      const dest = await this.resolveFolderPath(client, folderId);
      await client.messageMove(uid, dest, { uid: true });
    });
  }

  async setFlags(messageId: string, addFlags: string[], removeFlags: string[]): Promise<void> {
    const { folder, uid } = parseMessageRef(messageId);
    return this.withMailbox(folder, async client => {
      const toAdd: string[] = [];
      const toRemove: string[] = [];

      if (addFlags.includes('\\Seen')) toAdd.push('\\Seen');
      if (addFlags.includes('\\Flagged')) toAdd.push('\\Flagged');
      if (addFlags.includes('\\Deleted')) toAdd.push('\\Deleted');

      if (removeFlags.includes('\\Seen')) toRemove.push('\\Seen');
      if (removeFlags.includes('\\Flagged')) toRemove.push('\\Flagged');
      if (removeFlags.includes('\\Deleted')) toRemove.push('\\Deleted');

      if (toAdd.length) await client.messageFlagsAdd(uid, toAdd, { uid: true });
      if (toRemove.length) await client.messageFlagsRemove(uid, toRemove, { uid: true });
    });
  }

  async deleteMessage(messageId: string, permanent = false): Promise<void> {
    const { folder, uid } = parseMessageRef(messageId);
    return this.withMailbox(folder, async client => {
      if (permanent) {
        await client.messageDelete(uid, { uid: true });
      } else {
        const trash = await this.resolveFolderPath(client, 'Trash');
        await client.messageMove(uid, trash, { uid: true });
      }
    });
  }

  // --- ICalendarProvider (Unsupported) ---

  async listCalendars(): Promise<Calendar[]> {
    return [];
  }

  async listEvents(): Promise<{ items: CalendarEvent[] }> {
    return { items: [] };
  }

  async getEvent(): Promise<CalendarEvent> {
    throw new Error('Calendar not supported by IMAP/SMTP provider');
  }

  async createEvent(): Promise<CalendarEvent> {
    throw new Error('Calendar not supported by IMAP/SMTP provider');
  }

  async updateEvent(): Promise<CalendarEvent> {
    throw new Error('Calendar not supported by IMAP/SMTP provider');
  }

  async deleteEvent(): Promise<void> {
    throw new Error('Calendar not supported by IMAP/SMTP provider');
  }

  async freeBusy(): Promise<Array<{ calendarId: string; busy: Array<{ start: number; end: number }> }>> {
    return [];
  }

  // --- IContactsProvider (Unsupported) ---

  async listContacts(): Promise<{ items: Contact[] }> {
    return { items: [] };
  }

  async getContact(): Promise<Contact> {
    throw new Error('Contacts not supported by IMAP/SMTP provider');
  }

  async createContact(): Promise<Contact> {
    throw new Error('Contacts not supported by IMAP/SMTP provider');
  }

  async updateContact(): Promise<Contact> {
    throw new Error('Contacts not supported by IMAP/SMTP provider');
  }

  async deleteContact(): Promise<void> {
    throw new Error('Contacts not supported by IMAP/SMTP provider');
  }

  async searchContacts(): Promise<{ items: Contact[] }> {
    return { items: [] };
  }

  // --- Helpers ---

  private mapEnvelopeMessage(
    fetched: FetchMessageObject,
    folderId: string,
    snippet: string
  ): EmailMessage {
    const env = fetched.envelope;
    const flagList = Array.isArray(fetched.flags) ? fetched.flags : Array.from(fetched.flags || []);
    const fromList = extractEnvelopeAddresses(env?.from);
    const toList = extractEnvelopeAddresses(env?.to);
    const ccList = extractEnvelopeAddresses(env?.cc);

    return {
      id: formatMessageId(folderId, fetched.uid),
      folder: folderId,
      from: fromList[0] || { address: '' },
      to: toList,
      cc: ccList,
      subject: env?.subject || '',
      snippet,
      date: env?.date ? toTimestampMs(env.date) : toTimestampMs(fetched.internalDate),
      unread: !flagList.includes('\\Seen'),
      starred: flagList.includes('\\Flagged'),
      flags: flagList,
      hasAttachments: hasAttachmentsInStructure(fetched.bodyStructure),
      labelsOrFolders: [folderId],
    };
  }

  private mapParsedMessage(
    parsed: any,
    id: string,
    folderId: string,
    flags: any = [],
    opts: { includeBody: boolean; snippetLength: number; internalDate?: Date | string }
  ): EmailMessage {
    const flagList = Array.isArray(flags) ? flags : Array.from(flags || []);
    const fromList = extractMailparserAddresses(parsed.from);
    const toList = extractMailparserAddresses(parsed.to);
    const ccList = extractMailparserAddresses(parsed.cc);
    const plainText = typeof parsed.text === 'string' ? parsed.text : undefined;
    const htmlText = typeof parsed.html === 'string' ? parsed.html : undefined;
    const attachments = parsed.attachments?.map((a: any) => ({
      filename: a.filename || 'attachment',
      mimeType: a.contentType,
      size: a.size,
      contentId: a.contentId,
    }));

    const base: EmailMessage = {
      id,
      folder: folderId,
      from: fromList[0] || { address: '' },
      to: toList,
      cc: ccList,
      subject: parsed.subject || '',
      snippet: makeSnippet(plainText, htmlText, opts.snippetLength),
      date: parsed.date ? toTimestampMs(parsed.date) : toTimestampMs(opts.internalDate),
      unread: !flagList.includes('\\Seen'),
      starred: flagList.includes('\\Flagged'),
      flags: flagList,
      hasAttachments: Boolean(attachments && attachments.length > 0),
      labelsOrFolders: [folderId],
    };

    if (opts.includeBody) {
      base.threadId = Array.isArray(parsed.references)
        ? parsed.references[0]
        : typeof parsed.references === 'string'
          ? parsed.references
          : undefined;
      base.bcc = [];
      base.body = plainText || '';
      base.htmlBody = htmlText || undefined;
      base.attachments = attachments;
    }

    return base;
  }

  private mapFolderType(name: string, specialUse?: string): MailFolder['type'] {
    if (specialUse) {
      const special = specialUse.toLowerCase();
      if (special === '\\sent') return 'sent';
      if (special === '\\drafts') return 'drafts';
      if (special === '\\trash') return 'trash';
      if (special === '\\junk') return 'spam';
      if (special === '\\archive') return 'archive';
      if (special === '\\flagged') return 'starred';
    }

    const lower = name.toLowerCase();
    if (lower.includes('inbox')) return 'inbox';
    if (lower.includes('sent')) return 'sent';
    if (lower.includes('draft')) return 'drafts';
    if (lower.includes('trash') || lower.includes('deleted')) return 'trash';
    if (lower.includes('spam') || lower.includes('junk')) return 'spam';
    if (lower.includes('archive')) return 'archive';
    return 'custom';
  }
}
