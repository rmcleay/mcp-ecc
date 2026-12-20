import type { CalendarEvent, CreateEventInput, EmailAddress } from '@mcp-ecc/core';

export const DEFAULT_TIME_ZONE = 'Australia/Sydney';

const WINDOWS_TO_IANA: Record<string, string> = {
  'aus eastern standard time': 'Australia/Sydney',
  'e. australia standard time': 'Australia/Brisbane',
  'cen. australia standard time': 'Australia/Adelaide',
  'aus central standard time': 'Australia/Darwin',
  'w. australia standard time': 'Australia/Perth',
  'tasmania standard time': 'Australia/Hobart',
  'lord howe standard time': 'Australia/Lord_Howe',
  'new zealand standard time': 'Pacific/Auckland',
  'utc': 'UTC',
  'gmt': 'UTC',
  'gmt standard time': 'Europe/London',
  'greenwich standard time': 'UTC',
  'w. europe standard time': 'Europe/Berlin',
  'romance standard time': 'Europe/Paris',
  'central europe standard time': 'Europe/Budapest',
  'central european standard time': 'Europe/Warsaw',
  'eastern standard time': 'America/New_York',
  'us eastern standard time': 'America/Indianapolis',
  'central standard time': 'America/Chicago',
  'mountain standard time': 'America/Denver',
  'pacific standard time': 'America/Los_Angeles',
  'alaskan standard time': 'America/Anchorage',
  'hawaiian standard time': 'Pacific/Honolulu',
  'india standard time': 'Asia/Kolkata',
  'singapore standard time': 'Asia/Singapore',
  'china standard time': 'Asia/Shanghai',
  'tokyo standard time': 'Asia/Tokyo',
  'korea standard time': 'Asia/Seoul',
  'arabian standard time': 'Asia/Dubai',
};

const WEEKDAY_MAP: Record<string, number> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
};

const pad2 = (n: number): string => String(Math.trunc(n)).padStart(2, '0');
const pad4 = (n: number): string => String(Math.trunc(n)).padStart(4, '0');

export interface LocalDateTime {
  year: number;
  month: number; // 1-12
  day: number; // 1-31
  hour: number; // 0-23
  minute: number; // 0-59
  second: number; // 0-59
}

export interface IcsProperty {
  name: string;
  params: Record<string, string>;
  value: string;
}

export interface IcsComponent {
  name: string;
  properties: IcsProperty[];
  children: IcsComponent[];
}

interface VTimezoneObservance {
  kind: 'STANDARD' | 'DAYLIGHT';
  dtstart: LocalDateTime;
  offsetFromMinutes: number;
  offsetToMinutes: number;
  rrule?: string;
}

interface ParsedVTimezone {
  tzid: string;
  licLocation?: string;
  observances: VTimezoneObservance[];
}

/** Validate an IANA timezone name via Intl.DateTimeFormat. */
export function isValidIanaTimeZone(tz: string): boolean {
  if (!tz || typeof tz !== 'string') return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Resolve a TZID string to a valid IANA timezone if possible. */
export function resolveIanaTimeZone(
  rawTzid: string | undefined,
  vtimezones?: Map<string, ParsedVTimezone>
): string | undefined {
  if (!rawTzid) return undefined;
  const cleaned = rawTzid.trim().replace(/^"(.*)"$/, '$1');
  if (!cleaned) return undefined;

  if (isValidIanaTimeZone(cleaned)) return cleaned;

  const lower = cleaned.toLowerCase();
  if (WINDOWS_TO_IANA[lower]) return WINDOWS_TO_IANA[lower];

  // Strip vendor prefixes like `/mozilla.org/20050126_1/Australia/Sydney`
  const ianaTail = cleaned.match(/([A-Za-z_]+\/[A-Za-z0-9_+-]+(?:\/[A-Za-z0-9_+-]+)?)$/);
  if (ianaTail && isValidIanaTimeZone(ianaTail[1])) {
    return ianaTail[1];
  }

  // Check VTIMEZONE X-LIC-LOCATION if present
  const vtz = vtimezones?.get(cleaned) || vtimezones?.get(lower);
  if (vtz?.licLocation) {
    const lic = vtz.licLocation.trim();
    if (isValidIanaTimeZone(lic)) return lic;
  }

  return undefined;
}

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function getDtf(timeZone: string): Intl.DateTimeFormat {
  let dtf = dtfCache.get(timeZone);
  if (!dtf) {
    dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    dtfCache.set(timeZone, dtf);
  }
  return dtf;
}

/** Get wall-clock parts for a UTC instant in an IANA timezone. */
export function utcMsToWallClock(utcMs: number, timeZone: string): LocalDateTime {
  const parts = getDtf(timeZone).formatToParts(new Date(utcMs));
  let year = 0;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const p of parts) {
    if (p.type === 'year') year = Number(p.value);
    else if (p.type === 'month') month = Number(p.value);
    else if (p.type === 'day') day = Number(p.value);
    else if (p.type === 'hour') hour = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
  }
  return { year, month, day, hour, minute, second };
}

/** Return the UTC offset in minutes (east positive, e.g. +660 for +11:00) at `utcMs`. */
export function getIanaOffsetMinutes(utcMs: number, timeZone: string): number {
  const roundedSecMs = Math.floor(utcMs / 1000) * 1000;
  const wall = utcMsToWallClock(roundedSecMs, timeZone);
  const asUtcMs = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
  return Math.round((asUtcMs - roundedSecMs) / 60_000);
}

/**
 * Convert a local wall-clock date/time in an IANA timezone to its exact UTC epoch ms
 * and UTC offset in minutes, handling DST fall-back and spring-forward transitions per RFC 5545.
 */
export function wallClockToUtcInIana(
  local: LocalDateTime,
  timeZone: string
): { utcMs: number; offsetMinutes: number; wall: LocalDateTime } {
  const wallAsUtc = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour,
    local.minute,
    local.second
  );

  // Probe around the target local time (off-by-1-day window covers any DST jump).
  const offBefore = getIanaOffsetMinutes(wallAsUtc - 12 * 3600_000, timeZone);
  const offAfter = getIanaOffsetMinutes(wallAsUtc + 12 * 3600_000, timeZone);

  const candBefore = wallAsUtc - offBefore * 60_000;
  const candAfter = wallAsUtc - offAfter * 60_000;

  const sameWall = (a: LocalDateTime, b: LocalDateTime) =>
    a.year === b.year &&
    a.month === b.month &&
    a.day === b.day &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    a.second === b.second;

  const wBefore = utcMsToWallClock(candBefore, timeZone);
  const wAfter = utcMsToWallClock(candAfter, timeZone);
  const matchBefore = sameWall(wBefore, local);
  const matchAfter = sameWall(wAfter, local);

  if (matchBefore && matchAfter) {
    // Ambiguous fall-back hour: RFC 5545 specifies the first (earlier) occurrence.
    const utcMs = Math.min(candBefore, candAfter);
    const offsetMinutes = getIanaOffsetMinutes(utcMs, timeZone);
    return { utcMs, offsetMinutes, wall: local };
  }
  if (matchBefore) {
    return { utcMs: candBefore, offsetMinutes: offBefore, wall: local };
  }
  if (matchAfter) {
    return { utcMs: candAfter, offsetMinutes: offAfter, wall: local };
  }

  // Non-existent spring-forward gap: use the pre-transition offset so wall-clock advances into DST.
  const utcMs = candBefore;
  const actualOffset = getIanaOffsetMinutes(utcMs, timeZone);
  const actualWall = utcMsToWallClock(utcMs, timeZone);
  return { utcMs, offsetMinutes: actualOffset, wall: actualWall };
}

/** Format an offset in minutes as `+HH:MM` / `-HH:MM`. */
export function formatIsoOffset(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(Math.round(offsetMinutes));
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `${sign}${pad2(h)}:${pad2(m)}`;
}

/** Format an offset in minutes as ICS `+HHMM` / `-HHMM`. */
function formatIcsOffset(offsetMinutes: number): string {
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(Math.round(offsetMinutes));
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  return `${sign}${pad2(h)}${pad2(m)}`;
}

/** Format a local wall-clock and offset as ISO 8601 (`YYYY-MM-DDTHH:mm:ss+HH:MM`). */
export function formatIsoDateTimeWithOffset(local: LocalDateTime, offsetMinutes: number): string {
  return (
    `${pad4(local.year)}-${pad2(local.month)}-${pad2(local.day)}` +
    `T${pad2(local.hour)}:${pad2(local.minute)}:${pad2(local.second)}` +
    formatIsoOffset(offsetMinutes)
  );
}

/** Format a UTC epoch ms in an IANA timezone as ISO 8601 with offset. */
export function formatUtcMsInZone(utcMs: number, timeZone: string): string {
  const wall = utcMsToWallClock(utcMs, timeZone);
  const offsetMinutes = getIanaOffsetMinutes(utcMs, timeZone);
  return formatIsoDateTimeWithOffset(wall, offsetMinutes);
}

/** Format a UTC epoch ms as compact CalDAV UTC timestamp (`YYYYMMDDTHHMMSSZ`). */
export function toCaldavUtcTimestamp(ms: number): string {
  const d = new Date(ms);
  return (
    `${pad4(d.getUTCFullYear())}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}` +
    `T${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}Z`
  );
}

function formatIcsLocalDateTime(local: LocalDateTime): string {
  return (
    `${pad4(local.year)}${pad2(local.month)}${pad2(local.day)}` +
    `T${pad2(local.hour)}${pad2(local.minute)}${pad2(local.second)}`
  );
}

// --- RFC 5545 Unfolding / Escaping / Parsing ---

export function unfoldIcs(ics: string): string {
  return ics.replace(/\r\n[ \t]/g, '').replace(/\n[ \t]/g, '');
}

export function icsEscape(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

export function icsUnescape(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    if (value[i] === '\\' && i + 1 < value.length) {
      const next = value[i + 1];
      if (next === 'n' || next === 'N') out += '\n';
      else if (next === ',') out += ',';
      else if (next === ';') out += ';';
      else if (next === '\\') out += '\\';
      else out += next;
      i++;
    } else {
      out += value[i];
    }
  }
  return out;
}

/** Parse one unfolded ICS content line into `{ name, params, value }`. */
export function parseIcsLine(line: string): IcsProperty | null {
  let inQuotes = false;
  let colonIdx = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ':' && !inQuotes) {
      colonIdx = i;
      break;
    }
  }
  if (colonIdx <= 0) return null;

  const head = line.slice(0, colonIdx);
  const value = line.slice(colonIdx + 1);

  // Split head on unquoted semicolons
  const parts: string[] = [];
  let current = '';
  inQuotes = false;
  for (let i = 0; i < head.length; i++) {
    const ch = head[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
    } else if (ch === ';' && !inQuotes) {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);

  const name = parts[0].trim().toUpperCase();
  if (!name) return null;

  const params: Record<string, string> = {};
  for (let i = 1; i < parts.length; i++) {
    const eq = parts[i].indexOf('=');
    if (eq <= 0) continue;
    const key = parts[i].slice(0, eq).trim().toUpperCase();
    let val = parts[i].slice(eq + 1).trim();
    if (val.startsWith('"') && val.endsWith('"') && val.length >= 2) {
      val = val.slice(1, -1);
    }
    params[key] = val;
  }

  return { name, params, value };
}

/** Parse an ICS document into a component tree. */
export function parseIcsComponents(data: string): IcsComponent[] {
  const unfolded = unfoldIcs(data);
  const lines = unfolded.split(/\r?\n/);
  const roots: IcsComponent[] = [];
  const stack: IcsComponent[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const prop = parseIcsLine(line);
    if (!prop) continue;

    if (prop.name === 'BEGIN') {
      const comp: IcsComponent = {
        name: prop.value.trim().toUpperCase(),
        properties: [],
        children: [],
      };
      if (stack.length > 0) {
        stack[stack.length - 1].children.push(comp);
      } else {
        roots.push(comp);
      }
      stack.push(comp);
    } else if (prop.name === 'END') {
      const closing = prop.value.trim().toUpperCase();
      while (stack.length > 0) {
        const popped = stack.pop()!;
        if (popped.name === closing) break;
      }
    } else if (stack.length > 0) {
      stack[stack.length - 1].properties.push(prop);
    }
  }

  return roots;
}

function getProp(comp: IcsComponent, name: string): IcsProperty | undefined {
  const upper = name.toUpperCase();
  return comp.properties.find(p => p.name === upper);
}

function getProps(comp: IcsComponent, name: string): IcsProperty[] {
  const upper = name.toUpperCase();
  return comp.properties.filter(p => p.name === upper);
}

// --- VTIMEZONE parsing & custom offset evaluation ---

function parseIcsOffsetToMinutes(raw: string): number {
  const m = raw.trim().match(/^([+-])(\d{2})(\d{2})(?:\d{2})?$/);
  if (!m) return 0;
  const sign = m[1] === '-' ? -1 : 1;
  return sign * (Number(m[2]) * 60 + Number(m[3]));
}

function parseRawLocalDateTime(raw: string): LocalDateTime | null {
  const m = raw.trim().match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?/);
  if (!m) return null;
  return {
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
    hour: m[4] !== undefined ? Number(m[4]) : 0,
    minute: m[5] !== undefined ? Number(m[5]) : 0,
    second: m[6] !== undefined ? Number(m[6]) : 0,
  };
}

function parseVTimezones(vcalendar: IcsComponent): Map<string, ParsedVTimezone> {
  const map = new Map<string, ParsedVTimezone>();
  for (const child of vcalendar.children) {
    if (child.name !== 'VTIMEZONE') continue;
    const tzid = getProp(child, 'TZID')?.value.trim();
    if (!tzid) continue;
    const licLocation = getProp(child, 'X-LIC-LOCATION')?.value.trim();
    const observances: VTimezoneObservance[] = [];

    for (const sub of child.children) {
      if (sub.name !== 'STANDARD' && sub.name !== 'DAYLIGHT') continue;
      const dtstartRaw = getProp(sub, 'DTSTART')?.value;
      const offsetFromRaw = getProp(sub, 'TZOFFSETFROM')?.value;
      const offsetToRaw = getProp(sub, 'TZOFFSETTO')?.value;
      if (!dtstartRaw || !offsetFromRaw || !offsetToRaw) continue;
      const dtstart = parseRawLocalDateTime(dtstartRaw);
      if (!dtstart) continue;
      observances.push({
        kind: sub.name,
        dtstart,
        offsetFromMinutes: parseIcsOffsetToMinutes(offsetFromRaw),
        offsetToMinutes: parseIcsOffsetToMinutes(offsetToRaw),
        rrule: getProp(sub, 'RRULE')?.value.trim(),
      });
    }

    const parsed: ParsedVTimezone = { tzid, licLocation, observances };
    map.set(tzid, parsed);
    map.set(tzid.toLowerCase(), parsed);
  }
  return map;
}

/** Find the Nth weekday (e.g. 1SU = first Sunday, -1SU = last Sunday) of a given year/month. */
function nthWeekdayOfMonth(year: number, month: number, weekday: number, ordinal: number): number | null {
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (ordinal > 0) {
    const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    const delta = (weekday - firstDow + 7) % 7;
    const day = 1 + delta + (ordinal - 1) * 7;
    return day <= daysInMonth ? day : null;
  }
  if (ordinal < 0) {
    const lastDow = new Date(Date.UTC(year, month - 1, daysInMonth)).getUTCDay();
    const delta = (lastDow - weekday + 7) % 7;
    const day = daysInMonth - delta + (ordinal + 1) * 7;
    return day >= 1 ? day : null;
  }
  return null;
}

/** Compute the UTC transition instant of a VTIMEZONE observance in a given year. */
function vtimezoneTransitionUtcMs(obs: VTimezoneObservance, year: number): number | null {
  if (!obs.rrule) {
    const wallUtc = Date.UTC(
      obs.dtstart.year,
      obs.dtstart.month - 1,
      obs.dtstart.day,
      obs.dtstart.hour,
      obs.dtstart.minute,
      obs.dtstart.second
    );
    return wallUtc - obs.offsetFromMinutes * 60_000;
  }

  if (year < obs.dtstart.year) return null;
  const parts = parseRruleParts(obs.rrule);
  const month = parts.byMonth?.[0] ?? obs.dtstart.month;
  let day = obs.dtstart.day;

  if (parts.byDay && parts.byDay.length > 0) {
    const spec = parts.byDay[0];
    const resolved = nthWeekdayOfMonth(year, month, spec.weekday, spec.ordinal ?? 1);
    if (resolved !== null) day = resolved;
  } else if (parts.byMonthDay && parts.byMonthDay.length > 0) {
    day = parts.byMonthDay[0];
  }

  const wallUtc = Date.UTC(year, month - 1, day, obs.dtstart.hour, obs.dtstart.minute, obs.dtstart.second);
  return wallUtc - obs.offsetFromMinutes * 60_000;
}

/** Evaluate a custom VTIMEZONE (with no IANA equivalent) for a local wall-clock time. */
function wallClockToUtcInVTimezone(
  local: LocalDateTime,
  vtz: ParsedVTimezone
): { utcMs: number; offsetMinutes: number } {
  const wallAsUtc = Date.UTC(
    local.year,
    local.month - 1,
    local.day,
    local.hour,
    local.minute,
    local.second
  );

  const transitions: Array<{ utcMs: number; offsetToMinutes: number }> = [];
  for (const obs of vtz.observances) {
    if (!obs.rrule) {
      const t = vtimezoneTransitionUtcMs(obs, obs.dtstart.year);
      if (t !== null) transitions.push({ utcMs: t, offsetToMinutes: obs.offsetToMinutes });
    } else {
      for (let y = local.year - 1; y <= local.year + 1; y++) {
        const t = vtimezoneTransitionUtcMs(obs, y);
        if (t !== null) transitions.push({ utcMs: t, offsetToMinutes: obs.offsetToMinutes });
      }
    }
  }

  transitions.sort((a, b) => a.utcMs - b.utcMs);
  if (transitions.length === 0) {
    return { utcMs: wallAsUtc, offsetMinutes: 0 };
  }

  let active = transitions[0];
  for (const tr of transitions) {
    const candidateUtc = wallAsUtc - tr.offsetToMinutes * 60_000;
    if (tr.utcMs <= candidateUtc) {
      active = tr;
    }
  }
  return {
    utcMs: wallAsUtc - active.offsetToMinutes * 60_000,
    offsetMinutes: active.offsetToMinutes,
  };
}

// --- ICS Date/DateTime/Duration parsing ---

interface ParsedIcsDateTime {
  utcMs: number;
  iso: string;
  allDay: boolean;
  tzid?: string;
  local?: LocalDateTime;
  isUtc?: boolean;
}

function parseIcsDateTimeProp(
  prop: IcsProperty,
  vtimezones: Map<string, ParsedVTimezone>
): ParsedIcsDateTime | null {
  const raw = prop.value.trim();
  if (!raw) return null;

  const valueType = (prop.params.VALUE || '').toUpperCase();
  const rawTzid = prop.params.TZID;

  // All-day DATE: YYYYMMDD
  const dateOnlyMatch = raw.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (valueType === 'DATE' || dateOnlyMatch) {
    const m = raw.match(/^(\d{4})(\d{2})(\d{2})/);
    if (!m) return null;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    return {
      utcMs: Date.UTC(year, month - 1, day),
      iso: `${pad4(year)}-${pad2(month)}-${pad2(day)}`,
      allDay: true,
      local: { year, month, day, hour: 0, minute: 0, second: 0 },
    };
  }

  const dtMatch = raw.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/i);
  if (!dtMatch) return null;

  const local: LocalDateTime = {
    year: Number(dtMatch[1]),
    month: Number(dtMatch[2]),
    day: Number(dtMatch[3]),
    hour: Number(dtMatch[4]),
    minute: Number(dtMatch[5]),
    second: Number(dtMatch[6]),
  };
  const isUtc = Boolean(dtMatch[7]);

  if (isUtc) {
    const utcMs = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
    return {
      utcMs,
      iso: `${pad4(local.year)}-${pad2(local.month)}-${pad2(local.day)}T${pad2(local.hour)}:${pad2(local.minute)}:${pad2(local.second)}Z`,
      allDay: false,
      tzid: 'UTC',
      local,
      isUtc: true,
    };
  }

  if (rawTzid) {
    const iana = resolveIanaTimeZone(rawTzid, vtimezones);
    if (iana) {
      const { utcMs, offsetMinutes, wall } = wallClockToUtcInIana(local, iana);
      return {
        utcMs,
        iso: formatIsoDateTimeWithOffset(wall, offsetMinutes),
        allDay: false,
        tzid: iana,
        local: wall,
      };
    }

    const cleanedTzid = rawTzid.trim().replace(/^"(.*)"$/, '$1');
    const vtz = vtimezones.get(cleanedTzid) || vtimezones.get(cleanedTzid.toLowerCase());
    if (vtz) {
      const { utcMs, offsetMinutes } = wallClockToUtcInVTimezone(local, vtz);
      return {
        utcMs,
        iso: formatIsoDateTimeWithOffset(local, offsetMinutes),
        allDay: false,
        tzid: cleanedTzid,
        local,
      };
    }
  }

  // Floating local time (no Z and no resolvable TZID)
  const utcMs = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
  return {
    utcMs,
    iso: `${pad4(local.year)}-${pad2(local.month)}-${pad2(local.day)}T${pad2(local.hour)}:${pad2(local.minute)}:${pad2(local.second)}`,
    allDay: false,
    tzid: rawTzid ? rawTzid.trim().replace(/^"(.*)"$/, '$1') : undefined,
    local,
  };
}

/** Parse RFC 5545 DURATION value (e.g. `PT1H30M`, `P1D`, `-PT15M`) into milliseconds. */
export function parseIcsDurationMs(raw: string): number | null {
  const m = raw.trim().match(/^([+-])?P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/i);
  if (!m) return null;
  const sign = m[1] === '-' ? -1 : 1;
  const weeks = m[2] ? Number(m[2]) : 0;
  const days = m[3] ? Number(m[3]) : 0;
  const hours = m[4] ? Number(m[4]) : 0;
  const minutes = m[5] ? Number(m[5]) : 0;
  const seconds = m[6] ? Number(m[6]) : 0;
  const totalSec = (((weeks * 7 + days) * 24 + hours) * 60 + minutes) * 60 + seconds;
  return sign * totalSec * 1000;
}

// --- RRULE parsing & DST-aware client-side expansion ---

interface ByDaySpec {
  weekday: number;
  ordinal?: number;
}

interface ParsedRrule {
  freq: 'DAILY' | 'WEEKLY' | 'MONTHLY' | 'YEARLY';
  interval: number;
  count?: number;
  untilMs?: number;
  byDay?: ByDaySpec[];
  byMonthDay?: number[];
  byMonth?: number[];
  wkst: number;
}

function parseRruleParts(rrule: string): ParsedRrule {
  const cleaned = rrule.replace(/^RRULE:/i, '').trim();
  const kv: Record<string, string> = {};
  for (const part of cleaned.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    kv[part.slice(0, eq).trim().toUpperCase()] = part.slice(eq + 1).trim().toUpperCase();
  }

  const freq = (kv.FREQ || 'DAILY') as ParsedRrule['freq'];
  const interval = Math.max(1, Number.parseInt(kv.INTERVAL || '1', 10) || 1);
  const count = kv.COUNT ? Number.parseInt(kv.COUNT, 10) : undefined;
  let untilMs: number | undefined;
  if (kv.UNTIL) {
    const m = kv.UNTIL.match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z)?)?$/);
    if (m) {
      untilMs = m[4] !== undefined
        ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
        : Date.UTC(+m[1], +m[2] - 1, +m[3], 23, 59, 59, 999);
    }
  }

  let byDay: ByDaySpec[] | undefined;
  if (kv.BYDAY) {
    byDay = [];
    for (const token of kv.BYDAY.split(',')) {
      const m = token.trim().match(/^([+-]?\d+)?(SU|MO|TU|WE|TH|FR|SA)$/);
      if (m) {
        byDay.push({
          weekday: WEEKDAY_MAP[m[2]],
          ordinal: m[1] ? Number.parseInt(m[1], 10) : undefined,
        });
      }
    }
  }

  const byMonthDay = kv.BYMONTHDAY
    ? kv.BYMONTHDAY.split(',').map(s => Number.parseInt(s, 10)).filter(Number.isFinite)
    : undefined;
  const byMonth = kv.BYMONTH
    ? kv.BYMONTH.split(',').map(s => Number.parseInt(s, 10)).filter(Number.isFinite)
    : undefined;
  const wkst = kv.WKST && WEEKDAY_MAP[kv.WKST] !== undefined ? WEEKDAY_MAP[kv.WKST] : 1; // MO

  return { freq, interval, count, untilMs, byDay, byMonthDay, byMonth, wkst };
}

function addDaysToYmd(year: number, month: number, day: number, deltaDays: number): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(year, month - 1, day + deltaDays));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function resolveOccurrenceDateTime(
  local: LocalDateTime,
  template: ParsedIcsDateTime,
  vtimezones: Map<string, ParsedVTimezone>
): ParsedIcsDateTime {
  if (template.allDay) {
    return {
      utcMs: Date.UTC(local.year, local.month - 1, local.day),
      iso: `${pad4(local.year)}-${pad2(local.month)}-${pad2(local.day)}`,
      allDay: true,
      local: { ...local, hour: 0, minute: 0, second: 0 },
    };
  }
  if (template.isUtc) {
    const utcMs = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
    return {
      utcMs,
      iso: `${pad4(local.year)}-${pad2(local.month)}-${pad2(local.day)}T${pad2(local.hour)}:${pad2(local.minute)}:${pad2(local.second)}Z`,
      allDay: false,
      tzid: 'UTC',
      local,
      isUtc: true,
    };
  }
  if (template.tzid) {
    const iana = resolveIanaTimeZone(template.tzid, vtimezones);
    if (iana) {
      const { utcMs, offsetMinutes, wall } = wallClockToUtcInIana(local, iana);
      return {
        utcMs,
        iso: formatIsoDateTimeWithOffset(wall, offsetMinutes),
        allDay: false,
        tzid: iana,
        local: wall,
      };
    }
    const vtz = vtimezones.get(template.tzid) || vtimezones.get(template.tzid.toLowerCase());
    if (vtz) {
      const { utcMs, offsetMinutes } = wallClockToUtcInVTimezone(local, vtz);
      return {
        utcMs,
        iso: formatIsoDateTimeWithOffset(local, offsetMinutes),
        allDay: false,
        tzid: template.tzid,
        local,
      };
    }
  }
  const utcMs = Date.UTC(local.year, local.month - 1, local.day, local.hour, local.minute, local.second);
  return {
    utcMs,
    iso: `${pad4(local.year)}-${pad2(local.month)}-${pad2(local.day)}T${pad2(local.hour)}:${pad2(local.minute)}:${pad2(local.second)}`,
    allDay: false,
    tzid: template.tzid,
    local,
  };
}

function formatEndFromStartAndDuration(
  start: ParsedIcsDateTime,
  durationMs: number,
  allDayDays: number,
  vtimezones: Map<string, ParsedVTimezone>
): { utcMs: number; iso: string } {
  if (start.allDay && start.local) {
    const endYmd = addDaysToYmd(start.local.year, start.local.month, start.local.day, allDayDays);
    return {
      utcMs: Date.UTC(endYmd.year, endYmd.month - 1, endYmd.day),
      iso: `${pad4(endYmd.year)}-${pad2(endYmd.month)}-${pad2(endYmd.day)}`,
    };
  }
  const endUtcMs = start.utcMs + durationMs;
  if (start.isUtc) {
    const d = new Date(endUtcMs);
    return {
      utcMs: endUtcMs,
      iso: `${pad4(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}Z`,
    };
  }
  if (start.tzid) {
    const iana = resolveIanaTimeZone(start.tzid, vtimezones);
    if (iana) {
      return { utcMs: endUtcMs, iso: formatUtcMsInZone(endUtcMs, iana) };
    }
  }
  const d = new Date(endUtcMs);
  return {
    utcMs: endUtcMs,
    iso: `${pad4(d.getUTCFullYear())}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}T${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())}`,
  };
}

/** Generate local wall-clock occurrence dates for an RRULE up to `rangeEndMs`. */
function expandRruleStarts(
  start: ParsedIcsDateTime,
  rruleStr: string,
  rangeStartMs: number,
  rangeEndMs: number,
  durationMs: number,
  vtimezones: Map<string, ParsedVTimezone>
): ParsedIcsDateTime[] {
  if (!start.local) return [start];
  const rule = parseRruleParts(rruleStr);
  const base = start.local;
  const maxEndMs = rule.untilMs !== undefined ? Math.min(rangeEndMs, rule.untilMs) : rangeEndMs;
  const MAX_ITERATIONS = 5000;
  const out: ParsedIcsDateTime[] = [];
  let emittedTotal = 0;

  const pushCandidate = (ymd: { year: number; month: number; day: number }): 'continue' | 'stop' => {
    const local: LocalDateTime = {
      year: ymd.year,
      month: ymd.month,
      day: ymd.day,
      hour: base.hour,
      minute: base.minute,
      second: base.second,
    };
    const occ = resolveOccurrenceDateTime(local, start, vtimezones);
    if (occ.utcMs < start.utcMs) return 'continue';
    if (rule.untilMs !== undefined && occ.utcMs > rule.untilMs) return 'stop';
    if (occ.utcMs > rangeEndMs) return 'stop';
    emittedTotal++;
    if (occ.utcMs + durationMs >= rangeStartMs && occ.utcMs <= maxEndMs) {
      out.push(occ);
    }
    if (rule.count !== undefined && emittedTotal >= rule.count) return 'stop';
    return 'continue';
  };

  if (rule.freq === 'DAILY') {
    for (let i = 0; i < MAX_ITERATIONS; i++) {
      const ymd = addDaysToYmd(base.year, base.month, base.day, i * rule.interval);
      if (rule.byDay && rule.byDay.length > 0) {
        const dow = new Date(Date.UTC(ymd.year, ymd.month - 1, ymd.day)).getUTCDay();
        if (!rule.byDay.some(b => b.weekday === dow)) continue;
      }
      if (pushCandidate(ymd) === 'stop') break;
    }
  } else if (rule.freq === 'WEEKLY') {
    const startDow = new Date(Date.UTC(base.year, base.month - 1, base.day)).getUTCDay();
    const targetDays =
      rule.byDay && rule.byDay.length > 0
        ? [...new Set(rule.byDay.map(b => b.weekday))]
        : [startDow];

    // Align week start to WKST
    const offsetFromWkst = (startDow - rule.wkst + 7) % 7;
    const week0 = addDaysToYmd(base.year, base.month, base.day, -offsetFromWkst);
    const orderedDayOffsets = targetDays
      .map(dow => (dow - rule.wkst + 7) % 7)
      .sort((a, b) => a - b);

    let done = false;
    for (let w = 0; w < MAX_ITERATIONS && !done; w++) {
      for (const dayOff of orderedDayOffsets) {
        const ymd = addDaysToYmd(week0.year, week0.month, week0.day, w * 7 * rule.interval + dayOff);
        if (pushCandidate(ymd) === 'stop') {
          done = true;
          break;
        }
      }
    }
  } else if (rule.freq === 'MONTHLY') {
    let done = false;
    for (let m = 0; m < MAX_ITERATIONS && !done; m++) {
      const totalMonths = (base.year * 12 + (base.month - 1)) + m * rule.interval;
      const year = Math.floor(totalMonths / 12);
      const month = (totalMonths % 12) + 1;
      const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
      const candidateDays: number[] = [];

      if (rule.byDay && rule.byDay.length > 0) {
        for (const spec of rule.byDay) {
          if (spec.ordinal !== undefined) {
            const d = nthWeekdayOfMonth(year, month, spec.weekday, spec.ordinal);
            if (d !== null) candidateDays.push(d);
          } else {
            for (let d = 1; d <= daysInMonth; d++) {
              if (new Date(Date.UTC(year, month - 1, d)).getUTCDay() === spec.weekday) {
                candidateDays.push(d);
              }
            }
          }
        }
      } else {
        const wanted = rule.byMonthDay && rule.byMonthDay.length > 0 ? rule.byMonthDay : [base.day];
        for (const md of wanted) {
          const d = md < 0 ? daysInMonth + 1 + md : md;
          if (d >= 1 && d <= daysInMonth) candidateDays.push(d);
        }
      }

      candidateDays.sort((a, b) => a - b);
      for (const day of [...new Set(candidateDays)]) {
        if (pushCandidate({ year, month, day }) === 'stop') {
          done = true;
          break;
        }
      }
    }
  } else if (rule.freq === 'YEARLY') {
    let done = false;
    for (let y = 0; y < MAX_ITERATIONS && !done; y++) {
      const year = base.year + y * rule.interval;
      const months = rule.byMonth && rule.byMonth.length > 0 ? rule.byMonth : [base.month];
      for (const month of months) {
        const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
        const candidateDays: number[] = [];
        if (rule.byDay && rule.byDay.length > 0) {
          for (const spec of rule.byDay) {
            const d = nthWeekdayOfMonth(year, month, spec.weekday, spec.ordinal ?? 1);
            if (d !== null) candidateDays.push(d);
          }
        } else {
          const wanted = rule.byMonthDay && rule.byMonthDay.length > 0 ? rule.byMonthDay : [base.day];
          for (const md of wanted) {
            const d = md < 0 ? daysInMonth + 1 + md : md;
            if (d >= 1 && d <= daysInMonth) candidateDays.push(d);
          }
        }
        candidateDays.sort((a, b) => a - b);
        for (const day of [...new Set(candidateDays)]) {
          if (pushCandidate({ year, month, day }) === 'stop') {
            done = true;
            break;
          }
        }
        if (done) break;
      }
    }
  }

  return out;
}

// --- VEVENT -> CalendarEvent conversion ---

function parseAttendees(vevent: IcsComponent): EmailAddress[] {
  const attendees: EmailAddress[] = [];
  for (const prop of getProps(vevent, 'ATTENDEE')) {
    const address = prop.value.trim().replace(/^mailto:/i, '').trim();
    if (!address) continue;
    const cn = prop.params.CN ? icsUnescape(prop.params.CN) : undefined;
    attendees.push(cn ? { name: cn, address } : { address });
  }
  return attendees;
}

function parseStatus(raw: string | undefined): CalendarEvent['status'] {
  const lower = (raw || '').trim().toLowerCase();
  if (lower === 'tentative') return 'tentative';
  if (lower === 'cancelled' || lower === 'canceled') return 'cancelled';
  return 'confirmed';
}

function parseExdates(vevent: IcsComponent, vtimezones: Map<string, ParsedVTimezone>): Set<number> {
  const excluded = new Set<number>();
  for (const prop of getProps(vevent, 'EXDATE')) {
    for (const token of prop.value.split(',')) {
      const parsed = parseIcsDateTimeProp({ ...prop, value: token.trim() }, vtimezones);
      if (parsed) excluded.add(parsed.utcMs);
    }
  }
  return excluded;
}

function parseRdates(vevent: IcsComponent, vtimezones: Map<string, ParsedVTimezone>): ParsedIcsDateTime[] {
  const extra: ParsedIcsDateTime[] = [];
  for (const prop of getProps(vevent, 'RDATE')) {
    for (const token of prop.value.split(',')) {
      const parsed = parseIcsDateTimeProp({ ...prop, value: token.trim() }, vtimezones);
      if (parsed) extra.push(parsed);
    }
  }
  return extra;
}

function parseSingleVEvent(
  vevent: IcsComponent,
  vtimezones: Map<string, ParsedVTimezone>,
  url: string,
  rawData: string,
  etag: string | undefined,
  includeRaw: boolean
): {
  event: CalendarEvent;
  start: ParsedIcsDateTime;
  end: ParsedIcsDateTime;
  recurrenceIdMs?: number;
  rrule?: string;
  exdates: Set<number>;
  rdates: ParsedIcsDateTime[];
} | null {
  const dtstartProp = getProp(vevent, 'DTSTART');
  if (!dtstartProp) return null;
  const start = parseIcsDateTimeProp(dtstartProp, vtimezones);
  if (!start) return null;

  const dtendProp = getProp(vevent, 'DTEND');
  let end: ParsedIcsDateTime | null = dtendProp ? parseIcsDateTimeProp(dtendProp, vtimezones) : null;

  if (!end) {
    const durProp = getProp(vevent, 'DURATION');
    const durMs = durProp ? parseIcsDurationMs(durProp.value) : null;
    if (start.allDay && start.local) {
      const days = durMs !== null ? Math.max(1, Math.round(durMs / 86_400_000)) : 1;
      const endYmd = addDaysToYmd(start.local.year, start.local.month, start.local.day, days);
      end = {
        utcMs: Date.UTC(endYmd.year, endYmd.month - 1, endYmd.day),
        iso: `${pad4(endYmd.year)}-${pad2(endYmd.month)}-${pad2(endYmd.day)}`,
        allDay: true,
        local: { ...endYmd, hour: 0, minute: 0, second: 0 },
      };
    } else {
      const effectiveDur = durMs ?? 0;
      const computed = formatEndFromStartAndDuration(start, effectiveDur, 1, vtimezones);
      end = { utcMs: computed.utcMs, iso: computed.iso, allDay: false, tzid: start.tzid };
    }
  }

  const uid = getProp(vevent, 'UID')?.value.trim() || undefined;
  const summaryProp = getProp(vevent, 'SUMMARY');
  const descProp = getProp(vevent, 'DESCRIPTION');
  const locProp = getProp(vevent, 'LOCATION');
  const statusProp = getProp(vevent, 'STATUS');
  const rruleProp = getProp(vevent, 'RRULE');
  const recIdProp = getProp(vevent, 'RECURRENCE-ID');
  const recIdParsed = recIdProp ? parseIcsDateTimeProp(recIdProp, vtimezones) : null;

  const calendarId = url.includes('/') ? url.split('/').slice(0, -1).join('/') : '';
  const event: CalendarEvent = {
    id: url,
    calendarId,
    uid,
    summary: summaryProp ? icsUnescape(summaryProp.value) : 'No Title',
    description: descProp ? icsUnescape(descProp.value) : undefined,
    location: locProp ? icsUnescape(locProp.value) : undefined,
    start: start.iso,
    end: end.iso,
    startAt: start.utcMs,
    endAt: end.utcMs,
    tzid: start.tzid,
    allDay: start.allDay,
    recurrenceId: recIdParsed?.iso,
    status: parseStatus(statusProp?.value),
    attendees: parseAttendees(vevent),
    recurrenceRule: rruleProp?.value.trim() || undefined,
    ...(includeRaw ? { raw: { url, etag, ics: rawData } } : {}),
  };

  return {
    event,
    start,
    end,
    recurrenceIdMs: recIdParsed?.utcMs,
    rrule: rruleProp?.value.trim() || undefined,
    exdates: parseExdates(vevent, vtimezones),
    rdates: parseRdates(vevent, vtimezones),
  };
}

export interface ParseIcsOptions {
  etag?: string;
  includeRaw?: boolean;
  /** When both bounds are supplied, any unexpanded RRULE VEVENT is expanded client-side. */
  expandRange?: { timeMin: number; timeMax: number };
}

/**
 * Parse an ICS document (possibly containing VTIMEZONEs and multiple VEVENTs from
 * CalDAV `<c:expand>` or master + RECURRENCE-ID overrides) into CalendarEvent[].
 */
export function parseIcsEvents(
  data: string,
  url: string,
  options: ParseIcsOptions = {}
): CalendarEvent[] {
  const roots = parseIcsComponents(data);
  const vcal = roots.find(c => c.name === 'VCALENDAR') || roots[0];
  if (!vcal) return [];

  const vtimezones = parseVTimezones(vcal);
  const vevents = vcal.children.filter(c => c.name === 'VEVENT');
  if (vevents.length === 0) return [];

  const includeRaw = options.includeRaw === true;
  const parsedList = vevents
    .map(v => parseSingleVEvent(v, vtimezones, url, data, options.etag, includeRaw))
    .filter((x): x is NonNullable<typeof x> => x !== null);

  // Separate master recurring events from standalone / override events
  const masters = parsedList.filter(p => Boolean(p.rrule) && p.recurrenceIdMs === undefined);
  const overridesByUid = new Map<string, Map<number, CalendarEvent>>();
  const standalone: CalendarEvent[] = [];

  for (const item of parsedList) {
    if (item.rrule && item.recurrenceIdMs === undefined) continue;
    if (item.recurrenceIdMs !== undefined && item.event.uid && masters.some(m => m.event.uid === item.event.uid)) {
      let byRec = overridesByUid.get(item.event.uid);
      if (!byRec) {
        byRec = new Map();
        overridesByUid.set(item.event.uid, byRec);
      }
      byRec.set(item.recurrenceIdMs, item.event);
    } else {
      standalone.push(item.event);
    }
  }

  const results: CalendarEvent[] = [...standalone];

  for (const master of masters) {
    const uidOverrides = master.event.uid ? overridesByUid.get(master.event.uid) : undefined;
    if (!options.expandRange) {
      results.push(master.event);
      if (uidOverrides) {
        for (const ov of uidOverrides.values()) results.push(ov);
      }
      continue;
    }

    const durationMs = Math.max(0, master.end.utcMs - master.start.utcMs);
    const allDayDays = master.start.allDay
      ? Math.max(1, Math.round(durationMs / 86_400_000))
      : 1;

    const starts = expandRruleStarts(
      master.start,
      master.rrule!,
      options.expandRange.timeMin,
      options.expandRange.timeMax,
      durationMs,
      vtimezones
    );

    // Include any RDATEs in range
    const seenStartMs = new Set(starts.map(s => s.utcMs));
    for (const rdate of master.rdates) {
      if (
        !seenStartMs.has(rdate.utcMs) &&
        rdate.utcMs + durationMs >= options.expandRange.timeMin &&
        rdate.utcMs <= options.expandRange.timeMax
      ) {
        starts.push(rdate);
        seenStartMs.add(rdate.utcMs);
      }
    }
    starts.sort((a, b) => a.utcMs - b.utcMs);

    const emittedOverrideKeys = new Set<number>();

    for (const occStart of starts) {
      if (master.exdates.has(occStart.utcMs)) continue;

      const override = uidOverrides?.get(occStart.utcMs);
      if (override) {
        emittedOverrideKeys.add(occStart.utcMs);
        results.push(override);
        continue;
      }

      const occEnd = formatEndFromStartAndDuration(occStart, durationMs, allDayDays, vtimezones);
      results.push({
        ...master.event,
        start: occStart.iso,
        end: occEnd.iso,
        startAt: occStart.utcMs,
        endAt: occEnd.utcMs,
        tzid: occStart.tzid,
        recurrenceId: occStart.iso,
      });
    }

    // Include any override whose moved start/end lands in the requested range even if its
    // original recurrenceId fell outside the window.
    if (uidOverrides) {
      for (const [recMs, ov] of uidOverrides.entries()) {
        if (emittedOverrideKeys.has(recMs)) continue;
        if (ov.endAt >= options.expandRange.timeMin && ov.startAt <= options.expandRange.timeMax) {
          results.push(ov);
        }
      }
    }
  }

  return results;
}

/** Extract VALARM trigger minutes before start from existing ICS, if present. */
export function extractAlarmMinutesBefore(ics: string): number | undefined {
  const roots = parseIcsComponents(ics);
  const vcal = roots.find(c => c.name === 'VCALENDAR') || roots[0];
  const vevent = vcal?.children.find(c => c.name === 'VEVENT');
  const valarm = vevent?.children.find(c => c.name === 'VALARM');
  const trigger = valarm ? getProp(valarm, 'TRIGGER')?.value : undefined;
  if (!trigger) return undefined;
  const durMs = parseIcsDurationMs(trigger);
  if (durMs === null || durMs > 0) return undefined;
  return Math.round(Math.abs(durMs) / 60_000);
}

// --- VTIMEZONE & VEVENT ICS Builder ---

function getTzAbbrev(utcMs: number, timeZone: string): string {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      timeZoneName: 'short',
    }).formatToParts(new Date(utcMs));
    const tzName = parts.find(p => p.type === 'timeZoneName')?.value;
    if (tzName) return tzName;
  } catch {
    // ignore
  }
  return timeZone;
}

/**
 * Generate a standards-compliant VTIMEZONE component for any IANA timezone using Node's ICU data.
 * Detects DST transitions in the event year and emits STANDARD (and DAYLIGHT if applicable).
 */
export function buildVTimezoneLines(timeZone: string, referenceMs: number): string[] {
  const year = new Date(referenceMs).getUTCFullYear();
  const jan1 = Date.UTC(year, 0, 1, 0, 0, 0);
  const dec31 = Date.UTC(year + 1, 0, 1, 0, 0, 0);

  // Find offset transitions across the year using daily probes + binary search to the minute.
  const transitions: Array<{ utcMs: number; fromOff: number; toOff: number }> = [];
  let prevMs = jan1;
  let prevOff = getIanaOffsetMinutes(prevMs, timeZone);

  for (let probe = jan1 + 86_400_000; probe <= dec31; probe += 86_400_000) {
    const off = getIanaOffsetMinutes(probe, timeZone);
    if (off !== prevOff) {
      let lo = prevMs;
      let hi = probe;
      while (hi - lo > 60_000) {
        const mid = Math.floor((lo + hi) / 2);
        if (getIanaOffsetMinutes(mid, timeZone) === prevOff) lo = mid;
        else hi = mid;
      }
      transitions.push({ utcMs: hi, fromOff: prevOff, toOff: off });
      prevOff = off;
    }
    prevMs = probe;
  }

  const lines: string[] = [
    'BEGIN:VTIMEZONE',
    `TZID:${timeZone}`,
    `X-LIC-LOCATION:${timeZone}`,
  ];

  if (transitions.length === 0) {
    const off = getIanaOffsetMinutes(referenceMs, timeZone);
    const offStr = formatIcsOffset(off);
    const tzName = getTzAbbrev(referenceMs, timeZone);
    lines.push(
      'BEGIN:STANDARD',
      'DTSTART:19700101T000000',
      `TZOFFSETFROM:${offStr}`,
      `TZOFFSETTO:${offStr}`,
      `TZNAME:${tzName}`,
      'END:STANDARD'
    );
  } else {
    const minOff = Math.min(...transitions.map(t => Math.min(t.fromOff, t.toOff)));
    for (const tr of transitions) {
      const kind = tr.toOff > minOff ? 'DAYLIGHT' : 'STANDARD';
      // DTSTART in VTIMEZONE is the local wall-clock time at the transition in the *from* offset
      const wallAtTransition = utcMsToWallClock(tr.utcMs - 1000, timeZone);
      // Round up that 1-second-before wall clock to the exact transition minute
      const transitionLocalMs =
        Date.UTC(
          wallAtTransition.year,
          wallAtTransition.month - 1,
          wallAtTransition.day,
          wallAtTransition.hour,
          wallAtTransition.minute,
          wallAtTransition.second
        ) + 1000;
      const d = new Date(transitionLocalMs);
      const dtstartLocal: LocalDateTime = {
        year: d.getUTCFullYear(),
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
        hour: d.getUTCHours(),
        minute: d.getUTCMinutes(),
        second: d.getUTCSeconds(),
      };
      const tzName = getTzAbbrev(tr.utcMs + 3600_000, timeZone);
      lines.push(
        `BEGIN:${kind}`,
        `DTSTART:${formatIcsLocalDateTime(dtstartLocal)}`,
        `TZOFFSETFROM:${formatIcsOffset(tr.fromOff)}`,
        `TZOFFSETTO:${formatIcsOffset(tr.toOff)}`,
        `TZNAME:${tzName}`,
        `END:${kind}`
      );
    }
  }

  lines.push('END:VTIMEZONE');
  return lines;
}

export interface BuildIcsInput extends CreateEventInput {
  status?: CalendarEvent['status'];
}

/**
 * Build a standards-compliant RFC 5545 VCALENDAR string.
 * Writes DTSTART/DTEND with TZID (default Australia/Sydney) rather than UTC Z,
 * includes VTIMEZONE, and optionally adds a VALARM when alarmMinutesBefore is provided.
 */
export function buildIcs(event: BuildIcsInput, uid?: string): string {
  const timeZone = (event.timeZone || DEFAULT_TIME_ZONE).trim();
  if (!isValidIanaTimeZone(timeZone)) {
    throw new Error(`Invalid IANA timeZone: '${timeZone}'`);
  }

  if (event.alarmMinutesBefore !== undefined) {
    if (
      typeof event.alarmMinutesBefore !== 'number' ||
      !Number.isFinite(event.alarmMinutesBefore) ||
      event.alarmMinutesBefore < 0
    ) {
      throw new Error(`Invalid alarmMinutesBefore: '${event.alarmMinutesBefore}' (must be a non-negative number)`);
    }
  }

  const eventUid =
    uid ||
    `${event.summary ? event.summary.replace(/[^a-zA-Z0-9]+/g, '-').slice(0, 32) : 'event'}-${Date.now()}`;

  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//mcp-ecc//CalDAV//EN',
  ];

  if (!event.allDay) {
    lines.push(...buildVTimezoneLines(timeZone, event.startAt));
  }

  lines.push('BEGIN:VEVENT');
  lines.push(`UID:${eventUid}`);
  lines.push(`DTSTAMP:${toCaldavUtcTimestamp(Date.now())}`);

  if (event.allDay) {
    const fmtAllDay = (ms: number): string => {
      if (ms % 86_400_000 === 0) {
        const d = new Date(ms);
        return `${pad4(d.getUTCFullYear())}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}`;
      }
      const wall = utcMsToWallClock(ms, timeZone);
      return `${pad4(wall.year)}${pad2(wall.month)}${pad2(wall.day)}`;
    };
    lines.push(`DTSTART;VALUE=DATE:${fmtAllDay(event.startAt)}`);
    lines.push(`DTEND;VALUE=DATE:${fmtAllDay(event.endAt)}`);
    lines.push('X-MICROSOFT-CDO-ALLDAYEVENT:TRUE');
  } else {
    const startWall = utcMsToWallClock(event.startAt, timeZone);
    const endWall = utcMsToWallClock(event.endAt, timeZone);
    lines.push(`DTSTART;TZID=${timeZone}:${formatIcsLocalDateTime(startWall)}`);
    lines.push(`DTEND;TZID=${timeZone}:${formatIcsLocalDateTime(endWall)}`);
  }

  lines.push(`SUMMARY:${icsEscape(event.summary || 'Event')}`);
  if (event.description) lines.push(`DESCRIPTION:${icsEscape(event.description)}`);
  if (event.location) lines.push(`LOCATION:${icsEscape(event.location)}`);
  if (event.status) lines.push(`STATUS:${event.status.toUpperCase()}`);
  if (event.recurrenceRule) {
    lines.push(`RRULE:${event.recurrenceRule.replace(/^RRULE:/i, '').trim()}`);
  }
  for (const a of event.attendees || []) {
    lines.push(`ATTENDEE;CN=${icsEscape(a.name || a.address)}:mailto:${a.address}`);
  }

  if (event.alarmMinutesBefore !== undefined) {
    const mins = Math.round(event.alarmMinutesBefore);
    const trigger = mins === 0 ? 'PT0S' : `-PT${mins}M`;
    lines.push(
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'DESCRIPTION:Reminder',
      `TRIGGER:${trigger}`,
      'END:VALARM'
    );
  }

  lines.push('END:VEVENT', 'END:VCALENDAR');
  return lines.join('\r\n');
}
