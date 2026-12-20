/**
 * Tests for IMAP mail response size reduction, fixed To/Cc parsing, date/unread filtering,
 * folder-scoped search (including Sent), getMessage plain-text/truncation, and Sent APPEND.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { Readable } = require('node:stream');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

// --- Configurable fake IMAP & SMTP harness ---

const state = {
  mailboxes: [
    { path: 'INBOX', name: 'INBOX', specialUse: '\\Inbox', flags: new Set() },
    { path: 'INBOX.Sent', name: 'Sent', specialUse: '\\Sent', flags: new Set() },
    { path: 'Archive', name: 'Archive', specialUse: '\\Archive', flags: new Set() },
  ],
  messagesByFolder: new Map(), // folder -> Map<uid, FakeMessage>
  searchCalls: [],
  fetchAllCalls: [],
  fetchOneCalls: [],
  downloadCalls: [],
  appendCalls: [],
  smtpSent: [],
};

function resetState() {
  state.messagesByFolder = new Map();
  state.searchCalls = [];
  state.fetchAllCalls = [];
  state.fetchOneCalls = [];
  state.downloadCalls = [];
  state.appendCalls = [];
  state.smtpSent = [];
}

function addFakeMessage(folder, msg) {
  if (!state.messagesByFolder.has(folder)) {
    state.messagesByFolder.set(folder, new Map());
  }
  state.messagesByFolder.get(folder).set(msg.uid, msg);
}

function buildLargeHtmlEmail({ uid, subject, from, to, cc, date, bodyLead = 'Quarterly report summary', repeatCount = 1500, withAttachment = false }) {
  const repeatedBlock = '<div class="row"><p>Detailed newsletter paragraph with   extra   whitespace &amp; HTML entities &#8212; item.</p></div>\n'.repeat(repeatCount);
  const styleBlock = '<style>body { font-family: Arial, sans-serif; color: #222; } ' + '.x { margin: 0; }\n'.repeat(200) + '</style>';
  const html = [
    '<!DOCTYPE html><html><head>',
    styleBlock,
    '<script>console.log("tracking");</script>',
    '</head><body>',
    '<!-- preheader comment -->',
    '<div style="display:none">&zwnj;&nbsp;&#847;&zwnj;&nbsp;</div>',
    `<h1>${bodyLead}</h1>`,
    '<p>Line one &amp; two<br/>Line three with   spaces\tand\nnewlines.</p>',
    repeatedBlock,
    '</body></html>',
  ].join('\n');

  const boundary = `----=_Part_${uid}`;
  const rawLines = [
    `From: ${from.name ? `"${from.name}" <${from.address}>` : from.address}`,
    `To: ${to.map(a => (a.name ? `"${a.name}" <${a.address}>` : a.address)).join(', ')}`,
    ...(cc && cc.length ? [`Cc: ${cc.map(a => (a.name ? `"${a.name}" <${a.address}>` : a.address)).join(', ')}`] : []),
    `Subject: ${subject}`,
    `Date: ${new Date(date).toUTCString()}`,
    `Message-ID: <msg-${uid}@example.com>`,
    'MIME-Version: 1.0',
  ];

  let bodyStructure;
  let parts;
  if (withAttachment) {
    rawLines.push(
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      '',
      `--${boundary}`,
      'Content-Type: text/html; charset="utf-8"',
      '',
      html,
      `--${boundary}`,
      'Content-Type: application/pdf; name="report.pdf"',
      'Content-Disposition: attachment; filename="report.pdf"',
      'Content-Transfer-Encoding: base64',
      '',
      Buffer.from('fake-pdf-bytes').toString('base64'),
      `--${boundary}--`
    );
    bodyStructure = {
      type: 'multipart/mixed',
      childNodes: [
        { part: '1', type: 'text/html', parameters: { charset: 'utf-8' } },
        { part: '2', type: 'application/pdf', disposition: 'attachment', dispositionParameters: { filename: 'report.pdf' } },
      ],
    };
    parts = { '1': html };
  } else {
    rawLines.push('Content-Type: text/html; charset="utf-8"', '', html);
    bodyStructure = { part: '1', type: 'text/html', parameters: { charset: 'utf-8' } };
    parts = { '1': html };
  }

  return {
    uid,
    flags: new Set(),
    internalDate: new Date(date),
    envelope: {
      date: new Date(date),
      subject,
      from: [from],
      to,
      cc: cc || [],
    },
    bodyStructure,
    parts,
    source: Buffer.from(rawLines.join('\r\n'), 'utf8'),
    htmlLength: html.length,
  };
}

function buildMultipartTextAndHtmlEmail({ uid, subject, from, to, cc, date, plainText, htmlText, flags = [] }) {
  const boundary = `----=_Alt_${uid}`;
  const raw = [
    `From: ${from.name ? `"${from.name}" <${from.address}>` : from.address}`,
    `To: ${to.map(a => (a.name ? `"${a.name}" <${a.address}>` : a.address)).join(', ')}`,
    ...(cc && cc.length ? [`Cc: ${cc.map(a => (a.name ? `"${a.name}" <${a.address}>` : a.address)).join(', ')}`] : []),
    `Subject: ${subject}`,
    `Date: ${new Date(date).toUTCString()}`,
    `Message-ID: <alt-${uid}@example.com>`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="utf-8"',
    '',
    plainText,
    `--${boundary}`,
    'Content-Type: text/html; charset="utf-8"',
    '',
    htmlText,
    `--${boundary}--`,
  ].join('\r\n');

  return {
    uid,
    flags: new Set(flags),
    internalDate: new Date(date),
    envelope: {
      date: new Date(date),
      subject,
      from: [from],
      to,
      cc: cc || [],
    },
    bodyStructure: {
      type: 'multipart/alternative',
      childNodes: [
        { part: '1', type: 'text/plain', parameters: { charset: 'utf-8' } },
        { part: '2', type: 'text/html', parameters: { charset: 'utf-8' } },
      ],
    },
    parts: { '1': plainText, '2': htmlText },
    source: Buffer.from(raw, 'utf8'),
  };
}

class FakeImapFlow {
  constructor() {
    this.usable = true;
    this.authenticated = true;
    this.capabilities = new Set(['LIST-STATUS']);
    this.selectedFolder = null;
  }
  on() {}
  async connect() {}
  async logout() {}
  close() {}
  async list() {
    return state.mailboxes;
  }
  async getMailboxLock(path) {
    this.selectedFolder = path;
    return {
      path,
      release: () => {},
    };
  }
  async search(query, opts) {
    state.searchCalls.push({ folder: this.selectedFolder, query, opts });
    const folderMap = state.messagesByFolder.get(this.selectedFolder) || new Map();
    const matched = [];
    for (const msg of folderMap.values()) {
      if (query.seen === false && msg.flags.has('\\Seen')) continue;
      if (query.seen === true && !msg.flags.has('\\Seen')) continue;
      if (query.text) {
        const needle = String(query.text).toLowerCase();
        const hay = `${msg.envelope?.subject || ''} ${msg.source.toString('utf8')}`.toLowerCase();
        if (!hay.includes(needle)) continue;
      }
      if (query.since) {
        const sinceDate = new Date(query.since);
        const sinceDayUtc = Date.UTC(sinceDate.getUTCFullYear(), sinceDate.getUTCMonth(), sinceDate.getUTCDate());
        const msgDate = msg.internalDate;
        const msgDayUtc = Date.UTC(msgDate.getUTCFullYear(), msgDate.getUTCMonth(), msgDate.getUTCDate());
        if (msgDayUtc < sinceDayUtc) continue;
      }
      if (query.before) {
        const beforeDate = new Date(query.before);
        const beforeDayUtc = Date.UTC(beforeDate.getUTCFullYear(), beforeDate.getUTCMonth(), beforeDate.getUTCDate());
        const msgDate = msg.internalDate;
        const msgDayUtc = Date.UTC(msgDate.getUTCFullYear(), msgDate.getUTCMonth(), msgDate.getUTCDate());
        if (msgDayUtc >= beforeDayUtc) continue;
      }
      matched.push(msg.uid);
    }
    return matched.sort((a, b) => a - b);
  }
  async fetchAll(range, query, opts) {
    state.fetchAllCalls.push({ folder: this.selectedFolder, range, query, opts });
    const folderMap = state.messagesByFolder.get(this.selectedFolder) || new Map();
    const uids = String(range).split(',').map(Number);
    const out = [];
    for (const uid of uids) {
      const m = folderMap.get(uid);
      if (!m) continue;
      const item = { uid: m.uid, seq: m.uid };
      if (query.flags) item.flags = m.flags;
      if (query.envelope) item.envelope = m.envelope;
      if (query.internalDate) item.internalDate = m.internalDate;
      if (query.bodyStructure) item.bodyStructure = m.bodyStructure;
      if (query.source) item.source = m.source;
      out.push(item);
    }
    return out;
  }
  async fetchOne(uidStr, query, opts) {
    state.fetchOneCalls.push({ folder: this.selectedFolder, uid: uidStr, query, opts });
    const folderMap = state.messagesByFolder.get(this.selectedFolder) || new Map();
    const m = folderMap.get(Number(uidStr));
    if (!m) return false;
    const item = { uid: m.uid, seq: m.uid };
    if (query.flags) item.flags = m.flags;
    if (query.envelope) item.envelope = m.envelope;
    if (query.internalDate) item.internalDate = m.internalDate;
    if (query.bodyStructure) item.bodyStructure = m.bodyStructure;
    if (query.source) item.source = m.source;
    return item;
  }
  async download(uidStr, part, opts) {
    state.downloadCalls.push({ folder: this.selectedFolder, uid: uidStr, part, opts });
    const folderMap = state.messagesByFolder.get(this.selectedFolder) || new Map();
    const m = folderMap.get(Number(uidStr));
    if (!m || !m.parts?.[part]) return {};
    const buf = Buffer.from(m.parts[part], 'utf8');
    const slice = opts?.maxBytes ? buf.subarray(0, opts.maxBytes) : buf;
    return { meta: { contentType: 'text/plain' }, content: Readable.from([slice]) };
  }
  async append(path, content, flags, idate) {
    state.appendCalls.push({ path, content: Buffer.from(content), flags, idate });
    return { destination: path, uid: 999 };
  }
}

const nodemailerStub = {
  createTransport: () => ({
    sendMail: async (options) => {
      state.smtpSent.push(options);
      return { messageId: '<sent-copy-test-123@example.com>' };
    },
    close: () => {},
  }),
};

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'imapflow') return { ImapFlow: FakeImapFlow };
  if (request === 'nodemailer') return nodemailerStub;
  return originalLoad.call(this, request, ...rest);
};
const { ImapSmtpProvider, htmlToPlainText, makeSnippet } = require('../packages/providers/imap-smtp/dist/index.js');
const { McpEccServer } = require('../packages/mcp-server/dist/index.js');
Module._load = originalLoad;

function makeProvider() {
  return new ImapSmtpProvider('acc-1', {
    appPassword: 'secret',
    config: {
      email: 'rob@example.com',
      displayName: 'Rob',
      imapHost: 'imap.example.com',
      smtpHost: 'smtp.example.com',
    },
  });
}

// --- Tests ---

test('mail_listMessages: large HTML email returns compact headers + stripped snippet by default, not full body', async () => {
  resetState();
  const large = buildLargeHtmlEmail({
    uid: 101,
    subject: 'Huge Marketing Newsletter',
    from: { name: 'Newsletter Co', address: 'news@shop.example' },
    to: [
      { name: 'Rob', address: 'rob@example.com' },
      { address: 'team@example.com' },
    ],
    cc: [{ name: 'Alice', address: 'alice@example.com' }],
    date: '2026-12-15T04:00:00Z',
    repeatCount: 1500, // >150KB HTML
    withAttachment: true,
  });
  assert.ok(large.htmlLength > 100_000, `fixture should be >100KB HTML, got ${large.htmlLength}`);
  addFakeMessage('INBOX', large);

  const provider = makeProvider();
  const res = await provider.listMessages('INBOX', { limit: 10 });

  assert.equal(res.items.length, 1);
  const item = res.items[0];
  assert.equal(item.id, '101');
  assert.equal(item.folder, 'INBOX');
  assert.deepEqual(item.from, { name: 'Newsletter Co', address: 'news@shop.example' });
  assert.deepEqual(item.to, [
    { name: 'Rob', address: 'rob@example.com' },
    { address: 'team@example.com' },
  ]);
  assert.deepEqual(item.cc, [{ name: 'Alice', address: 'alice@example.com' }]);
  assert.equal(item.subject, 'Huge Marketing Newsletter');
  assert.equal(item.unread, true);
  assert.deepEqual(item.flags, []);
  assert.equal(item.hasAttachments, true);
  assert.equal(item.body, undefined, 'body must be omitted by default');
  assert.equal(item.htmlBody, undefined, 'htmlBody must be omitted by default');
  assert.ok(item.snippet.length > 0 && item.snippet.length <= 500, `snippet length was ${item.snippet.length}`);
  assert.ok(item.snippet.startsWith('Quarterly report summary'), `unexpected snippet start: ${item.snippet.slice(0, 60)}`);
  assert.ok(!item.snippet.includes('<style'), 'CSS must be stripped from snippet');
  assert.ok(!item.snippet.includes('font-family'), 'style contents must be stripped from snippet');
  assert.ok(!item.snippet.includes('console.log'), 'script contents must be stripped from snippet');
  assert.ok(!item.snippet.includes('<div'), 'HTML tags must be stripped from snippet');
  assert.ok(!/\s{2,}/.test(item.snippet), 'whitespace must be collapsed in snippet');
  assert.ok(JSON.stringify(item).length < 1500, 'serialized header item should be compact');
});

test('mail_listMessages: includeBody: true keeps full body/htmlBody and fixes to/cc', async () => {
  resetState();
  const large = buildLargeHtmlEmail({
    uid: 102,
    subject: 'Full Body Check',
    from: { name: 'Sender', address: 'sender@example.com' },
    to: [{ name: 'Rob', address: 'rob@example.com' }],
    cc: [{ name: 'Bob', address: 'bob@example.com' }],
    date: '2026-12-16T00:00:00Z',
    repeatCount: 50,
  });
  addFakeMessage('INBOX', large);

  const provider = makeProvider();
  const res = await provider.listMessages('INBOX', { includeBody: true, snippetLength: 120 });

  assert.equal(res.items.length, 1);
  const item = res.items[0];
  assert.ok(typeof item.htmlBody === 'string' && item.htmlBody.includes('<html>'));
  assert.deepEqual(item.to, [{ name: 'Rob', address: 'rob@example.com' }]);
  assert.deepEqual(item.cc, [{ name: 'Bob', address: 'bob@example.com' }]);
  assert.ok(item.snippet.length <= 120);
});

test('mail_listMessages: snippetLength respects custom length and caps at 2000', async () => {
  resetState();
  const text = 'Word '.repeat(1000);
  addFakeMessage(
    'INBOX',
    buildMultipartTextAndHtmlEmail({
      uid: 103,
      subject: 'Long Plain Text',
      from: { address: 'a@example.com' },
      to: [{ address: 'rob@example.com' }],
      date: '2026-12-16T01:00:00Z',
      plainText: text,
      htmlText: `<p>${text}</p>`,
    })
  );

  const provider = makeProvider();
  const shortRes = await provider.listMessages('INBOX', { snippetLength: 80 });
  assert.equal(shortRes.items[0].snippet.length, 80);

  const cappedRes = await provider.listMessages('INBOX', { snippetLength: 9999 });
  assert.equal(cappedRes.items[0].snippet.length, 2000);
});

test('mail_getMessage: prefers text/plain, converts HTML-only to plain text, applies maxBodyChars and truncated flag', async () => {
  resetState();
  // 1. Multipart message with both text/plain and text/html -> prefers text/plain
  addFakeMessage(
    'INBOX',
    buildMultipartTextAndHtmlEmail({
      uid: 201,
      subject: 'Both Parts',
      from: { name: 'Jane', address: 'jane@example.com' },
      to: [{ name: 'Rob', address: 'rob@example.com' }],
      cc: [{ address: 'cc@example.com' }],
      date: '2026-12-16T02:00:00Z',
      plainText: 'Preferred plain text body.',
      htmlText: '<html><body><p>HTML alternative body</p></body></html>',
      flags: ['\\Seen'],
    })
  );

  // 2. Huge HTML-only message (> 25,000 plain-text chars)
  const hugeHtml = buildLargeHtmlEmail({
    uid: 202,
    subject: 'HTML Only Large',
    from: { address: 'promo@example.com' },
    to: [{ address: 'rob@example.com' }],
    date: '2026-12-16T03:00:00Z',
    repeatCount: 600, // ~40,000 plain-text chars
  });
  addFakeMessage('INBOX', hugeHtml);

  const provider = makeProvider();

  const both = await provider.getMessage('201');
  assert.equal(both.body.trim(), 'Preferred plain text body.');
  assert.equal(both.truncated, false);
  assert.equal(both.htmlBody, undefined);
  assert.deepEqual(both.to, [{ name: 'Rob', address: 'rob@example.com' }]);
  assert.deepEqual(both.cc, [{ address: 'cc@example.com' }]);

  const htmlOnlyDefault = await provider.getMessage('202');
  assert.equal(htmlOnlyDefault.truncated, true);
  assert.equal(htmlOnlyDefault.body.length, 20_000);
  assert.equal(htmlOnlyDefault.htmlBody, undefined);
  assert.ok(!htmlOnlyDefault.body.includes('<div'), 'HTML must be converted to plain text');
  assert.ok(htmlOnlyDefault.body.includes('Quarterly report summary'));

  const htmlOnlyCustom = await provider.getMessage('202', { maxBodyChars: 150 });
  assert.equal(htmlOnlyCustom.truncated, true);
  assert.equal(htmlOnlyCustom.body.length, 150);
});

test('date filtering and unreadOnly: ISO dates map to IMAP SINCE/BEFORE, datetimes filter on INTERNALDATE, unreadOnly maps to UNSEEN', async () => {
  resetState();
  const base = [
    { uid: 1, date: '2026-12-01T09:00:00Z', flags: ['\\Seen'] },
    { uid: 2, date: '2026-12-05T08:00:00Z', flags: [] },
    { uid: 3, date: '2026-12-05T15:30:00Z', flags: [] },
    { uid: 4, date: '2026-12-10T10:00:00Z', flags: ['\\Seen'] },
  ];
  for (const m of base) {
    addFakeMessage(
      'INBOX',
      buildMultipartTextAndHtmlEmail({
        uid: m.uid,
        subject: `Msg ${m.uid}`,
        from: { address: 'a@example.com' },
        to: [{ address: 'rob@example.com' }],
        date: m.date,
        plainText: `Body ${m.uid}`,
        htmlText: `<p>Body ${m.uid}</p>`,
        flags: m.flags,
      })
    );
  }

  const provider = makeProvider();

  // Date-only SINCE / BEFORE
  const dateRange = await provider.listMessages('INBOX', {
    since: '2026-12-05',
    before: '2026-12-10',
  });
  assert.deepEqual(dateRange.items.map(i => i.id), ['3', '2']);
  const lastSearch = state.searchCalls[state.searchCalls.length - 1].query;
  assert.equal(lastSearch.since.toISOString(), '2026-12-05T00:00:00.000Z');
  assert.equal(lastSearch.before.toISOString(), '2026-12-10T00:00:00.000Z');

  // Datetime precision filtering on INTERNALDATE
  const timeRange = await provider.listMessages('INBOX', {
    since: '2026-12-05T10:00:00Z',
    before: '2026-12-05T18:00:00Z',
  });
  assert.deepEqual(timeRange.items.map(i => i.id), ['3']);

  // unreadOnly -> IMAP seen: false (UNSEEN)
  const unread = await provider.listMessages('INBOX', { unreadOnly: true });
  assert.deepEqual(unread.items.map(i => i.id), ['3', '2']);
  assert.equal(state.searchCalls[state.searchCalls.length - 1].query.seen, false);
});

test('mail_searchMessages: searches any folder via folderId (including Sent via special-use) and supports getMessage on result id', async () => {
  resetState();
  addFakeMessage(
    'INBOX.Sent',
    buildMultipartTextAndHtmlEmail({
      uid: 55,
      subject: 'Invoice sent to client',
      from: { name: 'Rob', address: 'rob@example.com' },
      to: [{ name: 'Client', address: 'client@example.com' }],
      date: '2026-12-18T05:00:00Z',
      plainText: 'Please find attached invoice #42.',
      htmlText: '<p>Please find attached invoice #42.</p>',
      flags: ['\\Seen'],
    })
  );

  const provider = makeProvider();
  const res = await provider.searchMessages('invoice', { folderId: 'Sent' });

  assert.equal(res.items.length, 1);
  assert.equal(res.items[0].folder, 'INBOX.Sent');
  assert.equal(res.items[0].id, 'INBOX.Sent:55');
  assert.deepEqual(res.items[0].to, [{ name: 'Client', address: 'client@example.com' }]);
  assert.equal(state.searchCalls[state.searchCalls.length - 1].folder, 'INBOX.Sent');

  // Fetching full message with returned id opens INBOX.Sent automatically
  const full = await provider.getMessage(res.items[0].id);
  assert.equal(full.folder, 'INBOX.Sent');
  assert.ok(full.body.includes('invoice #42'));
});

test('mail_sendMessage: appends a \\Seen copy to the Sent folder via IMAP APPEND', async () => {
  resetState();
  const provider = makeProvider();
  const sent = await provider.sendMessage({
    to: [{ name: 'Alice', address: 'alice@example.com' }],
    cc: [{ address: 'bob@example.com' }],
    subject: 'Project update',
    body: 'All systems nominal.',
  });

  assert.equal(state.smtpSent.length, 1);
  assert.equal(state.appendCalls.length, 1);
  const appended = state.appendCalls[0];
  assert.equal(appended.path, 'INBOX.Sent');
  assert.deepEqual(appended.flags, ['\\Seen']);
  const rawStr = appended.content.toString('utf8');
  assert.match(rawStr, /From: Rob <rob@example\.com>/);
  assert.match(rawStr, /To: Alice <alice@example\.com>/);
  assert.match(rawStr, /Cc: bob@example\.com/);
  assert.match(rawStr, /Subject: Project update/);
  assert.match(rawStr, /Message-ID: <sent-copy-test-123@example\.com>/i);
  assert.match(rawStr, /All systems nominal\./);
  assert.equal(sent.folder, 'INBOX.Sent');
});

test('MCP server integration: 8 large HTML emails drop from >300k chars to compact header payload and preserve tool names', async () => {
  resetState();
  for (let i = 1; i <= 8; i++) {
    addFakeMessage(
      'INBOX',
      buildLargeHtmlEmail({
        uid: 300 + i,
        subject: `Newsletter #${i}`,
        from: { name: 'Digest', address: 'digest@example.com' },
        to: [{ name: 'Rob', address: 'rob@example.com' }],
        date: `2026-12-${String(10 + i).padStart(2, '0')}T08:00:00Z`,
        repeatCount: 450, // ~50KB each -> ~400KB across 8 emails
      })
    );
  }

  const fakeStorage = {
    getAccount: async (id) => ({
      id,
      ownerId: 'u1',
      provider: 'imap',
      name: 'Personal',
      slug: 'personal',
      email: 'rob@example.com',
      displayName: 'Rob',
      credentials: {
        appPassword: 'secret',
        config: { imapHost: 'imap.example.com', smtpHost: 'smtp.example.com' },
      },
      status: 'active',
      health: 'healthy',
      createdAt: 0,
      updatedAt: 0,
    }),
  };

  const mcp = new McpEccServer(fakeStorage, 'u1');
  const server = mcp.getServer();

  // Inspect tool schemas and descriptions
  const listToolsHandler = server._requestHandlers.get(ListToolsRequestSchema.shape.method.value);
  const { tools } = await listToolsHandler({ method: 'tools/list', params: {} });
  const listMsgTool = tools.find(t => t.name === 'mail.listMessages');
  const searchMsgTool = tools.find(t => t.name === 'mail.searchMessages');
  const getMsgTool = tools.find(t => t.name === 'mail.getMessage');
  assert.ok(listMsgTool && searchMsgTool && getMsgTool, 'existing tool names must be preserved');
  assert.match(listMsgTool.description, /headers only/i);
  assert.ok(listMsgTool.inputSchema.properties.includeBody);
  assert.ok(listMsgTool.inputSchema.properties.snippetLength);
  assert.ok(listMsgTool.inputSchema.properties.since);
  assert.ok(listMsgTool.inputSchema.properties.before);
  assert.ok(listMsgTool.inputSchema.properties.unreadOnly);
  assert.ok(searchMsgTool.inputSchema.properties.folderId);
  assert.ok(getMsgTool.inputSchema.properties.maxBodyChars);

  const callToolHandler = server._requestHandlers.get(CallToolRequestSchema.shape.method.value);
  const compactResp = await callToolHandler({
    method: 'tools/call',
    params: { name: 'mail.listMessages', arguments: { accountId: 'acc-1', folderId: 'INBOX', limit: 8 } },
  });
  const compactText = compactResp.content[0].text;
  const compactJson = JSON.parse(compactText);
  assert.equal(compactJson.items.length, 8);
  assert.ok(compactText.length < 12_000, `expected compact response <12KB, got ${compactText.length} chars`);
  assert.equal(compactJson.items[0].to[0].address, 'rob@example.com');
  assert.equal(compactJson.items[0].body, undefined);
  assert.equal(compactJson.items[0].htmlBody, undefined);

  const fullResp = await callToolHandler({
    method: 'tools/call',
    params: { name: 'mail.listMessages', arguments: { accountId: 'acc-1', folderId: 'INBOX', limit: 8, includeBody: true } },
  });
  assert.ok(fullResp.content[0].text.length > 300_000, 'includeBody: true should preserve full bodies');
});

test('htmlToPlainText and makeSnippet helpers handle entities, scripts, and whitespace', () => {
  const html = '<head><style>.a{color:red}</style></head><body><p>Hello&nbsp;&amp;&nbsp;Welcome&#33;</p><script>bad()</script><div>Line   2</div></body>';
  const text = htmlToPlainText(html);
  assert.ok(text.includes('Hello & Welcome!'));
  assert.ok(text.includes('Line 2'));
  assert.ok(!text.includes('color:red'));
  assert.ok(!text.includes('bad()'));
  assert.equal(makeSnippet(undefined, html, 50), 'Hello & Welcome! Line 2');
});
