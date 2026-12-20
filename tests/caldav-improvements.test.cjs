/**
 * Tests for CalDAV calendar-query REPORT + time-range + expand, parsed field projection,
 * accurate TZID / VTIMEZONE parsing, recurring events crossing DST transitions,
 * default limit: 50, and createEvent/updateEvent with timeZone + VALARM.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

// --- Configurable fake tsdav harness ---

const davState = {
  calendarQueryCalls: [],
  calendarQueryResponses: [],
  rejectExpandOnce: false,
  createdObjects: [],
  updatedObjects: [],
  fetchedByUrl: new Map(),
};

function resetDavState() {
  davState.calendarQueryCalls = [];
  davState.calendarQueryResponses = [];
  davState.rejectExpandOnce = false;
  davState.createdObjects = [];
  davState.updatedObjects = [];
  davState.fetchedByUrl = new Map();
}

const tsdavStub = {
  createDAVClient: async () => ({
    calendarQuery: async (params) => {
      davState.calendarQueryCalls.push(params);
      const hasExpand = Boolean(params?.props?.['c:calendar-data']?.['c:expand']);
      if (davState.rejectExpandOnce && hasExpand) {
        throw new Error('501 Not Implemented: expand unsupported');
      }
      return davState.calendarQueryResponses;
    },
    davRequest: async ({ url }) => {
      const entry = davState.fetchedByUrl.get(url);
      if (!entry) return [{ status: 404, raw: '' }];
      return [{ status: 200, raw: entry.ics, headers: { get: (k) => (k.toLowerCase() === 'etag' ? entry.etag : null) } }];
    },
    createObject: async (params) => {
      davState.createdObjects.push(params);
      return { status: 201 };
    },
    updateObject: async (params) => {
      davState.updatedObjects.push(params);
      return { status: 204 };
    },
    deleteObject: async () => ({ status: 204 }),
  }),
};

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === 'tsdav') return tsdavStub;
  return originalLoad.call(this, request, ...rest);
};
const {
  CalDAVProvider,
  buildIcs,
  parseIcsEvents,
} = require('../packages/providers/caldav/dist/index.js');
const { McpEccServer } = require('../packages/mcp-server/dist/index.js');
Module._load = originalLoad;

function makeProvider() {
  return new CalDAVProvider('cal-acc', {
    appPassword: 'secret',
    config: {
      email: 'rob@example.com',
      caldavUrl: 'https://caldav.example.com/dav/',
    },
  });
}

const CALENDAR_URL = 'https://caldav.example.com/dav/rob/personal/';

// --- Tests ---

test('calendar_listEvents: uses CalDAV calendar-query REPORT with time-range and expand, returns parsed fields only without raw ICS', async () => {
  resetDavState();
  const ics = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Test//EN',
    'BEGIN:VEVENT',
    'UID:evt-sydney-1',
    'DTSTART;TZID=Australia/Sydney:20261221T090000',
    'DTEND;TZID=Australia/Sydney:20261221T103000',
    'SUMMARY:Board Meeting\\, Q4',
    'LOCATION:Level 12\\, Sydney CBD',
    'DESCRIPTION:Long description that should not bloat list view',
    'STATUS:CONFIRMED',
    'ATTENDEE;CN="Jane Doe";PARTSTAT=ACCEPTED:mailto:jane@example.com',
    'ATTENDEE;CN=Bob Smith:mailto:bob@example.com',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  davState.calendarQueryResponses = [
    {
      href: '/dav/rob/personal/evt-sydney-1.ics',
      props: { getetag: '"etag-1"', calendarData: ics },
    },
  ];

  const provider = makeProvider();
  const timeMin = Date.parse('2026-12-20T00:00:00Z');
  const timeMax = Date.parse('2026-12-22T00:00:00Z');
  const res = await provider.listEvents(CALENDAR_URL, { timeMin, timeMax });

  assert.equal(davState.calendarQueryCalls.length, 1);
  const call = davState.calendarQueryCalls[0];
  assert.equal(call.url, CALENDAR_URL);
  assert.deepEqual(call.props['c:calendar-data']['c:expand']._attributes, {
    start: '20261220T000000Z',
    end: '20261222T000000Z',
  });
  assert.deepEqual(
    call.filters[0]['comp-filter']['comp-filter']['time-range']._attributes,
    { start: '20261220T000000Z', end: '20261222T000000Z' }
  );

  assert.equal(res.items.length, 1);
  const ev = res.items[0];
  assert.equal(ev.uid, 'evt-sydney-1');
  assert.equal(ev.summary, 'Board Meeting, Q4');
  assert.equal(ev.location, 'Level 12, Sydney CBD');
  // Dec 21 in Australia/Sydney is AEDT (+11:00)
  assert.equal(ev.start, '2026-12-21T09:00:00+11:00');
  assert.equal(ev.end, '2026-12-21T10:30:00+11:00');
  assert.equal(ev.startAt, Date.parse('2026-12-21T09:00:00+11:00'));
  assert.equal(ev.endAt, Date.parse('2026-12-21T10:30:00+11:00'));
  assert.equal(ev.tzid, 'Australia/Sydney');
  assert.equal(ev.allDay, false);
  assert.equal(ev.status, 'confirmed');
  assert.deepEqual(ev.attendees, [
    { name: 'Jane Doe', address: 'jane@example.com' },
    { name: 'Bob Smith', address: 'bob@example.com' },
  ]);
  assert.equal(ev.raw, undefined, 'raw ICS must be omitted by default');

  // includeRaw: true keeps raw ICS
  const withRaw = await provider.listEvents(CALENDAR_URL, { timeMin, timeMax, includeRaw: true });
  assert.ok(withRaw.items[0].raw?.ics.includes('BEGIN:VCALENDAR'));
  assert.equal(withRaw.items[0].raw?.etag, '"etag-1"');
});

test('DTSTART parsing handles VTIMEZONE (custom & Windows TZID), folded lines, DURATION, and all-day events', () => {
  // Custom non-IANA VTIMEZONE (no X-LIC-LOCATION, standard +09:30 / daylight +10:30)
  const customVtzIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VTIMEZONE',
    'TZID:Custom/SouthernZone',
    'BEGIN:STANDARD',
    'DTSTART:19700405T030000',
    'RRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=1SU',
    'TZOFFSETFROM:+1030',
    'TZOFFSETTO:+0930',
    'END:STANDARD',
    'BEGIN:DAYLIGHT',
    'DTSTART:19701004T020000',
    'RRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=1SU',
    'TZOFFSETFROM:+0930',
    'TZOFFSETTO:+1030',
    'END:DAYLIGHT',
    'END:VTIMEZONE',
    'BEGIN:VEVENT',
    'UID:custom-vtz-winter',
    'DTSTART;TZID=Custom/SouthernZone:20260615T140000',
    'DURATION:PT45M',
    'SUMMARY:Folded',
    '  Summary Title',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:windows-tz-summer',
    'DTSTART;TZID="AUS Eastern Standard Time":20260115T090000',
    'DTEND;TZID="AUS Eastern Standard Time":20260115T100000',
    'SUMMARY:Sydney Summer',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:all-day-1',
    'DTSTART;VALUE=DATE:20261225',
    'DTEND;VALUE=DATE:20261226',
    'SUMMARY:Christmas Day',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  const events = parseIcsEvents(customVtzIcs, `${CALENDAR_URL}mix.ics`);
  assert.equal(events.length, 3);

  const winter = events.find(e => e.uid === 'custom-vtz-winter');
  assert.equal(winter.start, '2026-06-15T14:00:00+09:30');
  assert.equal(winter.startAt, Date.parse('2026-06-15T14:00:00+09:30'));
  assert.equal(winter.endAt - winter.startAt, 45 * 60_000);
  assert.equal(winter.summary, 'Folded Summary Title');

  const summer = events.find(e => e.uid === 'windows-tz-summer');
  assert.equal(summer.tzid, 'Australia/Sydney');
  assert.equal(summer.start, '2026-01-15T09:00:00+11:00');
  assert.equal(summer.startAt, Date.parse('2026-01-15T09:00:00+11:00'));

  const allDay = events.find(e => e.uid === 'all-day-1');
  assert.equal(allDay.allDay, true);
  assert.equal(allDay.start, '2026-12-25');
  assert.equal(allDay.end, '2026-12-26');
});

test('recurring event crossing DST (AEDT +11:00 -> AEST +10:00 and AEST -> AEDT): preserves local wall-clock time and shifts UTC offset accurately', async () => {
  resetDavState();
  // Australia/Sydney DST ends Sunday 5 April 2026 at 03:00 AEDT -> 02:00 AEST.
  // Daily 09:00 standup from 3 April to 7 April with an EXDATE on 6 April and a moved override on 7 April.
  const recurringAprIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:standup-dst-apr',
    'DTSTART;TZID=Australia/Sydney:20260403T090000',
    'DTEND;TZID=Australia/Sydney:20260403T093000',
    'RRULE:FREQ=DAILY;COUNT=5',
    'EXDATE;TZID=Australia/Sydney:20260406T090000',
    'SUMMARY:Daily Standup',
    'LOCATION:Zoom',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:standup-dst-apr',
    'RECURRENCE-ID;TZID=Australia/Sydney:20260407T090000',
    'DTSTART;TZID=Australia/Sydney:20260407T103000',
    'DTEND;TZID=Australia/Sydney:20260407T110000',
    'SUMMARY:Daily Standup (Moved)',
    'LOCATION:Boardroom',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  // Simulate server that rejects <c:expand> so fallback + client-side RRULE expansion runs
  davState.rejectExpandOnce = true;
  davState.calendarQueryResponses = [
    { href: '/dav/rob/personal/standup.ics', props: { getetag: '"e1"', calendarData: recurringAprIcs } },
  ];

  const provider = makeProvider();
  const res = await provider.listEvents(CALENDAR_URL, {
    timeMin: Date.parse('2026-04-03T00:00:00+11:00'),
    timeMax: Date.parse('2026-04-08T00:00:00+10:00'),
  });

  // First call attempted expand; second call retried without expand
  assert.equal(davState.calendarQueryCalls.length, 2);
  assert.equal(res.items.length, 4, 'Apr 3, 4, 5, and moved Apr 7 (Apr 6 excluded by EXDATE)');

  const [apr3, apr4, apr5, apr7] = res.items;
  assert.equal(apr3.start, '2026-04-03T09:00:00+11:00');
  assert.equal(apr4.start, '2026-04-04T09:00:00+11:00');
  assert.equal(apr5.start, '2026-04-05T09:00:00+10:00');
  assert.equal(apr5.end, '2026-04-05T09:30:00+10:00');
  assert.equal(apr5.recurrenceId, '2026-04-05T09:00:00+10:00');
  // 25 hours elapsed in UTC between Apr 4 09:00+11:00 and Apr 5 09:00+10:00
  assert.equal(apr5.startAt - apr4.startAt, 25 * 3600_000);

  // Moved override on Apr 7
  assert.equal(apr7.summary, 'Daily Standup (Moved)');
  assert.equal(apr7.start, '2026-04-07T10:30:00+10:00');
  assert.equal(apr7.recurrenceId, '2026-04-07T09:00:00+10:00');

  // Spring-forward: Australia/Sydney DST starts Sunday 4 October 2026 at 02:00 AEST -> 03:00 AEDT.
  const recurringOctIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:standup-dst-oct',
    'DTSTART;TZID=Australia/Sydney:20261003T090000',
    'DTEND;TZID=Australia/Sydney:20261003T093000',
    'RRULE:FREQ=DAILY;COUNT=2',
    'SUMMARY:Spring Standup',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  const octEvents = parseIcsEvents(recurringOctIcs, `${CALENDAR_URL}oct.ics`, {
    expandRange: {
      timeMin: Date.parse('2026-10-02T00:00:00Z'),
      timeMax: Date.parse('2026-10-06T00:00:00Z'),
    },
  });
  assert.equal(octEvents.length, 2);
  assert.equal(octEvents[0].start, '2026-10-03T09:00:00+10:00');
  assert.equal(octEvents[1].start, '2026-10-04T09:00:00+11:00');
  // 23 hours elapsed in UTC across spring-forward
  assert.equal(octEvents[1].startAt - octEvents[0].startAt, 23 * 3600_000);
});

test('calendar_listEvents: server-expanded multi-VEVENT calendar-data returns every expanded instance', async () => {
  resetDavState();
  const serverExpandedIcs = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:weekly-sync',
    'RECURRENCE-ID;TZID=Australia/Sydney:20260404T090000',
    'DTSTART;TZID=Australia/Sydney:20260404T090000',
    'DTEND;TZID=Australia/Sydney:20260404T100000',
    'SUMMARY:Weekly Sync',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:weekly-sync',
    'RECURRENCE-ID;TZID=Australia/Sydney:20260411T090000',
    'DTSTART;TZID=Australia/Sydney:20260411T090000',
    'DTEND;TZID=Australia/Sydney:20260411T100000',
    'SUMMARY:Weekly Sync',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  davState.calendarQueryResponses = [
    { href: '/dav/rob/personal/weekly.ics', props: { getetag: '"w1"', calendarData: serverExpandedIcs } },
  ];

  const provider = makeProvider();
  const res = await provider.listEvents(CALENDAR_URL, {
    timeMin: Date.parse('2026-04-01T00:00:00Z'),
    timeMax: Date.parse('2026-04-15T00:00:00Z'),
  });
  assert.equal(res.items.length, 2);
  assert.equal(res.items[0].start, '2026-04-04T09:00:00+11:00');
  assert.equal(res.items[1].start, '2026-04-11T09:00:00+10:00');
  assert.equal(res.items[0].recurrenceId, '2026-04-04T09:00:00+11:00');
  assert.equal(res.items[1].recurrenceId, '2026-04-11T09:00:00+10:00');
});

test('calendar_listEvents: default limit is 50 with pagination cursor', async () => {
  resetDavState();
  davState.calendarQueryResponses = Array.from({ length: 65 }, (_, i) => {
    const startMs = Date.UTC(2026, 11, 1, 0, 0, 0) + i * 3600_000;
    const endMs = startMs + 1800_000;
    return {
      href: `/dav/rob/personal/ev-${i}.ics`,
      props: {
        getetag: `"e-${i}"`,
        calendarData: buildIcs({ summary: `Event ${i}`, startAt: startMs, endAt: endMs }, `uid-${i}`),
      },
    };
  });

  const provider = makeProvider();
  const page1 = await provider.listEvents(CALENDAR_URL);
  assert.equal(page1.items.length, 50);
  assert.equal(page1.total, 65);
  assert.equal(page1.nextCursor, '50');

  const page2 = await provider.listEvents(CALENDAR_URL, { cursor: page1.nextCursor });
  assert.equal(page2.items.length, 15);
  assert.equal(page2.nextCursor, undefined);
});

test('calendar_createEvent & updateEvent: write TZID-qualified DTSTART/DTEND (default Australia/Sydney, not UTC Z) and optional VALARM', async () => {
  resetDavState();
  const provider = makeProvider();

  // 2026-12-21 09:00 Australia/Sydney (+11:00) -> 2026-12-20T22:00:00Z
  const startAt = Date.parse('2026-12-21T09:00:00+11:00');
  const endAt = Date.parse('2026-12-21T10:00:00+11:00');

  const created = await provider.createEvent(CALENDAR_URL, {
    summary: 'Dentist',
    location: 'George St',
    startAt,
    endAt,
    alarmMinutesBefore: 15,
  });

  assert.equal(davState.createdObjects.length, 1);
  const createdIcs = davState.createdObjects[0].data;
  assert.match(createdIcs, /BEGIN:VTIMEZONE[\s\S]*TZID:Australia\/Sydney[\s\S]*END:VTIMEZONE/);
  assert.match(createdIcs, /DTSTART;TZID=Australia\/Sydney:20261221T090000\r\n/);
  assert.match(createdIcs, /DTEND;TZID=Australia\/Sydney:20261221T100000\r\n/);
  assert.doesNotMatch(createdIcs, /DTSTART:.*Z/);
  assert.doesNotMatch(createdIcs, /DTEND:.*Z/);
  assert.match(createdIcs, /BEGIN:VALARM\r\nACTION:DISPLAY\r\nDESCRIPTION:Reminder\r\nTRIGGER:-PT15M\r\nEND:VALARM/);

  assert.equal(created.tzid, 'Australia/Sydney');
  assert.equal(created.start, '2026-12-21T09:00:00+11:00');
  assert.equal(created.startAt, startAt);

  // Update with a custom IANA timezone and new VALARM
  const eventUrl = davState.createdObjects[0].url;
  davState.fetchedByUrl.set(eventUrl, { ics: createdIcs, etag: '"etag-created"' });

  const updatedStart = Date.parse('2026-12-21T14:00:00-05:00');
  const updatedEnd = Date.parse('2026-12-21T15:00:00-05:00');
  const updated = await provider.updateEvent(CALENDAR_URL, eventUrl, {
    summary: 'Dentist (NYC Call)',
    startAt: updatedStart,
    endAt: updatedEnd,
    timeZone: 'America/New_York',
    alarmMinutesBefore: 30,
  });

  assert.equal(davState.updatedObjects.length, 1);
  const updatedIcs = davState.updatedObjects[0].data;
  assert.match(updatedIcs, /DTSTART;TZID=America\/New_York:20261221T140000\r\n/);
  assert.match(updatedIcs, /DTEND;TZID=America\/New_York:20261221T150000\r\n/);
  assert.match(updatedIcs, /TRIGGER:-PT30M/);
  assert.equal(updated.tzid, 'America/New_York');
  assert.equal(updated.start, '2026-12-21T14:00:00-05:00');
  assert.equal(updated.startAt, updatedStart);
});

test('MCP server integration: calendar tools expose new optional params, drop raw by default, and keep existing names', async () => {
  resetDavState();
  const startAt = Date.parse('2026-12-21T09:00:00+11:00');
  const endAt = Date.parse('2026-12-21T10:00:00+11:00');
  davState.calendarQueryResponses = [
    {
      href: '/dav/rob/personal/e1.ics',
      props: {
        getetag: '"e1"',
        calendarData: buildIcs({ summary: 'Coffee', location: 'Cafe', startAt, endAt }, 'uid-coffee'),
      },
    },
  ];

  const fakeStorage = {
    getAccount: async (id) => ({
      id,
      ownerId: 'u1',
      provider: 'caldav',
      name: 'CalDAV',
      slug: 'caldav',
      email: 'rob@example.com',
      credentials: {
        appPassword: 'secret',
        config: { caldavUrl: 'https://caldav.example.com/dav/' },
      },
      status: 'active',
      health: 'healthy',
      createdAt: 0,
      updatedAt: 0,
    }),
  };

  const mcp = new McpEccServer(fakeStorage, 'u1');
  const server = mcp.getServer();

  const listToolsHandler = server._requestHandlers.get(ListToolsRequestSchema.shape.method.value);
  const { tools } = await listToolsHandler({ method: 'tools/list', params: {} });
  const listEvtTool = tools.find(t => t.name === 'calendar.listEvents');
  const createEvtTool = tools.find(t => t.name === 'calendar.createEvent');
  const updateEvtTool = tools.find(t => t.name === 'calendar.updateEvent');
  assert.ok(listEvtTool && createEvtTool && updateEvtTool);
  assert.ok(listEvtTool.inputSchema.properties.includeRaw);
  assert.ok(createEvtTool.inputSchema.properties.timeZone);
  assert.ok(createEvtTool.inputSchema.properties.alarmMinutesBefore);
  assert.ok(updateEvtTool.inputSchema.properties.timeZone);
  assert.ok(updateEvtTool.inputSchema.properties.alarmMinutesBefore);

  const callToolHandler = server._requestHandlers.get(CallToolRequestSchema.shape.method.value);
  const listResp = await callToolHandler({
    method: 'tools/call',
    params: {
      name: 'calendar.listEvents',
      arguments: {
        accountId: 'cal-1',
        calendarId: CALENDAR_URL,
        timeMin: startAt - 3600_000,
        timeMax: endAt + 3600_000,
      },
    },
  });
  const parsed = JSON.parse(listResp.content[0].text);
  assert.equal(parsed.items.length, 1);
  assert.equal(parsed.items[0].uid, 'uid-coffee');
  assert.equal(parsed.items[0].start, '2026-12-21T09:00:00+11:00');
  assert.equal(parsed.items[0].raw, undefined);
  assert.equal(parsed.items[0].description, undefined);

  // Create via MCP tool with timeZone + alarmMinutesBefore
  await callToolHandler({
    method: 'tools/call',
    params: {
      name: 'calendar.createEvent',
      arguments: {
        accountId: 'cal-1',
        calendarId: CALENDAR_URL,
        summary: 'Reminder Test',
        startAt,
        endAt,
        timeZone: 'Australia/Sydney',
        alarmMinutesBefore: 10,
      },
    },
  });
  assert.equal(davState.createdObjects.length, 1);
  assert.match(davState.createdObjects[0].data, /DTSTART;TZID=Australia\/Sydney:20261221T090000/);
  assert.match(davState.createdObjects[0].data, /TRIGGER:-PT10M/);
});
