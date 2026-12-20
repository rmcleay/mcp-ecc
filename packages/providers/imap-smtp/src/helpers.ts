import type { EmailAddress } from '@mcp-ecc/core';
import type { MessageAddressObject, MessageStructureObject } from 'imapflow';

export const DEFAULT_SNIPPET_LENGTH = 500;
export const MAX_SNIPPET_LENGTH = 2000;
export const DEFAULT_MAX_BODY_CHARS = 20_000;

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  zwnj: '',
  zwj: '',
  shy: '',
  lrm: '',
  rlm: '',
  mdash: '—',
  ndash: '–',
  hellip: '...',
  lsquo: "'",
  rsquo: "'",
  ldquo: '"',
  rdquo: '"',
  bull: '•',
  middot: '·',
  copy: '©',
  reg: '®',
  trade: '™',
  laquo: '«',
  raquo: '»',
  euro: '€',
  pound: '£',
  yen: '¥',
};

/** Decode common named and numeric HTML entities safely. */
export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
      if (code === 0x00a0) return ' ';
      return String.fromCodePoint(code);
    }
    if (entity.startsWith('#')) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return '';
      if (code === 0x00a0) return ' ';
      return String.fromCodePoint(code);
    }
    const lower = entity.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, lower)) {
      return NAMED_ENTITIES[lower];
    }
    return full;
  });
}

/** Strip invisible zero-width and email preheader padding characters. */
function stripInvisibleChars(text: string): string {
  // Zero-width space/joiners, BOM, combining grapheme joiner (&#847;), soft hyphen, word joiner
  return text.replace(/[\u034F\u00AD\u200B-\u200F\u2060\uFEFF]/g, '').replace(/\u00A0/g, ' ');
}

/**
 * Convert HTML email content to readable plain text.
 * Strips head/style/script/noscript/comments (including unclosed blocks when truncated),
 * preserves block-level breaks, decodes entities, and cleans up excess whitespace.
 */
export function htmlToPlainText(html: string): string {
  if (!html) return '';
  let text = html;

  // Strip non-content blocks (including unclosed trailing blocks from byte-capped downloads)
  text = text.replace(/<!--[\s\S]*?(?:-->|$)/g, ' ');
  text = text.replace(/<head\b[^>]*>[\s\S]*?(?:<\/head>|$)/gi, ' ');
  text = text.replace(/<style\b[^>]*>[\s\S]*?(?:<\/style>|$)/gi, ' ');
  text = text.replace(/<script\b[^>]*>[\s\S]*?(?:<\/script>|$)/gi, ' ');
  text = text.replace(/<noscript\b[^>]*>[\s\S]*?(?:<\/noscript>|$)/gi, ' ');
  text = text.replace(/<title\b[^>]*>[\s\S]*?(?:<\/title>|$)/gi, ' ');

  // Preserve readable breaks around block elements
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<hr\s*\/?>/gi, '\n---\n');
  text = text.replace(/<\/(?:p|div|tr|li|h[1-6]|blockquote|section|article|header|footer|table)>/gi, '\n');
  text = text.replace(/<(?:p|div|tr|li|h[1-6]|blockquote)\b[^>]*>/gi, '\n');
  text = text.replace(/<\/(?:td|th)>/gi, ' ');

  // Remove remaining HTML tags (and any trailing truncated open tag)
  text = text.replace(/<[^>]*>/g, '');
  text = text.replace(/<[^>]*$/g, '');

  text = decodeHtmlEntities(text);
  text = stripInvisibleChars(text);

  // Normalize line endings and whitespace while preserving paragraph structure
  text = text.replace(/\r\n?/g, '\n');
  text = text
    .split('\n')
    .map(line => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .join('\n');
  text = text.replace(/\n{3,}/g, '\n\n');

  return text.trim();
}

export function clampSnippetLength(length?: number): number {
  if (typeof length !== 'number' || !Number.isFinite(length)) return DEFAULT_SNIPPET_LENGTH;
  if (length <= 0) return 0;
  return Math.min(Math.floor(length), MAX_SNIPPET_LENGTH);
}

export function clampMaxBodyChars(length?: number): number {
  if (typeof length !== 'number' || !Number.isFinite(length)) return DEFAULT_MAX_BODY_CHARS;
  if (length <= 0) return 0;
  return Math.floor(length);
}

function looksLikeHtml(text: string): boolean {
  return /<(?:!doctype|html|head|body|div|table|p|br|span|style)\b/i.test(text);
}

/**
 * Produce a compact single-line plain-text snippet (HTML stripped, whitespace collapsed).
 */
export function makeSnippet(
  text: string | undefined,
  html: string | undefined,
  snippetLength?: number
): string {
  const maxLen = clampSnippetLength(snippetLength);
  if (maxLen === 0) return '';

  let source = '';
  if (typeof text === 'string' && text.trim().length > 0) {
    source = looksLikeHtml(text) ? htmlToPlainText(text) : stripInvisibleChars(text);
  } else if (typeof html === 'string' && html.trim().length > 0) {
    source = htmlToPlainText(html);
  }

  if (!source) return '';
  const collapsed = source.replace(/\s+/g, ' ').trim();
  return collapsed.slice(0, maxLen);
}

/**
 * Extract EmailAddress[] from mailparser's AddressObject | AddressObject[].
 * Fixes the bug where accessing `.address` directly on an AddressObject returned undefined.
 */
export function extractMailparserAddresses(field: unknown): EmailAddress[] {
  if (!field) return [];
  const objs = Array.isArray(field) ? field : [field];
  const result: EmailAddress[] = [];

  for (const obj of objs as any[]) {
    if (!obj) continue;
    if (Array.isArray(obj.value)) {
      for (const entry of obj.value) {
        if (!entry) continue;
        if (Array.isArray(entry.group)) {
          for (const member of entry.group) {
            if (member?.address) {
              result.push(member.name ? { name: member.name, address: member.address } : { address: member.address });
            }
          }
        } else if (entry.address) {
          result.push(entry.name ? { name: entry.name, address: entry.address } : { address: entry.address });
        }
      }
    } else if (typeof obj.address === 'string' && obj.address) {
      result.push(obj.name ? { name: obj.name, address: obj.address } : { address: obj.address });
    }
  }

  return result;
}

/** Extract EmailAddress[] from ImapFlow's envelope address array. */
export function extractEnvelopeAddresses(list: MessageAddressObject[] | undefined): EmailAddress[] {
  if (!Array.isArray(list)) return [];
  const result: EmailAddress[] = [];
  for (const entry of list) {
    if (!entry?.address) continue;
    result.push(entry.name ? { name: entry.name, address: entry.address } : { address: entry.address });
  }
  return result;
}

/** Determine whether an IMAP BODYSTRUCTURE contains file attachments. */
export function hasAttachmentsInStructure(node: MessageStructureObject | undefined): boolean {
  if (!node) return false;
  const disposition = (node.disposition || '').toLowerCase();
  const type = (node.type || '').toLowerCase();
  const hasFilename = Boolean(
    node.dispositionParameters?.filename ||
      node.dispositionParameters?.['filename*'] ||
      node.parameters?.name ||
      node.parameters?.['name*']
  );

  if (disposition === 'attachment') return true;
  if (hasFilename && !type.startsWith('multipart/')) return true;

  if (Array.isArray(node.childNodes)) {
    for (const child of node.childNodes) {
      if (hasAttachmentsInStructure(child)) return true;
    }
  }
  return false;
}

/** Find the preferred body part for snippet extraction: text/plain first, else text/html. */
export function findSnippetPart(
  node: MessageStructureObject | undefined
): { part: string; isHtml: boolean } | null {
  if (!node) return null;
  let plainPart: string | null = null;
  let htmlPart: string | null = null;

  const walk = (n: MessageStructureObject) => {
    const disposition = (n.disposition || '').toLowerCase();
    if (disposition === 'attachment') return;

    const type = (n.type || '').toLowerCase();
    if (type.startsWith('multipart/')) {
      if (Array.isArray(n.childNodes)) {
        for (const child of n.childNodes) walk(child);
      }
      return;
    }

    if (type === 'text/plain' && !plainPart) {
      plainPart = n.part || '1';
    } else if (type === 'text/html' && !htmlPart) {
      htmlPart = n.part || '1';
    }
  };

  walk(node);
  if (plainPart) return { part: plainPart, isHtml: false };
  if (htmlPart) return { part: htmlPart, isHtml: true };
  return null;
}

export interface ParsedIsoDateFilter {
  dateOnly: boolean;
  ms: number;
  imapDate: Date;
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Parse an ISO 8601 date (YYYY-MM-DD) or datetime for IMAP SINCE/BEFORE filtering.
 *
 * - Date-only inputs map directly to the exact UTC calendar date for IMAP SEARCH.
 * - Datetime inputs widen the IMAP SEARCH date window slightly so server timezone
 *   differences cannot drop matching messages, and callers filter on exact
 *   INTERNALDATE in code.
 */
export function parseIsoDateFilter(input: string, bound: 'since' | 'before'): ParsedIsoDateFilter {
  const trimmed = (input || '').trim();
  if (!trimmed) {
    throw new Error(`Invalid ${bound} date: empty value`);
  }

  const dateOnlyMatch = trimmed.match(DATE_ONLY_RE);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    const ms = Date.UTC(year, month - 1, day);
    const check = new Date(ms);
    if (
      check.getUTCFullYear() !== year ||
      check.getUTCMonth() !== month - 1 ||
      check.getUTCDate() !== day
    ) {
      throw new Error(`Invalid ${bound} date: '${input}'`);
    }
    return { dateOnly: true, ms, imapDate: new Date(ms) };
  }

  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) {
    throw new Error(`Invalid ${bound} ISO 8601 date/datetime: '${input}'`);
  }

  if (bound === 'since') {
    // Subtract 1 day so servers in timezones behind UTC still include messages on the boundary date.
    const widened = new Date(ms - 86_400_000);
    const imapDate = new Date(Date.UTC(widened.getUTCFullYear(), widened.getUTCMonth(), widened.getUTCDate()));
    return { dateOnly: false, ms, imapDate };
  }

  // For BEFORE with a time component, IMAP BEFORE is strictly-less-than a calendar date in
  // server timezone. Advance to UTC midnight 2 days ahead of `ms` so even UTC+14 servers
  // return every message before `ms`; exact INTERNALDATE < ms filtering trims the rest.
  const widened = new Date(ms + 2 * 86_400_000);
  const imapDate = new Date(Date.UTC(widened.getUTCFullYear(), widened.getUTCMonth(), widened.getUTCDate()));
  return { dateOnly: false, ms, imapDate };
}

/** Parse a message identifier that may optionally carry a folder prefix (`Folder:uid`). */
export function parseMessageRef(
  messageId: string,
  explicitFolderId?: string
): { folder: string; uid: string } {
  const idx = messageId.lastIndexOf(':');
  if (explicitFolderId) {
    return {
      folder: explicitFolderId,
      uid: idx >= 0 ? messageId.slice(idx + 1) : messageId,
    };
  }
  if (idx > 0) {
    return {
      folder: messageId.slice(0, idx),
      uid: messageId.slice(idx + 1),
    };
  }
  return { folder: 'INBOX', uid: messageId };
}

/** Format a message id: plain UID for INBOX (backwards-compatible), `folder:uid` for other folders. */
export function formatMessageId(folder: string, uid: string | number): string {
  return folder.toUpperCase() === 'INBOX' ? String(uid) : `${folder}:${uid}`;
}
