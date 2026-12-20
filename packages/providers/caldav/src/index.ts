import { createDAVClient } from 'tsdav';
import type { DAVCalendar } from 'tsdav';
import type {
  AccountCredentials,
  ICalendarProvider,
  CalendarEvent,
  Calendar,
  ListEventsOptions,
  CreateEventInput,
  UpdateEventInput,
  PaginatedResult,
} from '@mcp-ecc/core';
import {
  DEFAULT_TIME_ZONE,
  buildIcs,
  extractAlarmMinutesBefore,
  parseIcsEvents,
  toCaldavUtcTimestamp,
} from './ics.js';

export {
  DEFAULT_TIME_ZONE,
  buildIcs,
  buildVTimezoneLines,
  extractAlarmMinutesBefore,
  formatIsoDateTimeWithOffset,
  formatIsoOffset,
  formatUtcMsInZone,
  getIanaOffsetMinutes,
  icsEscape,
  icsUnescape,
  isValidIanaTimeZone,
  parseIcsComponents,
  parseIcsDurationMs,
  parseIcsEvents,
  parseIcsLine,
  resolveIanaTimeZone,
  toCaldavUtcTimestamp,
  unfoldIcs,
  utcMsToWallClock,
  wallClockToUtcInIana,
} from './ics.js';

const DEFAULT_LIST_EVENTS_LIMIT = 50;

function extractDavText(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    if (typeof obj._cdata === 'string') return obj._cdata;
    if (typeof obj._text === 'string') return obj._text;
  }
  return undefined;
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`;
}

function overlapsTimeRange(ev: CalendarEvent, timeMin?: number, timeMax?: number): boolean {
  if (timeMin !== undefined) {
    if (ev.startAt === ev.endAt) {
      if (ev.startAt < timeMin) return false;
    } else if (ev.endAt <= timeMin) {
      return false;
    }
  }
  if (timeMax !== undefined) {
    if (ev.startAt >= timeMax) return false;
  }
  return true;
}

export class CalDAVProvider implements ICalendarProvider {
  private clientPromise: Promise<any> | null = null;
  private readonly username: string;

  constructor(private accountId: string, private credentials: AccountCredentials) {
    const config = credentials.config || {};
    const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');
    this.username = str(config.username) || str(config.email) || accountId;
  }

  private getServerUrl(): string {
    const url = this.credentials.config?.caldavUrl || this.credentials.config?.davUrl;
    return typeof url === 'string' ? url : '';
  }

  private async getClient(): Promise<any> {
    if (!this.clientPromise) {
      this.clientPromise = createDAVClient({
        serverUrl: this.getServerUrl(),
        credentials: {
          username: this.username,
          password: this.credentials.appPassword || '',
        },
        authMethod: 'Basic',
        defaultAccountType: 'caldav',
      });
    }
    return this.clientPromise;
  }

  private async getCalendars(): Promise<DAVCalendar[]> {
    const client = await this.getClient();
    const account = await client.createAccount({
      account: {
        serverUrl: this.getServerUrl(),
        accountType: 'caldav',
        credentials: {
          username: this.username,
          password: this.credentials.appPassword || '',
        },
      },
      loadCollections: false,
      loadObjects: false,
    });
    // tsdav's exported fetchCalendars is broken (raw propfind returns empty
    // props) — discover calendars via the client's working propfind instead.
    const res = await client.propfind({
      url: account.homeUrl || this.getServerUrl(),
      props: {
        'd:resourcetype': {},
        'd:displayname': {},
        'c:supported-calendar-component-set': {},
        'ca:calendar-color': {},
        'c:calendar-description': {},
      },
      depth: '1',
    });
    const cals: DAVCalendar[] = [];
    for (const r of res) {
      const rt = r.props?.resourcetype as Record<string, unknown> | undefined;
      if (!rt || !('calendar' in rt)) continue;
      const compSet = r.props?.supportedCalendarComponentSet as any;
      const comps: string[] = [];
      if (Array.isArray(compSet?.comp)) comps.push(...compSet.comp.map((c: any) => c?._attributes?.name));
      else if (compSet?.comp?._attributes?.name) comps.push(compSet.comp._attributes.name);
      cals.push({
        url: new URL(r.href || '', account.rootUrl || this.getServerUrl()).href,
        displayName: extractDavText(r.props?.displayname),
        description: extractDavText(r.props?.calendarDescription),
        calendarColor: extractDavText(r.props?.calendarColor),
        components: comps,
      });
    }
    return cals;
  }

  async listCalendars(): Promise<Calendar[]> {
    const cals = await this.getCalendars();
    return cals.map(cal => ({
      id: cal.url,
      name:
        typeof cal.displayName === 'string'
          ? cal.displayName
          : cal.url.split('/').filter(Boolean).pop() || 'Calendar',
      description: cal.description,
      color: cal.calendarColor,
      primary: false,
      accessRole: 'owner',
      createdAt: 0,
      updatedAt: 0,
    }));
  }

  async listEvents(
    calendarId: string,
    options: ListEventsOptions = {}
  ): Promise<PaginatedResult<CalendarEvent>> {
    const client = await this.getClient();
    const includeRaw = options.includeRaw === true;
    const limit = options.limit ?? DEFAULT_LIST_EVENTS_LIMIT;

    const timeRangeAttrs: Record<string, string> = {};
    if (typeof options.timeMin === 'number' && Number.isFinite(options.timeMin)) {
      timeRangeAttrs.start = toCaldavUtcTimestamp(options.timeMin);
    }
    if (typeof options.timeMax === 'number' && Number.isFinite(options.timeMax)) {
      timeRangeAttrs.end = toCaldavUtcTimestamp(options.timeMax);
    }

    const canExpand =
      typeof options.timeMin === 'number' &&
      Number.isFinite(options.timeMin) &&
      typeof options.timeMax === 'number' &&
      Number.isFinite(options.timeMax) &&
      options.timeMax > options.timeMin;

    const expandAttrs = canExpand
      ? {
          start: toCaldavUtcTimestamp(options.timeMin!),
          end: toCaldavUtcTimestamp(options.timeMax!),
        }
      : undefined;

    const filters = [
      {
        'comp-filter': {
          _attributes: { name: 'VCALENDAR' },
          'comp-filter': {
            _attributes: { name: 'VEVENT' },
            ...(Object.keys(timeRangeAttrs).length > 0
              ? { 'time-range': { _attributes: timeRangeAttrs } }
              : {}),
          },
        },
      },
    ];

    const runQuery = async (withExpand: boolean) =>
      client.calendarQuery({
        url: calendarId,
        props: {
          'd:getetag': {},
          'c:calendar-data':
            withExpand && expandAttrs
              ? { 'c:expand': { _attributes: expandAttrs } }
              : {},
        },
        filters,
        depth: '1',
      });

    let responses: any[];
    try {
      responses = await runQuery(Boolean(expandAttrs));
      // Some servers return an empty or error status when <c:expand> is rejected.
      if (expandAttrs && Array.isArray(responses) && responses.length > 0 && responses.every(r => r.status && r.status >= 400)) {
        responses = await runQuery(false);
      }
    } catch (err) {
      if (expandAttrs) {
        responses = await runQuery(false);
      } else {
        throw err;
      }
    }

    const baseUrl = ensureTrailingSlash(calendarId);
    const expandRange = canExpand
      ? { timeMin: options.timeMin!, timeMax: options.timeMax! }
      : undefined;

    const events: CalendarEvent[] = [];
    for (const r of responses || []) {
      if (r.status && r.status >= 400) continue;
      const ics = extractDavText(r.props?.calendarData);
      if (!ics) continue;
      const href = r.href || '';
      const url = href ? new URL(href, baseUrl).href : calendarId;
      const etag = extractDavText(r.props?.getetag);
      try {
        const parsed = parseIcsEvents(ics, url, { etag, includeRaw, expandRange });
        for (const ev of parsed) {
          if (!overlapsTimeRange(ev, options.timeMin, options.timeMax)) continue;
          events.push(ev);
        }
      } catch (e) {
        console.error(`Failed to parse calendar object ${href}:`, e);
      }
    }

    events.sort((a, b) => a.startAt - b.startAt);
    const offset = options.cursor ? Number(options.cursor) : 0;
    const items = limit > 0 ? events.slice(offset, offset + limit) : [];
    return {
      items,
      nextCursor: offset + items.length < events.length ? String(offset + items.length) : undefined,
      total: events.length,
    };
  }

  private async fetchObject(url: string): Promise<{ ics: string; etag?: string } | null> {
    const client = await this.getClient();
    const res = await client.davRequest({ url, init: { method: 'GET' } });
    const first = Array.isArray(res) ? res[0] : res;
    if (!first || (first.status && first.status >= 400)) return null;

    let etag: string | undefined;
    if (first.headers && typeof first.headers.get === 'function') {
      etag = first.headers.get('etag') || undefined;
    } else if (first.props?.getetag) {
      etag = extractDavText(first.props.getetag);
    }

    if (typeof first.raw === 'string' && first.raw.length > 0) {
      return { ics: first.raw, etag };
    }
    if (first.raw && typeof first.raw.text === 'function') {
      return { ics: await first.raw.text(), etag };
    }
    const text = (first as any).data || (first as any).body || (first as any).text;
    return typeof text === 'string' && text.length > 0 ? { ics: text, etag } : null;
  }

  async getEvent(calendarId: string, eventId: string): Promise<CalendarEvent> {
    const client = await this.getClient();
    const baseUrl = ensureTrailingSlash(calendarId);

    // Direct URL or .ics resource fetch
    if (/^https?:\/\//i.test(eventId) || eventId.endsWith('.ics')) {
      const targetUrl = /^https?:\/\//i.test(eventId) ? eventId : new URL(eventId, baseUrl).href;
      const fetched = await this.fetchObject(targetUrl);
      if (fetched) {
        const events = parseIcsEvents(fetched.ics, targetUrl, { etag: fetched.etag, includeRaw: true });
        if (events.length > 0) return events[0];
      }
    }

    // Fallback: CalDAV calendar-query by UID
    const responses = await client.calendarQuery({
      url: calendarId,
      props: { 'd:getetag': {}, 'c:calendar-data': {} },
      filters: [
        {
          'comp-filter': {
            _attributes: { name: 'VCALENDAR' },
            'comp-filter': {
              _attributes: { name: 'VEVENT' },
              'prop-filter': {
                _attributes: { name: 'UID' },
                'text-match': { _text: eventId },
              },
            },
          },
        },
      ],
      depth: '1',
    });

    for (const r of responses || []) {
      const ics = extractDavText(r.props?.calendarData);
      if (!ics) continue;
      const url = r.href ? new URL(r.href, baseUrl).href : eventId;
      const etag = extractDavText(r.props?.getetag);
      const events = parseIcsEvents(ics, url, { etag, includeRaw: true });
      if (events.length > 0) return events[0];
    }

    throw new Error(`Event not found: ${eventId}`);
  }

  async createEvent(calendarId: string, event: CreateEventInput): Promise<CalendarEvent> {
    const client = await this.getClient();
    const ics = buildIcs(event);
    const filename = `mcp-ecc-${Date.now()}.ics`;
    const url = `${ensureTrailingSlash(calendarId)}${filename}`;
    await client.createObject({
      url,
      data: ics,
      headers: { 'Content-Type': 'text/calendar; charset=utf-8' },
    });
    const parsed = parseIcsEvents(ics, url, { includeRaw: false });
    if (parsed.length === 0) {
      throw new Error('Failed to parse newly created ICS event');
    }
    return parsed[0];
  }

  async updateEvent(
    calendarId: string,
    eventId: string,
    patches: UpdateEventInput
  ): Promise<CalendarEvent> {
    const client = await this.getClient();
    const existing = await this.getEvent(calendarId, eventId);
    const existingIcs = existing.raw?.ics as string | undefined;
    const existingAlarm = existingIcs ? extractAlarmMinutesBefore(existingIcs) : undefined;

    const merged = {
      summary: patches.summary ?? existing.summary,
      description: patches.description !== undefined ? patches.description : existing.description,
      location: patches.location !== undefined ? patches.location : existing.location,
      startAt: patches.startAt ?? existing.startAt,
      endAt: patches.endAt ?? existing.endAt,
      allDay: patches.allDay ?? existing.allDay,
      attendees: patches.attendees !== undefined ? patches.attendees : existing.attendees,
      status: patches.status ?? existing.status,
      recurrenceRule:
        patches.recurrenceRule !== undefined ? patches.recurrenceRule : existing.recurrenceRule,
      timeZone: patches.timeZone ?? existing.tzid ?? DEFAULT_TIME_ZONE,
      alarmMinutesBefore:
        patches.alarmMinutesBefore !== undefined ? patches.alarmMinutesBefore : existingAlarm,
    };

    const uid = existing.uid || existingIcs?.match(/^UID:(.*)$/m)?.[1]?.trim();
    const ics = buildIcs(merged, uid);
    const targetUrl = (existing.raw?.url as string | undefined) || eventId;
    const resp = await client.updateObject({
      url: targetUrl,
      data: ics,
      etag: existing.raw?.etag as string | undefined,
      headers: { 'Content-Type': 'text/calendar; charset=utf-8' },
    });
    if (resp && resp.status && resp.status >= 400) {
      throw new Error(
        `CalDAV update failed: ${resp.status} ${resp.statusText || ''} ${
          typeof resp.raw === 'string' ? resp.raw.slice(0, 120) : ''
        }`
      );
    }
    const parsed = parseIcsEvents(ics, targetUrl, { includeRaw: false });
    if (parsed.length === 0) {
      throw new Error('Failed to parse updated ICS event');
    }
    return parsed[0];
  }

  async deleteEvent(calendarId: string, eventId: string): Promise<void> {
    const client = await this.getClient();
    const existing = await this.getEvent(calendarId, eventId);
    const targetUrl = (existing.raw?.url as string | undefined) || eventId;
    const resp = await client.deleteObject({
      url: targetUrl,
      etag: existing.raw?.etag as string | undefined,
    });
    if (resp && resp.status && resp.status >= 400) {
      throw new Error(
        `CalDAV delete failed: ${resp.status} ${resp.statusText || ''} ${
          typeof resp.raw === 'string' ? resp.raw.slice(0, 120) : ''
        }`
      );
    }
  }

  async freeBusy(
    calendarIds: string[],
    timeMin: number,
    timeMax: number
  ): Promise<Array<{ calendarId: string; busy: Array<{ start: number; end: number }> }>> {
    const results = [];
    for (const calendarId of calendarIds) {
      const events = (await this.listEvents(calendarId, { timeMin, timeMax, limit: 1000 })).items;
      results.push({
        calendarId,
        busy: events.map(e => ({ start: e.startAt, end: e.endAt })),
      });
    }
    return results;
  }
}
