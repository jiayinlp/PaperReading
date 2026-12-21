import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { discoveryProfile, rankDiscoveries, searchDiscoveries } from '../src/discovery-sources.js';
import { mixRanked } from '../src/recommendations.js';
import { makeApp } from '../src/server.js';

const profile = { topics: 'robot navigation', methods: 'trajectory interpolation', questions: 'localization',
  experiments: 'matched budgets', opportunities: 'new sensors', avoid: 'advertising' };
const settings = { model: 'fixture', effort: 'high', fast: true };
const text = 'Methods and experiments. The baseline uses matched budgets.';
const draft = { ...profile, questions: 'What happens when the robot loses localization?' };
const personal = { relevance: 'Relevant', transfer: 'Interpolation', challenges: 'Robustness', ideas: 'New sensors',
  experiments: 'Ablate', reading: 'Page 1' };

async function waitFor(read, ready = result => result?.status === 'completed') {
  for (let attempt = 0; attempt < 150; attempt++) {
    const value = await read();
    if (ready(value)) return value;
    await pause(10);
  }
  assert.fail('Timed out waiting for a job');
}

async function fixture(t, discovery) {
  const dir = await mkdtemp(join(tmpdir(), 'personal-reading-'));
  const calls = [];
  const provider = {
    stateless: true,
    async catalog() {
      return { models: [{ id: 'fixture', name: 'Fixture', default: true, fastTier: 'priority',
        supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }], syncedAt: new Date().toISOString() };
    },
    async generate(thread, input, job, { schema }) {
      const p = schema.properties;
      const kind = p.topics ? 'profile' : p.relevance ? 'insight' : p.reviews ? 'screen' :
        p.findings ? 'deep' : p.relatedWork ? 'synthesis' : 'summary';
      calls.push({ kind, input, job });
      await pause(15);
      if (this.failing === kind) throw Error('fixture failure');
      return JSON.stringify({
        profile: draft, insight: personal,
        summary: { scientificQuestion: 'Neutral question', approach: 'Neutral method', experiments: 'Findings', limitations: 'Gaps' },
        screen: { reviews: [1, 2].map(number => ({ number, verdict: 'include', reason: 'Relevant to the task' })) },
        deep: { findings: [{ page: 1, quote: text, point: 'Budget' }], limitations: 'Missing data' },
        synthesis: { overview: 'Two methods', themes: [{ title: 'Methods', references: [1, 2], discussion: 'One contrast' }],
          gaps: 'Evidence gaps', relatedWork: 'Work [1][2]' },
      }[kind]);
    },
    close() {},
  };
  const importer = {
    get: async url => ({ url, body: url.endsWith('.pdf') ? Buffer.from('%PDF-1.4\nfixture')
      : Buffer.from('<meta name="citation_title" content="Robot field test"><meta name="citation_abstract" content="Robot navigation">' +
        '<meta name="citation_pdf_url" content="' + url + '.pdf">') }),
    extract: async () => ({ pageCount: 1, pages: [text] }),
  };
  let app;
  let origin;
  const start = async () => {
    app = makeApp({ directory: dir, provider, importer, discovery });
    await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
    origin = 'http://127.0.0.1:' + app.server.address().port;
  };
  await start();
  t.after(async () => { await app.close(); await rm(dir, { recursive: true, force: true }); });
  const api = async (path, data, method = 'POST', expected) => {
    const response = await fetch(origin + '/api/' + path, data === undefined ? {} :
      { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) });
    const value = await response.json();
    if (expected) assert.equal(response.status, expected);
    else assert.ok(response.ok, path + ' ' + JSON.stringify(value));
    return value;
  };
  const add = async (title, abstract = text) => {
    const path = join(dir, randomUUID());
    await writeFile(path, '%PDF-1.4');
    const url = 'https://library.example/' + randomUUID();
    return app.library.registerPaper({ canonical: url, pdfUrl: url, aliases: [url], doi: '' }, randomUUID(),
      { title, authors: [], affiliations: [], abstract }, { pages: [text], pageCount: 1 }, path).id;
  };
  const save = async (fields = profile, extra = {}) => {
    const { revision } = await api('profile');
    await api('profile', { fields, revision, ...extra }, 'PATCH');
    return (await api('profile')).key;
  };
  return { api, calls, add, save, provider, library: app.library, restart: async () => { await app.close(); await start(); },
    job: id => api('syntheses/' + id), paper: id => api('papers/' + id) };
}

test('manual fields survive local suggestions and optional model drafts never silently include notes', async t => {
  const { api, save, add, library, calls, job } = await fixture(t);
  const id = await add('Robot navigation');
  await api('papers/' + id + '/reaction', { reaction: 'like', note: 'Transferable controls' }, 'PATCH');
  library.run('INSERT INTO paper_annotations VALUES (?, ?, ?, ?, ?, ?, ?)', randomUUID(), id, 'quote', 'PRIVATE-NOTE', '[]', '1', '1');
  const session = library.saveSession(id, 'Question');
  library.run(`INSERT INTO chat_turns (id,session_id,position,question,answer,model,tier,status,context_key,created_at)
    VALUES (?,?,1,'PRIVATE-QUESTION','PRIVATE-ANSWER','fixture','default','completed','','1')`, randomUUID(), session.id);
  const key = await save();
  const info = await api('profile');
  assert.equal(info.counts.liked, 1);
  assert.equal(info.counts.questions, 1);
  assert.match(info.suggestions.questions, /PRIVATE-NOTE/);
  assert.deepEqual(info.fields, profile);
  await api('profile', { fields: draft, revision: null }, 'PATCH', 409);
  await api('profile', { fields: draft, revision: info.revision, mix: { related: 50, transfer: 50, challenge: 1 } }, 'PATCH', 400);
  const first = await api('profile/draft', settings);
  assert.deepEqual((await waitFor(() => job(first.id))).result.fields, draft);
  assert.match(calls[0].input[0], /Transferable controls/);
  assert.doesNotMatch(calls[0].input[0], /PRIVATE-/);
  assert.equal((await api('profile/draft', settings)).state, 'cached');
  const consent = await api('profile/draft', { ...settings, includeNotes: true });
  await waitFor(() => job(consent.id));
  assert.match(calls[1].input[0], /PRIVATE-QUESTION/);
  assert.match(calls[1].input[0], /PRIVATE-NOTE/);
  assert.doesNotMatch(calls[1].input[0], /PRIVATE-ANSWER/);
  assert.equal((await api('profile')).key, key);
  const newPaper = await add('Ablations for sensors');
  await api('papers/' + newPaper + '/reaction', { reaction: 'like' }, 'PATCH');
  const incremental = await api('profile/draft', settings);
  await waitFor(() => job(incremental.id));
  const delta = JSON.parse(calls.at(-1).input[0]);
  assert.deepEqual(delta.previousDraft, draft);
  assert.deepEqual(delta.added.liked.map(p => p.title), ['Ablations for sensors']);
  assert.doesNotMatch(calls.at(-1).input[0], /PRIVATE-/);
  await api('papers/' + id + '/reaction', { reaction: 'dislike' }, 'PATCH');
  const replaced = await api('profile/draft', settings);
  await waitFor(() => job(replaced.id));
  assert.equal(JSON.parse(calls.at(-1).input[0]).previousDraft, undefined);
  assert.equal((await api('papers/' + id)).preferenceNote, '');
});

test('batch insights and objective summaries have independent durable caches and explicit reruns', async t => {
  const { api, save, add, calls, paper, job, provider, restart } = await fixture(t);
  const id = await add('Paper one'), id2 = await add('Paper two');
  await api('insights', { ids: [id] }, 'POST', 409);
  const key = await save();
  const data = { ids: [id, id, id2], profileKey: key, ...settings };
  const [a, b] = await Promise.all([api('insights', data), api('insights', data), api('summaries', { ids: [id], ...settings })]);
  assert.equal(a.length, 2);
  assert.equal(a[0].id, b[0].id);
  const saved = await waitFor(() => paper(id), p => p.summary && p.insights[0]?.result);
  await waitFor(() => job(a[1].id));
  assert.equal(calls.length, 3);
  assert.equal(saved.summary.experiments, 'Findings');
  assert.equal(saved.summary.limitations, 'Gaps');
  assert.equal(saved.insights[0].result.reading, 'Page 1');
  assert.equal((await paper(id2)).summary, null);
  assert.doesNotMatch(calls.find(c => c.kind === 'summary').input.join(''), /new sensors/);
  const insight = calls.find(c => c.kind === 'insight');
  assert.match(insight.input.join(''), /new sensors/);
  assert.equal(insight.job.tier, 'priority');
  assert.equal(insight.job.effort, 'high');
  await restart();
  const cached = await api('insights', { ...data, model: 'offline' });
  assert.deepEqual(cached.map(item => item.state), ['cached', 'cached']);
  assert.equal((await api('summaries', { ids: [id] }))[0].state, 'cached');
  const next = await save(draft);
  assert.equal((await paper(id)).insights[0].current, false);
  await api('insights', data, 'POST', 409);
  assert.equal(calls.length, 3);
  const [changed] = await api('insights', { ids: [id], profileKey: next });
  await waitFor(() => job(changed.id));
  assert.equal((await paper(id)).insights.length, 2);
  await save(profile, { mix: { related: 20, transfer: 60, challenge: 20 }, query: 'Open research' });
  assert.equal((await api('insights', data))[0].state, 'cached');
  assert.equal(calls.length, 4);
  const original = saved.insights[0].result.id;
  const rerun = 'summary-jobs/' + original + '/rerun';
  await api(rerun, { resultId: original }, 'POST', 400);
  provider.failing = 'insight';
  const failed = await api(rerun, { confirmed: true, resultId: original, comment: 'Check assumptions' });
  await waitFor(() => job(a[0].id), item => item.status === 'failed');
  assert.equal((await paper(id)).insights.find(i => i.current).result.id, original);
  assert.equal((await api('insights', data))[0].state, 'cached');
  provider.failing = null;
  await api('summary-jobs/' + failed.jobId + '/retry', {});
  const updated = await waitFor(() => job(a[0].id));
  assert.notEqual(updated.result.id, original);
  assert.match(calls.at(-1).input.join(''), /Check assumptions/);
  assert.deepEqual((await paper(id)).summary, saved.summary);
  await api(rerun, { confirmed: true, resultId: original }, 'POST', 409);
  assert.equal((await api('summary-board?kind=personal')).tasks.length, 5);
  assert.equal((await api('summary-board?kind=paper')).tasks.length, 1);
  assert.equal((await api('summary-board?kind=synthesis')).tasks.length, 0);
});

test('screening, deep evidence and final synthesis keep the approved profile across edits', async t => {
  const { api, save, add, calls, job } = await fixture(t);
  const ids = [await add('Paper A'), await add('Paper B')];
  const profileKey = await save();
  const params = { ids, focus: 'Budget', mode: 'screen' };
  const start = await api('syntheses', { ...params, profileKey });
  const screen = await waitFor(() => job(start.id));
  await save(draft);
  const deep = { ids, mode: 'deep', screenId: start.id, screenResultId: screen.result.id };
  const run = await api('syntheses', deep);
  const result = await waitFor(() => job(run.id));
  assert.equal(result.profile.key, profileKey);
  assert.equal(result.result.readings.length, 2);
  assert.equal(calls.length, 4);
  for (const call of calls) {
    assert.match(call.input.join(''), /new sensors/);
    assert.doesNotMatch(call.input.join(''), /loses localization/);
  }
  assert.equal((await api('syntheses', deep)).state, 'cached');
  const normal = await api('syntheses', params);
  const neutral = await waitFor(() => job(normal.id));
  assert.doesNotMatch(calls.at(-1).input.join(''), /new sensors/);
  const reread = await api('syntheses', { ...deep, screenId: normal.id, screenResultId: neutral.result.id });
  await waitFor(() => job(reread.id));
  assert.equal(calls.filter(c => c.kind === 'deep').length, 4);
});

test('local card ranking adapts to changes and never removes a pending card', async t => {
  const { api, save, add } = await fixture(t);
  await save();
  const expected = await add('Navigation on a robot');
  const transfer = await add('Trajectory interpolation for finance');
  const challenge = await add('Failure modes of robot navigation');
  const avoid = await add('Novel advertising');
  const list = await api('recommendations');
  assert.equal(list[0].id, expected);
  assert.equal(list.find(p => p.id === transfer).reason.category, 'transfer');
  assert.equal(list.find(p => p.id === challenge).reason.category, 'challenge');
  assert.equal(list.at(-1).id, avoid);
  await api('papers/' + expected + '/reaction', { reaction: 'like' }, 'PATCH');
  assert.equal((await api('recommendations')).length, 3);
  await save({ ...profile, topics: 'Novel advertising', avoid: '' }, { mix: { related: 100, transfer: 0, challenge: 0 } });
  assert.equal((await api('recommendations'))[0].id, avoid);
});

test('discovery proportions, abstract filtering, and public search boundaries', async () => {
  const pool = ['related', 'transfer', 'challenge'].flatMap(category =>
    Array.from({ length: 20 }, () => ({ score: 1, reason: { category } })));
  const ordered = mixRanked(pool).slice(0, 20);
  assert.deepEqual(['related', 'transfer', 'challenge'].map(k => ordered.filter(x => x.reason.category === k).length), [12, 5, 3]);
  const saved = { fields: profile, mix: { related: 60, transfer: 25, challenge: 15 }, query: 'open topic' };
  const papers = [{ title: 'Visible research', reaction: 'like', preferenceNote: 'Unpublished note' }];
  const user = discoveryProfile(papers, '', saved);
  const candidate = (title, abstract, rank) => ({ title, abstract, links: ['https://example.org/' + rank], rank });
  const ranked = rankDiscoveries([candidate('A missing abstract', '', 0), candidate('Robotics', 'Robot navigation', 1),
    candidate('Advertising', 'Advertising', 6)], papers, user, '', '2026-12-01');
  assert.equal(ranked.length, 1);
  assert.ok(ranked[0].reason.matches.includes('robot navigation'));
  const urls = [];
  await searchDiscoveries({ profile: user, papers, topic: '', day: '2026-12-01', target: 1,
    get: async url => { urls.push(decodeURIComponent(url)); return { body: Buffer.from('{"results":[]}') }; } });
  assert.ok(urls.length);
  assert.doesNotMatch(urls.join(''), /Unpublished|sensors|localization|advertising/);
});

test('daily discovery can add an independent insight with the run-time profile', async t => {
  const discovery = { search: async ({ profile }) => {
    assert.equal(profile.interpret.fields.topics, 'robot navigation');
    return { candidates: [{ title: 'Robot field test', links: ['https://paper.example/robot'], provider: 'OpenAlex', publishedAt: '2024-06-15',
      reason: { category: 'related', matches: ['robot'], source: 'profile' } }], warnings: [], screened: 3, missing: 1 };
  } };
  const { api, calls, save, paper } = await fixture(t, discovery);
  await save(profile, { query: 'Robot' });
  const run = await api('discoveries', { ...settings, insights: true, target: 1 });
  const saved = await waitFor(() => api('discoveries/' + run.id));
  assert.equal(saved.screened, 3);
  assert.equal(saved.items[0].reason.category, 'related');
  const complete = await waitFor(() => paper(saved.items[0].paperId), p => p.insights[0]?.result && p.summary);
  assert.equal(complete.publishedAt, '2024-06-15');
  assert.equal(complete.insights[0].current, true);
  assert.equal(calls.length, 2);
});

test('combined requests fill only missing results of each kind, even if the model is now offline', async t => {
  const { api, save, add, paper, calls } = await fixture(t);
  const profileKey = await save();
  const a = await add('First'), b = await add('Second');
  await api('insights', { ids: [a], profileKey });
  await api('summaries', { ids: [b] });
  await waitFor(() => paper(a), p => p.insights[0]?.result);
  await waitFor(() => paper(b), p => p.summary);
  const both = await api('summaries', { ids: [a, b], profileKey });
  assert.deepEqual(both.map(p => [p.state, p.insight.state]), [['queued', 'cached'], ['cached', 'queued']]);
  await waitFor(() => paper(a), p => p.summary);
  await waitFor(() => paper(b), p => p.insights[0]?.result);
  const reuse = await api('summaries', { ids: [a, b], profileKey, model: 'missing' });
  assert(reuse.every(p => p.state === 'cached' && p.insight.state === 'cached'));
  assert.equal(calls.length, 4);
});
