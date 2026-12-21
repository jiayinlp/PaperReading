import { excerpt, requireValue } from './util.js';

const string = { type: 'string' };
function record(properties) {
  return { type: 'object', properties, required: Object.keys(properties), additionalProperties: false };
}

export const screenSchema = record({ reviews: { type: 'array', items: record({
  number: { type: 'integer' }, verdict: { type: 'string', enum: ['include', 'uncertain', 'exclude'] }, reason: string,
}) } });
export const readingSchema = record({ findings: { type: 'array', items: record({
  point: string, page: { type: 'integer' }, quote: string,
}) }, limitations: string });

function parse(source) {
  try { return JSON.parse(source.trim().replace(/^`{3}(?:json)?\s*|\s*`{3}$/gi, '')); }
  catch { return null; }
}

export function abstractSnapshot(papers) {
  const available = papers.filter(item => item.abstract.trim()).length;
  requireValue(available, '所选论文都没有摘要，请先补充摘要。', 422);
  const budget = Math.min(5000, Math.floor(96_000 / available));
  return papers.map(({ title, abstract }, index) => ({
    number: index + 1, title, abstract: excerpt(abstract.trim(), budget), truncated: abstract.trim().length > budget,
  }));
}

export function screenPrompt(materials, focus, language) {
  const request = language === 'en' ?
    'Screen abstracts for relevance to the focus or, if blank, the shared research question. Return one review per supplied number, most relevant first. Use include for directly relevant papers, uncertain for insufficient evidence, exclude for tangential work. Give a short reason in English grounded in the abstract. Do not force a quota or infer results from missing text.' :
    '根据调研重点筛选摘要。未指定重点时，按这组论文的共同研究问题判断。只评价给出的编号，每篇恰好一次，按相关性从高到低排列。直接相关用 include，依据不足用 uncertain，偏题用 exclude。每篇用一句简短中文说明具体依据。没有名额要求，不从缺失信息推断结论。';
  return [JSON.stringify(materials.filter(item => item.abstract)), request + '\n' + focus];
}

export function parseScreen(source, materials) {
  const reviews = parse(source)?.reviews;
  const remaining = new Set(materials.filter(item => item.abstract).map(item => item.number));
  const valid = Array.isArray(reviews) && reviews.every(item => remaining.delete(item?.number) &&
    ['include', 'uncertain', 'exclude'].includes(item.verdict) && typeof item.reason === 'string' && item.reason.trim());
  requireValue(valid && !remaining.size, '初筛结果有遗漏、重复或无效编号，请从看板重试。', 502);
  const missing = materials.filter(item => !item.abstract).map(({ number }) => ({ number, verdict: 'missing', reason: '' }));
  return { reviews: reviews.map(({ number, verdict, reason }) => ({ number, verdict, reason: reason.trim() })).concat(missing) };
}

// Keep page numbers intact. For long PDFs take complementary sections and
// passages matching the question before filling the budget across the paper.
const sections = [
  /\b(methods?|approach|algorithm|architecture|framework|procedure)\b|方法|算法|框架|架构/i,
  /\b(experiments?|results?|evaluation|ablation|dataset|benchmarks?|budget|baselines?|table)\b|实验|评测|消融|基线|预算|结果/i,
  /\b(limitations?|discussion|threats to validity|failure modes?|conclusion|future work)\b|局限|不足|讨论|结论|未来工作/i,
];

export function passages(pages, focus, budget = 36_000) {
  const terms = focus.toLowerCase().match(/[a-z0-9-]{3,}/g) || [];
  const pairs = [...focus.matchAll(/(?=([\p{Script=Han}]{2}))/gu)].map(m => m[1]);
  const keywords = [...new Set(terms.concat(pairs))].slice(0, 40);
  const parts = [];
  for (const [index, page] of pages.entries()) {
    let rest = page.trim();
    while (rest) {
      const chunk = excerpt(rest, 1500);
      const boundary = rest.length > chunk.length ? Math.max(chunk.lastIndexOf('\n'), chunk.lastIndexOf('. '), chunk.lastIndexOf('。')) : -1;
      const text = boundary > 850 ? chunk.slice(0, boundary + 1) : chunk;
      const lower = text.toLowerCase();
      const hits = keywords.filter(word => lower.includes(word)).length;
      const topics = sections.map(re => re.test(text));
      parts.push({ page: index + 1, text, topics, score: hits * 3 + topics.filter(Boolean).length });
      rest = rest.slice(text.length).trimStart();
    }
  }
  requireValue(parts.length, '精读需要可提取文字的 PDF，请调整入选列表。', 422);
  const ranked = parts.toSorted((a, b) => b.score - a.score);
  const selected = new Set();
  const add = part => {
    if (part && !selected.has(part) && part.text.length <= budget) {
      selected.add(part);
      budget -= part.text.length;
    }
  };
  for (const [i] of sections.entries()) ranked.filter(p => p.topics[i]).slice(0, 3).forEach(add);
  ranked.filter(p => p.score >= 3).slice(0, 8).forEach(add);
  // Uniform coverage protects against missing headings and cross-language queries.
  for (let i = 0; i < 12; i++) add(parts[Math.round(i * (parts.length - 1) / 11)]);
  ranked.forEach(add);
  return { partial: selected.size < parts.length, passages: parts.filter(p => selected.has(p)).map(({ page, text }) => ({ page, text })) };
}

export function readingPrompt(title, evidence, focus, language) {
  const request = language === 'en' ?
    'Read this paper in light of the focus. Report 2–4 specific findings on method, experimental design, budgets, baselines, ablations and limitations where supported. Each point needs the supplied PDF page number and a short verbatim contiguous quote from that page, in its original language. No ellipses or invented quotes. State evidence gaps in limitations. Write the analysis in English.' :
    '围绕重点精读这篇论文。根据证据提取 2 至 4 条具体发现，关注方法、实验设计、预算、基线、消融和局限。每条给出材料中的 PDF 页码和该页一小段连续原句，保留原文语言，不加省略号，不得编造引文。limitations 说明证据缺口。分析用中文。';
  return [JSON.stringify({ title, ...evidence }), request + '\n' + focus];
}

const normalize = value => value.normalize('NFC').replace(/\s+/gu, ' ').trim();
export function parseReading(source, evidence) {
  const result = parse(source);
  const findings = [];
  if (Array.isArray(result?.findings)) {
    for (const item of result.findings) {
      if (!Number.isInteger(item?.page) || typeof item.quote !== 'string' || typeof item.point !== 'string' || !item.point.trim()) continue;
      const quote = normalize(item.quote);
      if (quote.length < 8 || quote.length > 800) continue;
      if (!evidence.passages.some(part => part.page === item.page && normalize(part.text).includes(quote))) continue;
      findings.push({ page: item.page, quote, point: item.point.trim() });
      if (findings.length === 4) break;
    }
  }
  requireValue(findings.length && typeof result.limitations === 'string', '精读没有可在所引页定位的原句，请从看板重试。', 502);
  return { findings, limitations: result.limitations.trim(), partial: evidence.partial, omitted: result.findings.length - findings.length };
}
