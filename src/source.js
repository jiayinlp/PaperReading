import { lookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { firstDate, publicationFallback } from './publication.js';
import { AppError, label, paperTitleKey, requireValue } from './util.js';

const pdfLimit = 100 * 1024 ** 2;
const textLimit = 5 * 1024 ** 2;
const deniedIPv4 = new BlockList();
for (const [ip, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) deniedIPv4.addSubnet(ip, bits);
const globalIPv6 = new BlockList();
globalIPv6.addSubnet('2000::', 3, 'ipv6');
const deniedIPv6 = new BlockList();
for (const [ip, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  deniedIPv6.addSubnet(ip, bits, 'ipv6');
}

// These scholarly services can be routed through private DNS by a managed network.
// Keep the exception on exact HTTPS hostnames so TLS still authenticates each service.
const trustedScholarlyHosts = new Set([
  'arxiv.org', 'www.arxiv.org', 'export.arxiv.org', 'doi.org', 'dx.doi.org',
  'openreview.net', 'www.openreview.net', 'api.openreview.net', 'api2.openreview.net', 'api.crossref.org',
]);

function publicAddress({ address, family }) {
  return family === 4 ? !deniedIPv4.check(address) :
    globalIPv6.check(address, 'ipv6') && !deniedIPv6.check(address, 'ipv6');
}

function webURL(input, base) {
  let url;
  try {
    if (typeof input === 'string') {
      input = input.trim();
      if (/^(?:[a-z\d-]+\.)+[a-z]{2,}\//i.test(input)) input = 'https://' + input;
    }
    url = new URL(input, base);
  } catch {
    throw new AppError('请输入有效的论文链接或 DOI。');
  }
  requireValue(['https:', 'http:'].includes(url.protocol) && !url.username && !url.password && !url.port,
    '论文链接需要使用公开的 HTTP 或 HTTPS 地址。');
  url.hash = '';
  return url;
}

async function requestOnce(url, signal, limit) {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await lookup(host, { all: true });
  const permitted = url.protocol === 'https:' && trustedScholarlyHosts.has(host) ? addresses : addresses.filter(publicAddress);
  const address = permitted.find(entry => entry.family === 4) || permitted[0];
  requireValue(address, '论文链接指向了本地或私有网络地址。');
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = request(url, {
      signal,
      agent: false,
      lookup: (_, options, callback) => {
        if (options.all) callback(null, [address]);
        else callback(null, address.address, address.family);
      },
      headers: {
        'User-Agent': 'PaperReading/1.1 (local scholarly PDF reader)',
        'Accept': 'application/pdf,text/html,application/json,application/xml;q=0.9,*/*;q=0.6',
        'Accept-Encoding': 'gzip, br, deflate',
      },
    }, async response => {
      const { statusCode: status, headers } = response;
      if (status >= 300 || status < 200) {
        response.destroy();
        resolve({ status, headers });
        return;
      }
      const isText = /^(text\/|application\/(?:json|xml|atom\+xml))/i.test(headers['content-type'] || '');
      const maxBytes = isText ? Math.min(textLimit, limit) : limit;
      const decompress = { gzip: createGunzip, br: createBrotliDecompress, deflate: createInflate }[headers['content-encoding']];
      try {
        requireValue(Number(headers['content-length'] || 0) <= maxBytes, '文件超出下载大小上限。', 413);
        const stream = decompress ? response.pipe(decompress()) : response;
        if (decompress) response.on('error', error => stream.destroy(error));
        const chunks = [];
        let bytes = 0;
        for await (const chunk of stream) {
          bytes += chunk.length;
          requireValue(bytes <= maxBytes, '文件超出下载大小上限。', 413);
          chunks.push(chunk);
        }
        resolve({ status, headers, body: Buffer.concat(chunks, bytes) });
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    req.on('error', reject);
    req.end();
  });
}

export async function fetchResource(input, { limit = pdfLimit, timeout = 40_000, signal: externalSignal } = {}) {
  const deadline = AbortSignal.timeout(timeout);
  const signal = externalSignal ? AbortSignal.any([deadline, externalSignal]) : deadline;
  let url = webURL(input);
  for (let hops = 0; hops < 8; hops++) {
    signal.throwIfAborted();
    let result;
    try {
      result = await requestOnce(url, signal, limit);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(signal.aborted ? '下载超时，请稍后重试。' : '无法连接论文来源，请检查网络或换用 PDF 直链。', 502);
    }
    if (result.status >= 300 && result.status < 400 && result.headers.location) {
      url = webURL(result.headers.location, url);
      continue;
    }
    requireValue(result.body, '论文来源返回 HTTP ' + result.status + '，可尝试使用公开 PDF 直链。', 502);
    return { url: url.href, ...result };
  }
  throw new AppError('论文链接跳转次数过多。', 502);
}

export function identifySource(input) {
  requireValue(typeof input === 'string' && input.trim().length > 0 && input.length <= 4096, '请输入论文链接。');
  let source = input.trim().replace(/^doi:\s*/i, '');
  if (/^10\.\d{4,9}\//i.test(source)) {
    source = 'https://doi.org/' + source.split('/').map(encodeURIComponent).join('/');
  }
  const url = webURL(source);
  let doi = '';
  let arxiv = '';
  let review = '';
  if (/^(?:dx\.)?doi\.org$/i.test(url.hostname)) {
    try { doi = decodeURIComponent(url.pathname.slice(1)).toLowerCase(); } catch {}
    if (!/^10\.\d{4,9}\/[^\s]+$/i.test(doi)) doi = '';
    arxiv = doi.match(/^10\.48550\/arxiv\.(.+)$/i)?.[1] || '';
  }
  if (/^(?:(?:www|export)\.)?arxiv\.org$/i.test(url.hostname)) {
    arxiv = url.pathname.match(/^\/(?:abs|pdf|html|format|src|e-print)\/(.+?)\/?$/i)?.[1]?.replace(/\.pdf$/i, '') || '';
  }
  if (!/^(?:\d{4}\.\d{4,5}|[a-z.-]+\/\d{7})(?:v\d+)?$/i.test(arxiv)) arxiv = '';
  if (arxiv) arxiv = arxiv.toLowerCase();
  if (/^(?:www\.)?openreview\.net$/i.test(url.hostname) && /^\/(?:forum|pdf)$/.test(url.pathname)) {
    const note = url.searchParams.get('id');
    if (note && /^[\w-]{1,100}$/.test(note)) review = note;
  }
  const key = arxiv ? 'arxiv:' + arxiv : doi ? 'doi:' + doi : review ? 'openreview:' + review : 'url:' + url.href;
  return { url: url.href, arxiv, doi, review, key, aliases: [key, 'url:' + url.href] };
}

const entities = { amp: '&', apos: "'", quot: '"', lt: '<', gt: '>', nbsp: ' ', ensp: ' ', ndash: '–', mdash: '—', rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”', hellip: '…', minus: '−', times: '×' };

function decodeEntities(value) {
  return String(value || '').replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (match, name) => {
    if (name.startsWith('#')) {
      const code = name[1].toLowerCase() === 'x' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return entities[name.toLowerCase()] || match;
  });
}

function htmlText(value) {
  return decodeEntities(String(value || '')
    .replace(/<(?:script|style)\b[^>]*>[\s\S]*?<\/(?:script|style)>/gi, '')
    .replace(/<\/(?:p|div|section|h[1-6])>|<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, ''))
    .replace(/\r/g, '').replace(/[ \t]+/g, ' ').replace(/ *\n[ \n]*/g, '\n').trim();
}

function attributes(tag) {
  const result = Object.create(null);
  const contents = tag.replace(/^<[\w:-]+\s*|\/?>$/g, '');
  for (const match of contents.matchAll(/([^\s"'=<>/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/g)) {
    result[match[1].toLowerCase()] = decodeEntities(match[2] ?? match[3] ?? match[4] ?? '');
  }
  return result;
}

function tags(html, name) {
  return [...html.matchAll(new RegExp('<' + name + '\\b(?:"[^"]*"|\\x27[^\\x27]*\\x27|[^\\x22\\x27>])*>', 'gi'))];
}

const array = value => value == null ? [] : Array.isArray(value) ? value : [value];
const uniqueLabels = values => [...new Set(values.map(value => label(value, 300)).filter(Boolean))];
const affiliationNames = value => uniqueLabels(array(value).map(entry => typeof entry === 'string' ? entry : entry?.name));

function schemaAuthors(value) {
  return array(value).map(author => ({
    name: typeof author === 'string' ? author : author?.name || [author?.givenName, author?.familyName].filter(Boolean).join(' '),
    affiliations: affiliationNames(author?.affiliation),
  }));
}

function namedAuthors(names) {
  return names.map(name => ({ name, affiliations: [] }));
}

export function readLanding(html) {
  const meta = new Map();
  const authors = [];
  for (const [tag] of tags(html, 'meta')) {
    const attrs = attributes(tag);
    const key = (attrs.name || attrs.property || '').toLowerCase();
    const value = attrs.content?.trim();
    if (!key || !value) continue;
    if (!meta.has(key)) meta.set(key, []);
    meta.get(key).push(value);
    if (key === 'citation_author') authors.push({ name: value, affiliations: [] });
    if (['citation_author_institution', 'citation_author_affiliation'].includes(key) && authors.length) {
      authors.at(-1).affiliations.push(value);
    }
  }
  const first = (...keys) => keys.map(key => meta.get(key)?.[0]).find(Boolean);
  const schemas = [];
  for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (attributes('<script ' + attrs + '>').type?.toLowerCase() !== 'application/ld+json') continue;
    try {
      for (const record of array(JSON.parse(body))) schemas.push(...array(record?.['@graph']), record);
    } catch {}
  }
  const article = schemas.find(record => array(record?.['@type']).some(type => /(?:ScholarlyArticle|MedicalScholarlyArticle|Article|ResearchPaper|Chapter|Report|Preprint)$/i.test(type)));
  const pdfLinks = ['citation_pdf_url', 'eprints.document_url', 'bepress_citation_pdf_url'].flatMap(key => meta.get(key) || []);
  const paperLinks = array(article?.sameAs).filter(value => typeof value === 'string');
  for (const [tag] of tags(html, 'link')) {
    const attrs = attributes(tag);
    if (/application\/pdf/i.test(attrs.type || '')) pdfLinks.push(attrs.href);
  }
  for (const media of [...array(article?.encoding), ...array(article?.distribution), ...array(article?.associatedMedia)]) {
    if (/pdf/i.test((media?.encodingFormat || '') + ' ' + (media?.contentUrl || media?.downloadUrl || ''))) {
      pdfLinks.push(media.contentUrl || media.downloadUrl);
    }
  }
  for (const match of tags(html, 'a')) {
    const attrs = attributes(match[0]);
    if (!attrs.href) continue;
    const caption = htmlText(html.slice(match.index + match[0].length, match.index + match[0].length + 250).split(/<\/a\s*>/i)[0]);
    const text = [caption, attrs.title, attrs['aria-label']].filter(Boolean).join(' ');
    if (/(?:supplement|checklist|appendix|review report)/i.test(text) ||
      /(?:[/-](?:supplement\w*|checklist|appendix)\b|\.(?:checklist|appendix)\.pdf)/i.test(attrs.href)) continue;
    const paperLabel = /^(?:(?:read|view|download|open)\s+(?:the\s+)?)?(?:paper|full paper|full text|pdf|论文|全文)(?:\s+\(pdf\))?$/i.test(caption);
    const pdfPath = /\.pdf(?:[?#]|$)|\/pdf(?:[/?#]|$)/i.test(attrs.href);
    if (/^application\/pdf$/i.test(attrs.type || '') ||
      (pdfPath && (paperLabel || /\b(pdf|download|full text|view paper)\b/i.test(text)))) {
      pdfLinks.push(attrs.href);
    } else if (paperLabel || /^(?:arxiv|openreview|preprint|published version)$/i.test(caption)) {
      paperLinks.push(attrs.href);
    }
  }
  const abstractBlock = html.match(/<(blockquote|div|section|p)\b[^>]*\bclass=["'][^"']*\babstract\b[^"']*["'][^>]*>([\s\S]*?)<\/\1\s*>/i)?.[2];
  const doi = first('citation_doi', 'prism.doi', 'dc.identifier.doi');
  return {
    title: first('citation_title', 'dc.title', 'eprints.title') || article?.headline || article?.name,
    publishedAt: firstDate(first('citation_publication_date'), first('citation_date'), article?.datePublished,
      first('prism.publicationdate'), first('article:published_time'), first('dcterms.issued'),
      first('dc.date.issued'), first('citation_online_date'), first('dc.date'), first('dcterms.date')),
    pageTitle: first('og:title') || htmlText(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]),
    authors: authors.length ? authors : [...schemaAuthors(article?.author), ...namedAuthors(meta.get('dc.creator') || [])],
    authorDetails: schemaAuthors(article?.author),
    affiliations: uniqueLabels(meta.get('citation_institution') || []),
    abstract: htmlText(first('citation_abstract', 'dc.description.abstract', 'dcterms.abstract') ||
      article?.abstract || abstractBlock || article?.description || '')
      .replace(/^abstract\s*[:：]?\s*/i, ''),
    doi: doi?.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, ''),
    pdfLinks: [...new Set(pdfLinks.filter(Boolean))],
    paperLinks: [...new Set(paperLinks)],
  };
}

async function crossref(doi, get) {
  if (!/^10\.\d{4,9}\/[^\s]+$/i.test(doi || '')) return {};
  try {
    const { body } = await get('https://api.crossref.org/works/' + encodeURIComponent(doi), { limit: textLimit, timeout: 9_000 });
    const work = JSON.parse(body.toString('utf8')).message || {};
    return {
      title: htmlText(work.title?.[0]),
      doi: work.DOI,
      publishedAt: firstDate(...[work.published, work['published-online'], work['published-print'], work.issued]
        .map(date => date?.['date-parts']?.[0])),
      abstract: htmlText(work.abstract).replace(/^abstract\s*[:：]?\s*/i, ''),
      authors: array(work.author).map(author => ({
        name: author.name || [author.given, author.family].filter(Boolean).join(' '),
        affiliations: affiliationNames(author.affiliation),
      })),
      pdfLinks: array(work.link).filter(item => /pdf/i.test(item['content-type'] || '') || /\.pdf(?:[?#]|$)/i.test(item.URL || ''))
        .map(item => item.URL),
    };
  } catch {
    return {};
  }
}

async function reviewMetadata(id, get) {
  for (const base of ['https://api2.openreview.net', 'https://api.openreview.net']) {
    try {
      const { body } = await get(base + '/notes?id=' + encodeURIComponent(id), { limit: textLimit, timeout: 5_000 });
      const note = JSON.parse(body.toString('utf8')).notes?.[0];
      const content = note?.content;
      if (!content) continue;
      const field = name => content[name]?.value ?? content[name];
      return {
        title: field('title'),
        publishedAt: Number.isSafeInteger(note.pdate) && note.pdate > 0 && note.pdate <= 8.64e15 ?
          firstDate(new Date(note.pdate).toISOString()) : null,
        abstract: field('abstract'),
        authors: namedAuthors(array(field('authors'))),
        affiliations: affiliationNames(field('affiliations')),
      };
    } catch {}
  }
  return {};
}

function isPdf(resource) {
  return resource?.body?.subarray(0, 1024).includes(Buffer.from('%PDF-'));
}

function sameWork(reference, title, authors) {
  if (!title || paperTitleKey(title) !== paperTitleKey(reference.title)) return false;
  if (!reference.authors?.length) return true;
  const names = new Set(reference.authors.map(author => personKey(author.name)).filter(Boolean));
  return authors?.some(author => names.has(personKey(author.name)));
}

let arxivSearchQueue = Promise.resolve();
let lastArxivSearch = 0;

export function queryArxiv(parameters, get = fetchResource, signal) {
  const lookup = arxivSearchQueue.then(async () => {
    const delay = lastArxivSearch + 3000 - Date.now();
    if (delay > 0) await pause(delay, undefined, { signal });
    signal?.throwIfAborted();
    lastArxivSearch = Date.now();
    const url = new URL('https://export.arxiv.org/api/query');
    url.search = new URLSearchParams(parameters);
    const { body } = await get(url.href, { limit: textLimit, timeout: 12_000, signal });
    const atom = body.toString('utf8');
    requireValue(/<feed(?:\s|>)/.test(atom), 'arXiv 暂未返回有效的检索结果。', 502);
    return [...atom.matchAll(/<entry(?:\s[^>]*)?>([\s\S]*?)<\/entry>/g)].flatMap(([, entry]) => {
      const tag = pattern => htmlText(entry.match(pattern)?.[1]);
      const link = tag(/<id>([\s\S]*?)<\/id>/);
      let source;
      try { source = identifySource(link); } catch { return []; }
      if (!source.arxiv) return [];
      return [{ source, title: tag(/<title>([\s\S]*?)<\/title>/), abstract: tag(/<summary>([\s\S]*?)<\/summary>/),
        publishedAt: tag(/<published>([\s\S]*?)<\/published>/).slice(0, 10),
        authors: namedAuthors([...entry.matchAll(/<name>([\s\S]*?)<\/name>/g)].map(match => htmlText(match[1]))) }];
    });
  });
  arxivSearchQueue = lookup.catch(() => {});
  return lookup;
}

async function findPublicPreprint(reference, get) {
  if (!reference.title || !reference.authors?.length) return null;
  try {
    const papers = await queryArxiv({ search_query: 'ti:"' + reference.title.replace(/"/g, ' ') + '"', max_results: '5' }, get);
    return papers.find(candidate => sameWork(reference, candidate.title, candidate.authors))?.source || null;
  } catch { return null; }
}

export async function downloadPaper(source, get = fetchResource, allowFallback = true) {
  let primary = source.url;
  let canonical = source.url;
  let catalog = Promise.resolve({});
  if (source.arxiv) {
    primary = 'https://arxiv.org/pdf/' + source.arxiv;
    canonical = 'https://arxiv.org/abs/' + source.arxiv;
    catalog = get(canonical, { limit: textLimit, timeout: 12_000 })
      .then(resource => {
        const html = resource.body.toString('utf8');
        const data = readLanding(html);
        data.publishedAt = firstDate(html.match(/\bSubmitted on\s+(\d{1,2}\s+[a-z]+\s+\d{4})/i)?.[1], data.publishedAt);
        return data;
      }).catch(() => ({}));
  }
  if (source.review) {
    primary = 'https://openreview.net/pdf?id=' + source.review;
    canonical = 'https://openreview.net/forum?id=' + source.review;
    catalog = reviewMetadata(source.review, get);
  }

  let resource;
  let error;
  try { resource = await get(primary); } catch (failure) { error = failure; }
  const landing = resource && !isPdf(resource) ? readLanding(resource.body.toString('utf8')) : {};
  const doi = source.doi || landing.doi || '';
  const attempts = new Set([primary, resource?.url]);
  const followPdf = async candidates => {
    for (const link of (candidates || []).slice(0, 5)) {
      let target;
      try { target = webURL(link, resource?.url || canonical).href; } catch { continue; }
      if (attempts.has(target)) continue;
      attempts.add(target);
      try {
        const candidate = await get(target, { timeout: 35_000 });
        if (isPdf(candidate)) return candidate;
      } catch (failure) {
        error ||= failure;
      }
    }
  };

  const venuePromise = doi && !source.arxiv ? crossref(doi, get) : Promise.resolve({});
  const directPdf = isPdf(resource) ? resource : await followPdf(landing.pdfLinks);
  const [extra, venue] = await Promise.all([catalog, venuePromise]);
  const pdf = directPdf || await followPdf(venue.pdfLinks);
  const metadata = [extra, landing, venue];
  const aliases = [...source.aliases, 'url:' + canonical];
  if (resource?.url) aliases.push('url:' + resource.url);
  if (doi) aliases.push('doi:' + doi.toLowerCase());
  if (pdf) return { bytes: pdf.body, canonical, pdfUrl: pdf.url, doi, aliases: [...aliases, 'url:' + pdf.url], metadata };

  if (allowFallback && !source.arxiv) {
    const reference = metadata.find(record => paperTitleKey(record.title));
    if (reference) {
      // A fallback PDF can be an earlier preprint. Keep the original publication's date.
      const combine = copy => ({ ...copy, canonical, doi: doi || copy.doi, aliases: [...aliases, ...copy.aliases],
        metadata: [...metadata, ...copy.metadata.map(record => ({ ...record, publishedAt: null }))] });
      for (const link of (landing.paperLinks || []).slice(0, 3)) {
        try {
          const alternate = identifySource(webURL(link, resource?.url || canonical).href);
          if (alternate.key === source.key || attempts.has(alternate.url)) continue;
          attempts.add(alternate.url);
          const copy = await downloadPaper(alternate, get, false);
          if (copy.metadata.some(record => sameWork(reference, record.title, record.authors))) return combine(copy);
        } catch {}
      }
      const preprint = await findPublicPreprint(reference, get);
      if (preprint) {
        try { return combine(await downloadPaper(preprint, get, false)); } catch {}
      }
    }
  }
  if (error) throw error;
  throw new AppError('这个页面没有可下载的公开 PDF。可以换用论文的 PDF 直链或其他开放获取版本。', 422);
}

function nameKey(value) {
  return String(value || '').normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

const institution = /\b(?:universit\w*|university|college|institute|institut|laborator\w*|academy|polytechnic|school of|department of|center for|centre for|google (?:research|brain)|deepmind|meta ai|microsoft research|openai|nvidia|apple machine learning|allen ai|hugging face)\b|大学|学院|研究所|实验室/i;

function displayName(value) {
  const name = label(value);
  const inverted = /^([^,]+),\s*([^,]+)$/.exec(name);
  return inverted && !institution.test(name) ? inverted[2] + ' ' + inverted[1] : name;
}

function personKey(value) {
  return nameKey(displayName(value)).replace(/ł/g, 'l').replace(/ø/g, 'o').replace(/æ/g, 'ae');
}

function printedAffiliations(page, front, authors) {
  const lines = front.split('\n').map(line => line.trim()).filter(Boolean);
  const names = new Set(authors.map(author => personKey(author.name)));
  const matching = line => personKey(line?.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹\d*†‡∗✦]+$/g, ''));
  const footnotes = new Map();
  for (const match of page.matchAll(/^[ \t]*([†‡§¶])\s*Work (?:performed|done) (?:while )?at ([^\n.]+)[.]?\s*$/gim)) {
    footnotes.set(match[1], label(match[2], 250) + '（工作完成时）');
  }
  const result = new Map();
  for (const [index, line] of lines.entries()) {
    const key = matching(line);
    if (!names.has(key)) continue;
    const unit = lines[index + 1];
    const email = lines[index + 2];
    const bound = names.size === 1 || (!names.has(matching(lines[index - 1])) &&
      (/^[\w.+-]+@[\w.-]+\.[a-z]{2,}$/i.test(email || '') || names.has(matching(email))));
    const linked = bound && unit && unit.length < 180 && institution.test(unit) && !/@|https?:/.test(unit) ? [unit] : [];
    for (const [marker, affiliation] of footnotes) {
      if (line.endsWith(marker)) linked.push(affiliation);
    }
    if (linked.length) result.set(key, linked);
  }
  return result;
}

function pdfAbstract(pages) {
  const head = pages.slice(0, 2).join('\n').replace(/\u00ad/g, '');
  const match = /(?:^|\n)[ \t]*(?:abstract|a\s+b\s+s\s+t\s+r\s+a\s+c\s+t|摘要)\b[ \t]*(?:[.—–:\-：][ \t]*)?/im.exec(head) ||
    /(?:^|\n)[ \t]*摘要[ \t]*[:：]?/m.exec(head);
  if (!match) return '';
  const body = head.slice(match.index + match[0].length).trim();
  const nextHeading = /\n\s*(?:(?:(?:[1I][.\s]+)?(?:introduction|overview|background|related work|引言|绪论))\s*(?:[.:：]|\n|$)|(?:keywords?|index terms|ccs concepts|关键词)\b)/i.exec(body);
  return body.slice(0, nextHeading?.index ?? 3600).replace(/(\p{L})-\s*\n\s*(\p{Ll})/gu, '$1$2').replace(/\s+/g, ' ').trim();
}

function pdfNames(author, page, title) {
  const names = String(author || '').split(/\s*;\s*|\s+\band\b\s+|\s*,\s*(?=[^,]*\s[^,]*$)|\n/i).map(name => label(name))
    .filter(name => name && !/^(?:author|anonymous|unknown|arxiv)$/i.test(name) && !institution.test(name));
  if (names.length || !page || !title) return namedAuthors(names);
  const lines = page.split('\n').map(line => line.trim()).filter(Boolean);
  const titleWords = nameKey(title);
  const lastTitleLine = lines.slice(0, 12).findLastIndex(line => line.length >= 8 && titleWords.includes(nameKey(line)) && nameKey(line).length >= 5);
  if (lastTitleLine < 0) return [];
  const candidates = [];
  for (const line of lines.slice(lastTitleLine + 1, lastTitleLine + 6)) {
    if (institution.test(line) || /abstract|摘要|@|https?:/i.test(line)) break;
    for (const part of line.split(/\s*[,;]\s*|\s+and\s+|\s{3,}/i)) {
      const possible = part.replace(/[⁰¹²³⁴⁵⁶⁷⁸⁹\d*†‡∗✦]+/g, '').trim();
      if (/^(?:[\p{Lu}][\p{L}.'’\-]*\s+){1,4}[\p{Lu}][\p{L}.'’\-]+$/u.test(possible)) candidates.push(possible);
    }
  }
  return namedAuthors(candidates);
}

export function makeMetadata(download, extracted, candidate) {
  const { pages = [], title: documentTitle, author } = extracted || {};
  const usableTitle = value => typeof value === 'string' && value.trim().length > 2 &&
    !/^(?:untitled|openreview|article|document|arxiv(?:\.org)?|microsoft word)(?:\s*[|:]|$)/i.test(value.trim());
  const fallbackName = (() => {
    try {
      return decodeURIComponent(new URL(download.canonical).pathname.split('/').filter(Boolean).at(-1) || '')
        .replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ');
    } catch { return ''; }
  })();
  const pdfTitle = usableTitle(documentTitle) ? documentTitle : '';
  const metadataTitle = download.metadata.find(data => usableTitle(data.title))?.title || pdfTitle;
  const firstLines = (pages[0] || '').split('\n').map(line => line.trim()).filter(line => line.length > 8 && !/^(?:arXiv:|http|abstract|摘要|doi:)/i.test(line));
  const pageTitle = download.metadata.find(data => usableTitle(data.pageTitle))?.pageTitle;
  const title = label((metadataTitle || pageTitle || firstLines[0] || fallbackName || '未命名论文').replace(/^\[[^\]]+\]\s*/, '')
    .replace(/\$(\p{L})_(\{?\d+\}?)\$/gu, (_, symbol, digits) => symbol + digits.replace(/[{}]/g, '').replace(/\d/g, digit => '₀₁₂₃₄₅₆₇₈₉'[Number(digit)])), 600);
  const supplied = download.metadata.find(data => data.authors?.some(author => author.name))?.authors || pdfNames(author, pages[0], title);
  const allAuthors = download.metadata.flatMap(data => [...(data.authors || []), ...(data.authorDetails || [])]);
  const front = (pages[0] || '').split(/(?:^|\n)\s*(?:abstract\b|摘要)/i)[0].slice(0, 4500);
  const fromPdf = printedAffiliations(pages[0] || '', front, supplied);
  const seen = new Set();
  const authors = supplied.flatMap(item => {
    const name = displayName(item.name);
    const key = personKey(name);
    if (!key || seen.has(key)) return [];
    seen.add(key);
    const related = allAuthors.filter(other => personKey(other.name) === key);
    return [{ name, affiliations: uniqueLabels([
      ...(item.affiliations || []), ...related.flatMap(other => other.affiliations || []), ...(fromPdf.get(key) || []),
    ]) }];
  });
  const extractedAffiliations = front.split('\n').map(line => line.replace(/^[\s\d⁰¹²³⁴⁵⁶⁷⁸⁹*†‡∗]+/, '').trim())
    .filter(line => line.length <= 180 && institution.test(line) && !nameKey(title).includes(nameKey(line)) && !/@|https?:\/\//.test(line));
  const linked = new Set(authors.flatMap(item => item.affiliations).map(nameKey));
  const affiliations = uniqueLabels([...download.metadata.flatMap(data => data.affiliations || []), ...extractedAffiliations])
    .filter(item => !linked.has(nameKey(item))).slice(0, 35);
  const abstract = (download.metadata.find(data => typeof data.abstract === 'string' && data.abstract.trim())?.abstract || pdfAbstract(pages)).trim().slice(0, 25_000);
  const publishedAt = firstDate(...download.metadata.map(data => data.publishedAt)) ||
    publicationFallback(download.canonical, pages[0], candidate);
  return { title, authors, affiliations, abstract, ...(publishedAt && { publishedAt }) };
}
