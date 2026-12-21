import { defaultMix, savedProfile, words } from './profile.js';

function terms(text) {
  const list = words(text);
  return new Set([...list, ...list.slice(1).map((w, i) => list[i] + ' ' + w)]);
}

const challenge = /\b(negative results?|fails?|failure modes?|counterexamples?|rethink\w*|limitations?|pitfalls?|revisiting|overestimat\w*|bias(?:ed)?|cannot|replicat\w*|not (?:always|necessarily)|is hard|do(?:es)? not outperform)\b|反例|局限|失效|失败|反思|未能超越|负面结果/i;
const methods = /\b(algorithm|method|optimization|framework|adaptation|applications?|approach|estimation|transfer|benchmark|strategy|inference)\b|跨领域|迁移|方法|评估|优化|算法/i;

function compare(seed, content) {
  let weight = 0;
  const matched = [];
  for (const term of seed) {
    if (!content.has(term)) continue;
    weight += term.includes(' ') ? 1.75 : 1;
    matched.push(term);
  }
  return { value: Math.min(1, weight / Math.max(1, Math.min(10, seed.size * .9))), matched };
}

function strongest(seeds, content) {
  let best = { value: 0, matched: [] };
  for (const seed of seeds) {
    const pair = compare(seed, content);
    if (pair.value > best.value) best = pair;
  }
  return best;
}

export function preferenceSeeds(papers) {
  const rated = papers.filter(p => p.reaction);
  // Explicit reasons can differentiate two papers in the same area. These
  // phrases are local ranking signals and must never become public queries.
  const seeds = reaction => rated.filter(p => p.reaction === reaction)
    .flatMap(p => [p.title, p.preferenceNote, p.approach?.slice(0, 320)].filter(Boolean));
  return { positive: seeds('like'), negative: seeds('dislike') };
}

export function scorer({ positive, negative, fields = {}, topic = '' }) {
  const liked = positive.map(terms), disliked = negative.map(terms);
  const topics = [fields.topics, fields.questions, fields.opportunities].filter(Boolean).map(terms);
  const transferable = [fields.methods, fields.experiments].filter(Boolean).map(terms);
  const avoid = terms(fields.avoid || ''), focus = terms(topic);
  return (paper, prior = 0) => {
    const text = paper.title + ' ' + (paper.abstract || '').slice(0, 2500);
    const content = terms(text);
    const interest = strongest(topics, content), shared = strongest(transferable, content);
    const direction = compare(focus, content), like = strongest(liked, content);
    const negative = Math.max(strongest(disliked, content).value, compare(avoid, content).value);
    const direct = Math.max(interest.value, direction.value, like.value);
    const relevance = Math.max(direct, shared.value);
    const critical = challenge.exec(text)?.[0];
    const technique = methods.exec(text)?.[0];
    let category = 'related';
    if (critical && relevance) category = 'challenge';
    else if (shared.value > direct || (technique && direct > 0 && direct < .3)) category = 'transfer';
    else if (!relevance) category = 'other';
    const matched = [...new Set([direction, interest, shared, like].flatMap(p => p.matched))]
      .sort((a, b) => b.length - a.length);
    const matches = [];
    for (const term of matched) {
      if (!matches.some(value => value.includes(term))) matches.push(term);
      if (matches.length === 3) break;
    }
    const reason = { category, matches, cue: category === 'challenge' ? critical : category === 'transfer' ? technique : undefined,
      source: direction.value ? 'topic' : interest.value || shared.value ? 'profile' : like.value ? 'liked' : 'other' };
    const score = prior + 1.5 * like.value + 2 * interest.value + 1.3 * shared.value + 2.4 * direction.value - 1.7 * negative;
    return { reason, score, relevance, negative };
  };
}

// Weighted interleaving works for short lists, failed imports and long card
// queues. Never relabel a weak match just to reach a percentage.
export function mixRanked(rows, mix = defaultMix, keepAll = false) {
  const pools = { related: [], transfer: [], challenge: [] };
  const remaining = [];
  for (const row of rows.toSorted((a, b) => b.score - a.score)) {
    const kind = row.reason.category;
    if (kind === 'other' || !mix[kind] || row.score < 0) remaining.push(row);
    else pools[kind].push(row);
  }
  const result = [];
  const balance = { related: 0, transfer: 0, challenge: 0 };
  for (;;) {
    const active = Object.keys(pools).filter(kind => pools[kind].length);
    if (!active.length) break;
    for (const k of active) balance[k] += mix[k];
    const next = active.reduce((a, b) => balance[b] > balance[a] ? b : a);
    balance[next] -= active.reduce((sum, k) => sum + mix[k], 0);
    result.push(pools[next].shift());
  }
  return keepAll ? result.concat(remaining) : result;
}

export function recommendations(library) {
  const profile = savedProfile(library);
  const papers = library.all(`SELECT p.id, p.title, p.reaction, p.preference_note AS preferenceNote,
    substr(p.abstract,1,2500) AS abstract, substr(s.approach,1,320) AS approach
    FROM papers p LEFT JOIN summaries s ON p.summary_id=s.id ORDER BY p.added_at DESC, p.rowid DESC`);
  const score = scorer({ ...preferenceSeeds(papers), fields: profile.fields, topic: profile.query });
  const rows = papers.filter(p => !p.reaction).map(p => ({ id: p.id, ...score(p) }));
  return mixRanked(rows, profile.mix, true).map(({ id, reason }) => ({ id, reason }));
}
