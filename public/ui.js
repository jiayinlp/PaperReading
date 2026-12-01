import { t } from './i18n.js';

const icons = {
  globe: '<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c2.2 2.4 3.3 5.2 3.3 8.5s-1.1 6.1-3.3 8.5c-2.2-2.4-3.3-5.2-3.3-8.5s1.1-6.1 3.3-8.5Z"/>',
  heart: '<path d="M20.4 9.2c0 4.1-8.4 9.3-8.4 9.3S3.6 13.3 3.6 9.2a4.4 4.4 0 0 1 8.4-1.8 4.4 4.4 0 0 1 8.4 1.8Z"/>',
  skip: '<path d="m6 6 8 6-8 6V6Zm11 0v12"/>',
  library: '<path d="M12 6C9 4 5 4 2.5 5.5v13C6 17 9 17 12 19c3-2 6-2 9.5-.5v-13C19 4 15 4 12 6Zm0 0v13M6 9l3 1m6 0 3-1M6 13l3 1m6 0 3-1"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5 9-5Zm9 9-9 5-9-5m18 4-9 5-9-5"/>',
  inbox: '<path d="M5 5h14l3 8v5a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-5l3-8Zm-3 8h6l1.5 3h5l1.5-3h6"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  refresh: '<path d="M20 7v5h-5M4 17v-5h5m10.6 1a8 8 0 0 1-13.5 5.2L4 16m16-8-2.1-2.2A8 8 0 0 0 4.4 11"/>',
  codex: '<path d="m6 8 4 4-4 4m7 0h5"/><rect x="2.5" y="3.5" width="19" height="17" rx="4"/>',
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  chevron: '<path d="m9 6 6 6-6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M7 3v5m10-5v5M3 10h18m-13 5h2m4 0h2"/>',
  search: '<circle cx="10.8" cy="10.8" r="5.8"/><path d="m15.1 15.1 4.4 4.4"/>',
  sort: '<path d="M8 5v14m0-14L4 9m4-4 4 4m4 10V5m0 14-4-4m4 4 4-4"/>',
  link: '<path d="m10 14 4-4m-7.5 6.5-1.2 1.2a3.5 3.5 0 0 0 5 5l4-4a3.5 3.5 0 0 0 0-5m3.2-6.2 1.2-1.2a3.5 3.5 0 0 0-5-5l-4 4a3.5 3.5 0 0 0 0 5" transform="translate(0 -1)"/>',
  arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
  back: '<path d="M20 12H5m6-6-6 6 6 6"/>',
  'arrow-up': '<path d="M12 20V5m-6 6 6-6 6 6"/>',
  file: '<path d="M13 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V10Zm0 0v5a2 2 0 0 0 2 2h5M8 14h8m-8 3h6"/>',
  card: '<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M7 8h6m-6 4h10M7 16h8"/>',
  more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="3"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>',
  move: '<path d="M5 15H3V7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v6h-2m-7-3v8m-3-3 3 3 3-3"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3 2"/>',
  sparkle: '<path d="M12 3a8 8 0 0 0 8 8 8 8 0 0 0-8 8 8 8 0 0 0-8-8 8 8 0 0 0 8-8Zm6 14a4 4 0 0 0 4 4m-4-4a4 4 0 0 1-4 4"/>',
  edit: '<path d="m13.5 6.5 4 4M4 20l.9-4.9L16 4a2.8 2.8 0 0 1 4 4L8.9 19.1 4 20Z"/>',
  bubble: '<path d="M20.5 11.8a8.4 8.4 0 0 1-8.6 8.2c-1.3 0-2.7-.3-3.8-.8L4 20l.8-3.9a7.9 7.9 0 0 1-1.3-4.3 8.5 8.5 0 0 1 8.4-8.3 8.5 8.5 0 0 1 8.6 8.3Z"/><path d="M8 11h8m-8 4h5"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  download: '<path d="M12 3v12m5-5-5 5-5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/>',
  external: '<path d="M13 4h7v7m-8 1 8-8m-2 9v5a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h5"/>',
  fork: '<circle cx="6" cy="18" r="2.5"/><circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="6" r="2.5"/><path d="M6 8.5v7m12-7v1a3.5 3.5 0 0 1-3.5 3.5H6"/>',
  bolt: '<path d="m13 3-8 11h6l-1 7 9-11h-6l1-7Z"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5m0-8h.01"/>',
  remove: '<path d="M5 12h14"/>',
  quote: '<path d="M7 7c-2 1-3 3-3 6v4h6v-6H7m10-4c-2 1-3 3-3 6v4h6v-6h-3"/>',
  underline: '<path d="M6 4v7a6 6 0 0 0 12 0V4M4 21h16"/>',
};

export function citationPages(citation) {
  return citation.anchors.map(anchor => anchor.page).join(t('common.listSeparator'));
}

export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  for (const [key, value] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.7',
    'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) svg.setAttribute(key, value);
  svg.innerHTML = icons[name] || '';
  return svg;
}

export function el(tag, attrs, ...children) {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs || {})) {
    if (value == null || value === false) continue;
    if (name.startsWith('on') && typeof value === 'function') element.addEventListener(name.slice(2), value);
    else if (name === 'class') element.className = value;
    else if (['value', 'checked', 'disabled', 'selected', 'hidden', 'indeterminate'].includes(name)) element[name] = value;
    else element.setAttribute(name, value === true ? '' : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child != null && child !== false) element.append(child);
  }
  return element;
}

export function button(name, symbol, action, { kind = '', disabled = false } = {}) {
  return el('button', { type: 'button', class: ('button ' + kind).trim(), onclick: action, disabled },
    symbol ? icon(symbol) : null, name);
}

export function field(name, input, hint) {
  return el('label', { class: 'field' }, el('span', {}, name), input,
    hint ? el('small', {}, hint) : null);
}

export function iconButton(name, symbol, action, { kind = '', disabled = false } = {}) {
  return el('button', { type: 'button', class: ('icon-button ' + kind).trim(), 'aria-label': name, title: name, onclick: action, disabled }, icon(symbol));
}

export function safeURL(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) ? url.href : null;
  } catch { return null; }
}

function inline(parent, line, onPage, reference) {
  const expression = /(\*\*[^*\n]+\*\*|\x60[^\x60\n]+\x60|第\s*\d+\s*页|\bpage\s+\d+\b|\[\d+\])/gi;
  let start = 0;
  for (const match of line.matchAll(expression)) {
    parent.append(line.slice(start, match.index));
    const token = match[0];
    if (token.startsWith('**')) parent.append(el('strong', {}, token.slice(2, -2)));
    else if (token.charCodeAt(0) === 96) parent.append(el('code', {}, token.slice(1, -1)));
    else if (token.startsWith('[')) parent.append(reference?.(Number(token.slice(1, -1))) || token);
    else if (onPage) parent.append(el('button', { type: 'button', class: 'page-reference', onclick: () => onPage(Number(token.match(/\d+/)[0])) }, token));
    else parent.append(token);
    start = match.index + token.length;
  }
  parent.append(line.slice(start));
  return parent;
}

export function readable(text, onPage, reference) {
  const section = el('div', { class: 'readable' });
  let paragraph = [];
  let list, listTag;
  let code = null;
  const flush = () => {
    if (paragraph.length) section.append(inline(el('p'), paragraph.join('\n'), onPage, reference));
    paragraph = [];
  };
  for (const line of String(text).split('\n')) {
    if (/^\s*\x60{3}/.test(line)) {
      if (code) {
        section.append(el('pre', {}, el('code', {}, code.join('\n'))));
        code = null;
      } else {
        flush();
        list = null;
        code = [];
      }
      continue;
    }
    if (code) { code.push(line); continue; }
    const heading = line.match(/^\s*#{1,6}\s+(.+)/);
    const item = line.match(/^\s*((?:[-*+])|(?:\d+[.)]))\s+(.+)/);
    if (item) {
      flush();
      const tag = /^\d/.test(item[1]) ? 'ol' : 'ul';
      if (!list || listTag !== tag) {
        list = el(tag);
        listTag = tag;
        section.append(list);
      }
      list.append(inline(el('li'), item[2], onPage, reference));
    } else {
      list = null;
      if (heading) {
        flush();
        section.append(inline(el('h4'), heading[1], onPage, reference));
      } else if (line.trim()) paragraph.push(line);
      else flush();
    }
  }
  if (code) section.append(el('pre', {}, el('code', {}, code.join('\n'))));
  flush();
  return section;
}
