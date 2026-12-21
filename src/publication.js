// Keep publication dates as calendar strings, including partial dates.
// A publication year or month does not imply a January 1 or first-of-month date.
const months = ['january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december'];

export function publicationDate(value) {
  if (Array.isArray(value)) value = value.join('-');
  if (typeof value !== 'string') return null;
  const clean = value.trim();
  const numeric = /^(\d{4})(?:[-/.](\d{1,2})(?:[-/.](\d{1,2})(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d)?)?)?)?$/i.exec(clean);
  const named = !numeric && /^(?:(\d{1,2})\s+)?([a-z]{3,9})\.?(?:\s+(\d{1,2}),?)?\s+(\d{4})$/i.exec(clean);
  if (!numeric && (!named || (named[1] && named[3]))) return null;
  const year = Number(numeric ? numeric[1] : named[4]);
  const name = named && named[2].toLowerCase();
  const month = numeric ? numeric[2] : months.findIndex(m => m === name || m.slice(0, 3) === name) + 1;
  const day = numeric ? numeric[3] : named[1] || named[3];
  if (year < 1000 || year > 2999) return null;
  if (month === undefined) return String(year);
  if (+month < 1 || +month > 12) return null;
  const prefix = year + '-' + String(month).padStart(2, '0');
  if (day === undefined) return prefix;
  if (+day < 1 || +day > new Date(Date.UTC(year, +month, 0)).getUTCDate()) return null;
  return prefix + '-' + day.padStart(2, '0');
}

export function firstDate(...values) {
  for (const value of values) {
    const date = publicationDate(value);
    if (date) return date;
  }
  return null;
}

export function publicationFallback(url, page, candidate = {}) {
  let source;
  try { source = new URL(url); } catch { return null; }
  const { hostname, pathname } = source;
  if (/^(?:(?:www|export)\.)?arxiv\.org$/.test(hostname)) {
    // A revised PDF is stamped with the revision date. Only v1 is a first submission.
    const stamp = /arXiv:\s*([\w./-]+?)v1\s*\[[^\]]+\]\s*(\d{1,2}\s+[a-z]{3,9}\s+\d{4})/i.exec(page || '');
    const id = pathname.replace(/^\/(?:abs|pdf|html)\//, '').replace(/\.pdf$/i, '').replace(/v\d+$/i, '');
    return firstDate(stamp?.[1].toLowerCase() === id.toLowerCase() ? stamp[2] : null,
      candidate.provider === 'arXiv' ? candidate.publishedAt : null);
  }
  // A conference year in the URL can differ from the proceedings' publication year.
  const year = hostname === 'proceedings.mlr.press' ? /\bPMLR\s+\d+,\s*(\d{4})\b/.exec(page || '')?.[1] : null;
  return firstDate(candidate.publishedAt, year);
}
