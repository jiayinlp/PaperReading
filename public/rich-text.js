import { Marked, Tokenizer } from '../node_modules/marked/lib/marked.esm.js';
import katex from '../node_modules/katex/dist/katex.mjs';
import { t } from './i18n.js';
import { el, safeURL } from './ui.js';

// Recognize TeX before Markdown can consume backslashes, underscores or a line
// containing just "=". Code spans and fenced code are consumed as single tokens.
const delimiters = { '\\(': '\\)', '\\[': '\\]', '$$': '$$', '$': '$' };
const displayStart = /\n {0,3}(?:\\\[|\$\$|\\begin\{)/;
const environment = /^\\begin\{((?:equation|align|alignat|gather)\*?|aligned|alignedat|gathered|cases|split|[pbBvV]?matrix)\}[\s\S]*?\\end\{\1\}/;
const dollarSpan = /\$\$[^\n$]+\$\$|\$(?![\s$])[^\n$]+(?<!\s)\$(?!\d)/g;
function mathToken(src) {
  const open = /^(?:\\[\[(]|\$\$|\$(?![\s$]))/.exec(src)?.[0];
  if (!open) return;
  const close = delimiters[open];
  const display = open === '\\[' || open === '$$';
  for (let i = open.length; i < src.length; i++) {
    if (!display && src[i] === '\n') return;
    if (src.startsWith(close, i)) {
      // Avoid interpreting amounts like "$5 and $10" as a formula.
      if (open === '$' && (/\s/.test(src[i - 1]) || /\d/.test(src[i + 1]))) return;
      const text = src.slice(open.length, i).trim();
      if (text) return { type: 'math', raw: src.slice(0, i + close.length), text, display };
      return;
    }
    if (src[i] === '\\') i++;
  }
}

const markdown = new Marked({
  gfm: true,
  hooks: {
    // An asterisk in a superscript must not close surrounding emphasis.
    emStrongMask: src => src.replace(dollarSpan, part => 'x'.repeat(part.length)),
  },
  extensions: [
    {
      name: 'displayMath', level: 'block',
      start: src => src.search(displayStart),
      tokenizer(src) {
        const indent = /^ {0,3}(?=\\\[|\$\$|\\begin\{)/.exec(src)?.[0];
        if (indent == null) return;
        const body = src.slice(indent.length);
        const env = environment.exec(body)?.[0];
        const token = env ? { type: 'math', raw: env, text: env, display: true } : mathToken(body);
        if (!token || !/^[ \t]*(?:\n|$)/.test(src.slice(indent.length + token.raw.length))) return;
        return { ...token, raw: indent + token.raw };
      },
    },
    {
      name: 'math', level: 'inline',
      start: src => src.search(/\\[\[(]|\$/),
      tokenizer(src) {
        const token = mathToken(src);
        if (token) return token;
        // Preserve an unfinished opening delimiter while the answer streams.
        const raw = /^\\[\[(]/.exec(src)?.[0];
        if (raw) return { type: 'text', raw, text: raw };
      },
    },
  ],
  tokenizer: {
    lheading(src) {
      // A standalone '=' inside a display following prose isn't a heading underline.
      const start = src.search(displayStart);
      return start < 0 ? false : Tokenizer.prototype.lheading.call(this, src.slice(0, start));
    },
    table(src) {
      // GFM splits cells before parsing inline tokens. Protect absolute values
      // and code such as a|b without modifying text outside the table.
      const block = this.rules.block.table.exec(src)?.[0];
      if (!block?.includes('|')) return false;
      const escapePipes = part => part.replace(/(?<!\\)\|/g, '\\|');
      const escaped = block.replace(/\x60[^\x60\n]+\x60|\\\([^\n]*?\\\)|\\\[[^\n]*?\\\]/g, escapePipes)
        .replace(dollarSpan, escapePipes);
      if (escaped === block) return false;
      const table = Tokenizer.prototype.table.call(this, escaped);
      if (!table) return false;
      table.raw = block.replace(/\n+$/, '');
      return table;
    },
  },
});

function formula({ text, display }) {
  const node = el('span', { class: display ? 'math-display' : 'math-inline' });
  try {
    katex.render(text, node, {
      displayMode: display, trust: false, strict: 'ignore', throwOnError: true,
      maxSize: 16, maxExpand: 1000,
    });
    return node;
  } catch {
    // A partial streaming response or unsupported command must not hide the rest.
    return el('code', { class: 'math-source' }, text);
  }
}

function annotatedText(text, onPage, reference) {
  if (!onPage && !reference) return text;
  const parts = [];
  const pattern = /第\s*\d+(?:\s*[-–—、,，至]\s*\d+)*\s*页|\bpages?\s+\d+(?:\s*[-–—,]\s*\d+)*\b|\[\d+\]/gi;
  let start = 0;
  for (const match of text.matchAll(pattern)) {
    const label = match[0];
    parts.push(text.slice(start, match.index));
    if (label.startsWith('[')) parts.push(reference?.(Number(label.slice(1, -1))) || label);
    else if (onPage) {
      const pieces = label.split(/(\d+)/);
      const pageButton = (page, caption) => el('button', {
        type: 'button', class: 'page-reference', 'aria-label': t('pdf.pagesLabel', { page }),
        onclick: () => onPage(Number(page)),
      }, caption);
      parts.push(pieces.length === 3 ? pageButton(pieces[1], label) :
        pieces.map((piece, i) => i % 2 ? pageButton(piece, piece) : piece));
    } else parts.push(label);
    start = match.index + label.length;
  }
  parts.push(text.slice(start));
  return parts;
}

// Model output and quoted paper content are untrusted. Build a fixed set of DOM
// elements from the lexer, never insert model-supplied HTML or fetch images.
function content(tokens, onPage, reference) {
  const children = token => content(token.tokens, onPage, reference);
  return tokens.map(token => {
    switch (token.type) {
      case 'space': return null;
      case 'paragraph': return el('p', {}, children(token));
      case 'heading': return el('h4', { class: 'level-' + token.depth }, children(token));
      case 'blockquote': case 'strong': case 'em': case 'del':
        return el(token.type, {}, children(token));
      case 'list': return el(token.ordered ? 'ol' : 'ul', { start: token.ordered ? token.start : null },
        token.items.map(item => el('li', {}, children(item))));
      case 'checkbox': return token.checked ? '☑ ' : '☐ ';
      case 'table': {
        const row = (cells, tag) => el('tr', {}, cells.map(cell => el(tag, {
          scope: tag === 'th' ? 'col' : null, class: cell.align ? 'align-' + cell.align : null,
        }, children(cell))));
        return el('div', { class: 'markdown-table' }, el('table', {},
          el('thead', {}, row(token.header, 'th')), el('tbody', {}, token.rows.map(cells => row(cells, 'td')))));
      }
      case 'math': return formula(token);
      case 'code': return token.lang === 'math' ? formula({ ...token, display: true }) :
        el('pre', {}, el('code', {}, token.text));
      case 'codespan': return el('code', {}, token.text);
      case 'br': case 'hr': return el(token.type);
      case 'link': {
        const href = safeURL(token.href);
        return href ? el('a', { href, rel: 'noopener noreferrer', target: '_blank' }, content(token.tokens)) : token.text;
      }
      case 'html': return /^<br\s*\/?>$/i.test(token.raw) ? el('br') : token.raw;
      case 'text': return token.tokens ? children(token) : annotatedText(token.text, onPage, reference);
      default: return token.text ?? token.raw;
    }
  });
}

export function readable(text, onPage, reference) {
  try {
    return el('div', { class: 'readable' }, content(markdown.lexer(String(text)), onPage, reference));
  } catch {
    return el('div', { class: 'readable' }, el('p', {}, String(text)));
  }
}
