// The calendar feed. Anyone holding its link can read it, so it says whose day it is and nothing about gifts.
import { addDays, nextDate, occName, today } from './dates.mjs';

const text = (s) => String(s).replace(/[\\;,]/g, (c) => `\\${c}`).replace(/\s+/g, ' ').trim();
/** RFC 5545: at most 75 bytes a line, continued on the next one after a space, never in the middle of a character. */
export function fold(line) {
  const out = ['']; let size = 0;
  for (const ch of line) { const n = Buffer.byteLength(ch); if (size + n > 75) { out.push(' '); size = 1; } out[out.length - 1] += ch; size += n; }
  return out.join('\r\n');
}
/** rows: occasions joined with their person's name and birthday. */
export function calendar(rows, now = new Date()) {
  const from = today(now), stamp = `${now.toISOString().slice(0, 19).replace(/[-:]/g, '')}Z`, day = (d) => d.replaceAll('-', '');
  const alarm = (trigger, title) => ['BEGIN:VALARM', 'ACTION:DISPLAY', `DESCRIPTION:${title}`, `TRIGGER:${trigger}`, 'END:VALARM'];
  const events = rows.map((o) => ({ o, when: nextDate(o, o.birthday, from) })).filter((e) => e.when).sort((a, b) => a.when.localeCompare(b.when)).flatMap(({ o, when }) => {
    const title = text(`Gift occasion: ${o.person_name} (${occName(o)})`);
    return ['BEGIN:VEVENT', `UID:occasion-${o.id}-${day(when)}@gift-scout`, `DTSTAMP:${stamp}`, `DTSTART;VALUE=DATE:${day(when)}`, `DTEND;VALUE=DATE:${day(addDays(when, 1))}`, `SUMMARY:${title}`, 'TRANSP:TRANSPARENT',
      ...alarm('-P13DT15H', title), ...alarm('-P2DT15H', title), 'END:VEVENT']; // 9 in the morning, 14 and 3 days before
  });
  return `${['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Gift Scout//Gift occasions//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Gift occasions', 'REFRESH-INTERVAL;VALUE=DURATION:PT12H', ...events, 'END:VCALENDAR'].map(fold).join('\r\n')}\r\n`;
}
