import { setTimeout as delay } from 'node:timers/promises';
import { fetchResource, identifySource, queryArxiv } from './source.js';
import { mixRanked, preferenceSeeds, scorer } from './recommendations.js';
import { AppError, cleanError, label, paperTitleKey, requireValue } from './util.js';

const stopWords = new Set(('a an and are as at based be by can for from how in into is it its new of on or '
  + 'our paper study than that the their these this to toward towards via we with work using uses used').split(' '));
const paperTypes = new Set(['article', 'preprint', 'review', 'report', 'posted-content', 'proceedings-article']);

function keywords(text) {
  return (text.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [])
    .filter(word => (word.length >= 3 || /\p{Script=Han}/u.test(word)) && !stopWords.has(word) && !/^\d+$/.test(word));
}

function terms(text) {
  const words = keywords(text);
  return new Set([...words, ...words.slice(1).map((word, index) => words[index] + ' ' + word)]);
}

function coverage(seed, match) {
  let total = 0;
  let shared = 0;
  for (const term of seed) {
    const weight = term.includes(' ') ? 1.75 : 1;
    total += weight;
    if (match.has(term)) shared += weight;
  }
  return total ? shared / total : 0;
}

function descriptiveTitle(title) {
  const subtitle = title.split(/:\s+/).slice(1).join(': ');
  return label(subtitle.length > 28 ? subtitle : title, 250);
}

export function discoveryProfile(papers, topic, saved = null) {
  const liked = papers.filter(paper => paper.reaction === 'like');
  const disliked = papers.filter(paper => paper.reaction === 'dislike');
  const seeds = (liked.length ? liked : papers.filter(paper => !paper.reaction).slice(0, 16)).map(paper => descriptiveTitle(paper.title));
  const queries = [];
  for (const title of seeds) {
    const seed = terms(title);
    if (seed.size && queries.every(query => coverage(seed, terms(query)) < .6)) queries.push(title);
    if (queries.length === 3) break;
  }
  const query = topic || saved?.query;
  requireValue(query || queries.length, '请填写调研主题，或为库中的相关论文标记 Like。');
  return { liked: liked.length, disliked: disliked.length, positiveTitles: seeds,
    negativeTitles: disliked.map(paper => descriptiveTitle(paper.title)),
    publicQuery: query || '', mix: saved?.mix, fields: saved?.fields,
    queries: query ? [query] : queries, fallbackQueries: queries };
}

function sources(links) {
  const unique = new Map();
  for (const link of links) {
    if (typeof link !== 'string' || !link) continue;
    try {
      const source = identifySource(link);
      if (!unique.has(source.key)) unique.set(source.key, source);
    } catch {}
  }
  return [...unique.values()];
}

function identities(links) {
  return sources(links).map(source => source.arxiv ? 'arxiv:' + source.arxiv.replace(/v\d+$/i, '') : source.key);
}

function abstractFromIndex(index) {
  const words = [];
  if (!index || typeof index !== 'object') return '';
  for (const [word, positions] of Object.entries(index)) {
    if (!Array.isArray(positions)) continue;
    for (const position of positions) if (Number.isInteger(position) && position >= 0 && position < 340) words[position] = word;
  }
  return words.join(' ').trim();
}

function openAlexCandidate(work, index) {
  if (!work || (work.type && !paperTypes.has(work.type)) || work.is_retracted) return null;
  const oa = work.best_oa_location;
  const primary = work.primary_location;
  const candidates = sources([oa?.landing_page_url, oa?.pdf_url, work.doi, primary?.landing_page_url, primary?.pdf_url]);
  const arxiv = candidates.filter(source => source.arxiv);
  const links = [...new Set([...arxiv, ...candidates].map(source => source.url))].slice(0, 4);
  const title = label(work.display_name || work.title, 600);
  if (!paperTitleKey(title) || !links.length) return null;
  return { title, links, identities: identities(candidates.map(source => source.url)), publishedAt: label(work.publication_date, 10),
    provider: 'OpenAlex', abstract: abstractFromIndex(work.abstract_inverted_index), rank: index };
}

export function rankDiscoveries(candidates, papers, profile, topic, day) {
  const existingTitles = new Set(papers.map(paper => paperTitleKey(paper.title)));
  const existingIds = new Set(papers.flatMap(paper => identities([paper.sourceUrl, paper.pdfUrl, paper.doi])));
  const signals = preferenceSeeds(papers);
  const score = scorer({ positive: [...profile.positiveTitles, ...signals.positive],
    negative: [...profile.negativeTitles, ...signals.negative], fields: profile.fields,
    topic: topic || profile.publicQuery || '' });
  const ranked = candidates.flatMap(candidate => {
    const titleKey = paperTitleKey(candidate.title);
    const ids = candidate.identities || identities(candidate.links);
    if (!titleKey || existingTitles.has(titleKey) || ids.some(id => existingIds.has(id))) return [];
    // Daily discovery screens the abstract locally before any PDF or model call.
    if (profile.mix && !candidate.abstract?.trim()) return [];
    const age = (Date.parse(day) - Date.parse(candidate.publishedAt)) / 86_400_000;
    const recent = Number.isFinite(age) && age >= 0 ? Math.max(0, 1 - age / 1100) * .16 : 0;
    const evaluated = score(candidate, .5 / (1 + (candidate.rank || 0) / 9) + recent);
    // Allow a cross-language match from semantic search, but never promote
    // an unrelated keyword result solely because the source ranked it high.
    const crossLanguage = /\p{Script=Han}/u.test(topic || profile.publicQuery || profile.queries[0]) !==
      /\p{Script=Han}/u.test(candidate.title);
    if (!evaluated.relevance && !evaluated.negative && candidate.provider === 'OpenAlex' && crossLanguage && candidate.rank < 4) {
      evaluated.reason = { category: 'related', matches: [], source: 'search' };
    }
    return [{ candidate, titleKey, ids, ...evaluated }];
  }).sort((left, right) => right.score - left.score);

  const results = [];
  for (const { candidate, titleKey, ids, reason, score: evaluatedScore } of ranked) {
    if (existingTitles.has(titleKey) || ids.some(id => existingIds.has(id))) continue;
    existingTitles.add(titleKey);
    for (const id of ids) existingIds.add(id);
    const { title, links, publishedAt, provider } = candidate;
    results.push({ title, links, publishedAt, provider, reason, score: evaluatedScore });
  }
  const selected = profile.mix ? mixRanked(results, profile.mix) : results;
  return selected.map(({ score, ...candidate }) => candidate);
}

let lastOpenAlex = 0;

async function searchOpenAlex(query, signal, get) {
  const wait = lastOpenAlex + 1100 - Date.now();
  if (wait > 0) await delay(wait, undefined, { signal });
  signal?.throwIfAborted();
  lastOpenAlex = Date.now();
  const url = new URL('https://api.openalex.org/works');
  url.search = new URLSearchParams({
    'search.semantic': query, filter: 'is_oa:true,is_retracted:false',
    per_page: '28',
    select: 'display_name,doi,publication_date,best_oa_location,primary_location,abstract_inverted_index,type,is_retracted',
  });
  const key = process.env.OPENALEX_API_KEY?.trim();
  if (key) url.searchParams.set('api_key', key);
  const { body } = await get(url.href, { timeout: 14_000, limit: 3_000_000, signal });
  let rows;
  try { rows = JSON.parse(body.toString('utf8')).results; } catch {}
  requireValue(Array.isArray(rows), 'OpenAlex 暂未返回有效的检索结果。', 502);
  return rows.map(openAlexCandidate).filter(Boolean);
}

async function searchPreprints(queries, signal, get) {
  const phrases = [...new Set(queries.flatMap(query => {
    const words = keywords(query).slice(0, 7);
    return words.length === 1 ? words : words.slice(1).map((word, index) => words[index] + ' ' + word);
  }))].slice(0, 8);
  if (!phrases.length) return null;
  const records = await queryArxiv({ search_query: phrases.map(phrase => 'all:"' + phrase + '"').join(' OR '),
    max_results: '30', sortBy: 'relevance' }, get, signal);
  return records.map(({ source, title, abstract, publishedAt }, rank) => ({
    title: label(title, 600), abstract, publishedAt, rank, links: [source.url], provider: 'arXiv',
  }));
}

export async function searchDiscoveries({ profile, papers, topic, day, target, signal, get = fetchResource }) {
  const candidates = [];
  const warnings = new Set();
  let searched = false;
  for (const query of profile.queries) {
    try {
      candidates.push(...await searchOpenAlex(query, signal, get));
      searched = true;
    } catch (error) {
      signal?.throwIfAborted();
      warnings.add('OpenAlex：' + cleanError(error));
      break;
    }
  }
  let ranked = rankDiscoveries(candidates, papers, profile, topic, day);
  const missingCategory = Object.entries(profile.mix || {}).some(([key, weight]) =>
    weight * target >= 50 && !ranked.some(row => row.reason.category === key));
  if (ranked.length < target * 2 || missingCategory) {
    try {
      const preprints = await searchPreprints([...profile.queries, ...profile.fallbackQueries], signal, get);
      if (preprints) {
        candidates.push(...preprints);
        searched = true;
        ranked = rankDiscoveries(candidates, papers, profile, topic, day);
      }
    } catch (error) {
      signal?.throwIfAborted();
      warnings.add('arXiv：' + cleanError(error));
    }
  }
  if (!searched) throw new AppError('公开论文检索暂时失败。' + [...warnings].join(' '), 502);
  return { candidates: ranked.slice(0, target * 3 + 5), warnings: [...warnings],
    screened: candidates.filter(c => c.abstract?.trim()).length, missing: candidates.filter(c => !c.abstract?.trim()).length };
}
