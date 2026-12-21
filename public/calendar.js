const toDate = key => new Date(key + 'T00:00:00.000Z');
const toKey = date => date.toISOString().slice(0, 10);
const keyFormats = new Map();
const labelFormats = new Map();

export function dayKey(value, timezone) {
  if (!keyFormats.has(timezone)) {
    keyFormats.set(timezone, new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    }));
  }
  const parts = Object.fromEntries(keyFormats.get(timezone).formatToParts(new Date(value)).map(item => [item.type, item.value]));
  return parts.year + '-' + parts.month + '-' + parts.day;
}

export function periodBounds(grain, anchor) {
  const start = toDate(anchor);
  if (grain === 'week') start.setUTCDate(start.getUTCDate() - (start.getUTCDay() + 6) % 7);
  if (grain === 'month') start.setUTCDate(1);
  const end = new Date(start);
  if (grain === 'month') end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCDate(end.getUTCDate() + (grain === 'week' ? 7 : 1));
  return [toKey(start), toKey(end)];
}

export function insidePeriod(day, range) {
  return !range || (day >= range[0] && day < range[1]);
}

export function publicationLabel(value, locale = 'zh-CN') {
  if (!value) return '';
  if (value.length === 4) return locale === 'zh-CN' ? value + '年' : value;
  if (value.length === 7) return dateLabel('month', value + '-01', locale);
  return dateLabel('day', value, locale);
}

export function dateLabel(grain, anchor, locale = 'zh-CN') {
  const month = grain === 'month';
  const key = locale + ':' + month;
  if (!labelFormats.has(key)) labelFormats.set(key, new Intl.DateTimeFormat(locale,
    month ? { year: 'numeric', month: 'long', timeZone: 'UTC' } : { dateStyle: 'medium', timeZone: 'UTC' }));
  const format = labelFormats.get(key);
  if (grain !== 'week') return format.format(toDate(anchor));
  const [start, exclusive] = periodBounds(grain, anchor);
  const end = toDate(exclusive);
  end.setUTCDate(end.getUTCDate() - 1);
  return format.formatRange(toDate(start), end);
}
