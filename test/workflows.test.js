import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import { dayKey, insidePeriod, periodBounds } from '../public/calendar.js';
import { Codex, isCapacityError, turnText } from '../src/codex.js';
import { discoveryProfile, rankDiscoveries } from '../src/discovery-sources.js';
import { createModelProvider } from '../src/model-provider.js';
import { paperContext } from '../src/research.js';
import { makeApp } from '../src/server.js';
import { downloadPaper, fetchResource, identifySource, makeMetadata, readLanding } from '../src/source.js';
import { paperTitleKey } from '../src/util.js';

test('calendar windows use the configured timezone and Monday-based weeks', () => {
  assert.equal(dayKey('2026-11-30T16:15:00Z', 'Asia/Shanghai'), '2026-12-01');
  const week = periodBounds('week', '2026-12-01');
  assert.deepEqual(week, ['2026-11-30', '2026-12-07']);
  assert.equal(insidePeriod('2026-12-07', week), false);
  assert.deepEqual(periodBounds('month', '2026-12-31'), ['2026-12-01', '2027-01-01']);
});

test('truncating a PDF excerpt preserves complete Unicode characters', () => {
  const paper = { title: 'Unicode in a PDF', authors: [], affiliations: [], abstract: '', pageCount: 1 };
  const splitSymbol = paperContext(paper, ['a'.repeat(95_969) + '𝑥 followed by text']);
  const completeSymbol = paperContext(paper, ['a'.repeat(95_968) + '𝑥 followed by text']);
  assert(splitSymbol.isWellFormed());
  assert(splitSymbol.endsWith('a［截断］'));
  assert(completeSymbol.endsWith('𝑥［截断］'));
});

test('source and PDF metadata preserve authors and affiliations without inference', async () => {
  const source = identifySource('https://arxiv.org/pdf/2401.12345v2.pdf#page=1');
  assert.equal(source.key, 'arxiv:2401.12345v2');
  assert.equal(identifySource('doi:10.48550/arXiv.2401.12345v2').key, source.key);
  assert.notEqual(identifySource('https://arxiv.org/abs/2401.12345v3').key, source.key);
  const landing = readLanding('<meta content="Articles &amp; Evidence" name="citation_title">' +
    '<meta name="citation_author" content="Jane Liu">' +
    '<meta name="citation_author_institution" content="East University">' +
    '<meta name="citation_author" content="Jo Smith">' +
    '<meta name="citation_pdf_url" content="/paper.pdf">');
  const metadata = makeMetadata({ metadata: [landing], canonical: source.url }, {
    pages: ['Articles & Evidence\nJane Liu, Jo Smith\nWest Institute\nAbstract—We demonstrate a result.\n1 Introduction\nDifferent information.'],
  });
  assert.deepEqual(landing.pdfLinks, ['/paper.pdf']);
  assert.deepEqual(metadata, {
    title: 'Articles & Evidence',
    authors: [{ name: 'Jane Liu', affiliations: ['East University'] }, { name: 'Jo Smith', affiliations: [] }],
    affiliations: ['West Institute'], abstract: 'We demonstrate a result.',
  });
  await assert.rejects(fetchResource('http://127.0.0.1/'), /私有网络/);
  await assert.rejects(fetchResource('http://[::1]/'), /私有网络/);
  assert.equal(turnText([{ type: 'agentMessage', text: 'Thinking', phase: 'commentary' }]), '');
  assert.equal(turnText([{ type: 'agentMessage', text: 'Final', phase: 'final_answer' },
    { type: 'agentMessage', text: 'Next steps', phase: 'commentary' }]), 'Final');
});

test('publisher links resolve public PDFs and a metadata-only page can use a verified preprint', async () => {
  assert.equal(paperTitleKey('Ａ₂DEPT: program–search'), paperTitleKey('A_2DEPT: Program Search'));
  assert.notEqual(paperTitleKey('PACEvolve++'), paperTitleKey('PACEvolve'));
  const publisher = identifySource('proceedings.example/paper.html');
  const pdfUrl = 'https://proceedings.example/assets/paper.pdf';
  const title = 'An Open Conference Paper';
  const landing = '<meta name="citation_title" content="' + title + '"><meta name="citation_author" content="Ng, Ada">';
  const reply = (url, text) => ({ url, body: Buffer.from(text) });
  const official = await downloadPaper(publisher, async (url, options) => {
    if (url === publisher.url) return reply(url, landing + '<meta name="citation_pdf_url" content="proceedings.example/assets/paper.pdf">' +
      '<a href="/appendix.pdf">Supplemental PDF</a><a href="/assets/paper.pdf">Paper</a>');
    assert.equal(url, pdfUrl);
    assert.equal(options.timeout, 35_000);
    return reply(url, '%PDF-1.7\nPublished PDF');
  });
  assert.equal(official.pdfUrl, pdfUrl);
  assert.equal(official.canonical, publisher.url);
  assert.equal(makeMetadata(official).title, title);
  assert.deepEqual(readLanding('<a href="/supplement.pdf">Supplemental PDF</a><a href="document.pdf">Paper</a>').pdfLinks, ['document.pdf']);

  const abstractUrl = 'https://arxiv.org/abs/2612.12345v1';
  const preprint = await downloadPaper(publisher, async url => {
    if (url === publisher.url || url === abstractUrl) return reply(url, landing);
    if (url.startsWith('https://export.arxiv.org/api/query?')) return reply(url, '<feed>' +
      '<entry><id>https://arxiv.org/abs/2612.12344</id><title>' + title + '</title><author><name>Different Author</name></author></entry>' +
      '<entry><id>' + abstractUrl + '</id><title>' + title + '</title><author><name>Ada Ng</name></author></entry></feed>');
    assert.equal(url, 'https://arxiv.org/pdf/2612.12345v1');
    return reply(url, '%PDF-1.7\nPreprint');
  });
  assert.equal(preprint.canonical, publisher.url);
  assert.equal(preprint.pdfUrl, 'https://arxiv.org/pdf/2612.12345v1');
});

test('Codex sends the requested thinking effort and Fast tier on the turn', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-turn-test-'));
  try {
    const codex = new Codex(directory);
    codex.connect = async () => {};
    codex.request = async (method, params) => {
      assert.equal(method, 'turn/start');
      assert.equal(params.effort, 'xhigh');
      assert.equal(params.serviceTier, 'priority');
      const turn = params.threadId === 'overloaded-thread' ?
        { id: 'test-turn', status: 'failed', error: { message: 'Server overloaded', codexErrorInfo: 'serverOverloaded' } } :
        { id: 'test-turn', status: 'completed', items: [{ type: 'agentMessage', text: '完成', phase: 'final_answer' }] };
      setImmediate(() => codex.emit('notification', 'turn/completed', { threadId: params.threadId, turn }));
      return { turn };
    };
    const choice = { model: 'example-a', tier: 'priority', effort: 'xhigh' };
    const [answer] = await Promise.all([
      codex.generate('test-thread', ['问题'], choice),
      assert.rejects(codex.generate('overloaded-thread', ['问题'], choice), isCapacityError),
    ]);
    assert.equal(answer, '完成');
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
});

class CodexFixture {
  calls = [];
  threads = 0;
  recoveries = new Map();

  async catalog() {
    this.calls.push({ kind: 'catalog' });
    const efforts = (...values) => values.map(reasoningEffort => ({ reasoningEffort, description: '' }));
    return { auth: 'chatgpt', syncedAt: new Date().toISOString(), models: [
      { id: 'example-a', name: 'Example A', default: true, fastTier: 'priority',
        defaultReasoningEffort: 'low', supportedReasoningEfforts: efforts('low', 'medium', 'high') },
      { id: 'example-b', name: 'Example B', fastTier: null,
        defaultReasoningEffort: 'medium', supportedReasoningEfforts: efforts('medium') },
    ] };
  }
  async start() { return 'thread-' + ++this.threads; }
  async resume(id) { this.calls.push({ kind: 'resume', id }); return id; }
  async fork(id, lastTurnId) { this.calls.push({ kind: 'fork', id, lastTurnId }); return this.start(); }
  async recover(_thread, turn) { return this.recoveries.get(turn); }
  async generate(thread, input, choice, hooks) {
    const synthesis = !!hooks.schema?.properties?.relatedWork;
    this.calls.push({ kind: synthesis ? 'synthesis' : hooks.schema ? 'summary' : 'chat', thread, input, choice });
    hooks.onStart('turn-' + hooks.requestId);
    await pause(25);
    if (hooks.schema && this.failSummary) throw new Error('temporary model failure');
    if (synthesis) return JSON.stringify({ overview: '共同问题见 [1]。', themes: [
      { title: '方法比较', discussion: '两项方法的证据范围不同。', references: [1, 2] },
    ], gaps: '需要同预算比较。', relatedWork: '方法在 [1] 和 [2] 中得到验证。' });
    if (hooks.schema) return JSON.stringify({ scientificQuestion: '问题来自原文。', approach: '方法见第 1 页。' });
    hooks.onDelta('回答');
    return '回答来自第 1 页。';
  }
  close() {}
}

const pdfFixture = name => Buffer.from('%PDF-1.4\n' + name);
const importOptions = {
  get: async url => {
    const names = { '/second': 'Second paper', '/third': 'Third paper', '/fourth': 'Fourth paper' };
    const name = names[new URL(url).pathname.replace(/\.pdf$/, '')] || 'First paper';
    const alternate = url.includes('alternate');
    return { url, body: url.endsWith('.pdf') ? pdfFixture(alternate ? 'Different bytes from publisher' : name) : Buffer.from(
      '<meta name="citation_title" content="' + (alternate ? 'FIRST—PAPER' : name) + '">' +
      '<meta name="citation_author" content="Jane Liu"><meta name="citation_author_institution" content="East University">' +
      '<meta name="citation_abstract" content="Abstract from the publisher.">' +
      '<meta name="citation_pdf_url" content="' + url + '.pdf">') };
  },
  extract: async () => ({ pageCount: 2, pages: ['Evidence on first page.', 'Methods on the second page.'] }),
};

async function waitFor(work, predicate) {
  for (let attempt = 0; attempt < 70; attempt++) {
    const result = await work();
    if (predicate(result)) return result;
    await pause(15);
  }
  throw new Error('Timed out waiting for queued work');
}

async function listen(app) {
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(0, '127.0.0.1', resolve);
  });
  const origin = 'http://127.0.0.1:' + app.server.address().port;
  return async (route, value, method = 'POST', language) => {
    const headers = language ? { 'Accept-Language': language } : {};
    const options = typeof value === 'undefined' ? { headers } : {
      method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(value),
    };
    const response = await fetch(origin + '/api' + route, options);
    const data = await response.json();
    return { status: response.status, data };
  };
}

test('the reader serves local Markdown, math and font assets without exposing entire packages', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-assets-'));
  const app = makeApp({ directory, codex: new CodexFixture(), importer: importOptions });
  try {
    await listen(app);
    const origin = 'http://127.0.0.1:' + app.server.address().port;
    for (const [path, type] of [
      ['/rich-text.js', 'text/javascript'],
      ['/chat-history.js', 'text/javascript'],
      ['/node_modules/marked/lib/marked.esm.js', 'text/javascript'],
      ['/node_modules/katex/dist/katex.mjs', 'text/javascript'],
      ['/katex/katex.min.css', 'text/css'],
      ['/katex/fonts/KaTeX_Main-Regular.woff2', 'font/woff2'],
    ]) {
      const response = await fetch(origin + path, { method: 'HEAD' });
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get('content-type').split(';')[0], type);
    }
    for (const path of ['/node_modules/marked/package.json', '/katex/fonts/README.md']) {
      assert.equal((await fetch(origin + path, { method: 'HEAD' })).status, 404, path);
    }
  } finally {
    await app.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test('summaries run in parallel, share capacity with chat, and resume serially after overload', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-parallel-'));
  const codex = new CodexFixture();
  const active = new Map();
  let peak = 0;
  let draining = false;
  codex.generate = async (_thread, _input, _choice, hooks) => {
    const gate = Promise.withResolvers();
    hooks.onStart('turn-' + hooks.requestId);
    active.set(hooks.requestId, gate);
    peak = Math.max(peak, active.size);
    try {
      if (!draining) await gate.promise;
      return hooks.schema ? JSON.stringify({ scientificQuestion: '问题', approach: '方法' }) : '回答';
    } finally { active.delete(hooks.requestId); }
  };
  const app = makeApp({ directory, codex, importer: importOptions });
  const activeIds = () => [...active.keys()];
  const settle = () => new Promise(resolve => setImmediate(resolve));
  try {
    const api = await listen(app);
    const ids = [];
    for (const name of ['first', 'second', 'third', 'fourth']) {
      const imported = await api('/papers/import', { link: 'https://paper.example/' + name });
      ids.push(imported.data.paper.id);
    }
    const { data: jobs } = await api('/summaries', { ids, model: 'example-a' });
    const [first, second, third, fourth] = jobs.map(job => job.jobId);
    assert.deepEqual(activeIds(), [first, second]);

    const { data: { session } } = await api('/papers/' + ids[2] + '/sessions', {});
    const requestId = randomUUID();
    await api('/sessions/' + session.id + '/turns', { requestId, question: '问题' });
    assert.equal(app.library.chatTurn(session.id, requestId).status, 'queued');
    active.get(first).resolve();
    await settle();
    assert.deepEqual(activeIds(), [second, requestId]);
    assert.equal(app.library.paper(ids[2]).summaryStatus, 'queued');

    t.mock.timers.enable({ apis: ['setTimeout'] });
    active.get(second).reject(Object.assign(new Error('Server overloaded'), { codexErrorInfo: 'serverOverloaded' }));
    active.get(requestId).resolve();
    await settle();
    assert.equal(app.library.paper(ids[1]).summaryStatus, 'failed');
    assert.equal(app.library.chatTurn(session.id, requestId).status, 'completed');
    t.mock.timers.tick(14_999);
    assert.deepEqual(activeIds(), []);
    assert.equal(app.library.paper(ids[2]).summaryStatus, 'queued');
    t.mock.timers.tick(1);
    await settle();
    assert.deepEqual(activeIds(), [third]);
    assert.equal(app.library.paper(ids[3]).summaryStatus, 'queued');
    active.get(third).resolve();
    await settle();
    assert.deepEqual(activeIds(), [fourth]);
    active.get(fourth).resolve();
    await settle();
    assert.deepEqual(ids.map(id => app.library.paper(id).summaryStatus), ['completed', 'failed', 'completed', 'completed']);
    assert.equal(peak, 2);
  } finally {
    // Closing the HTTP connections must clear the real keep-alive timers created before the mock.
    t.mock.timers.reset();
    draining = true;
    for (const gate of active.values()) gate.resolve();
    await app.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test('changing summary speed only updates jobs that are still queued', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-speed-'));
  const codex = new CodexFixture();
  const gate = Promise.withResolvers();
  const generate = codex.generate.bind(codex);
  codex.generate = async (...args) => {
    await gate.promise;
    return generate(...args);
  };
  const app = makeApp({ directory, codex, importer: importOptions, generationConcurrency: 1 });
  try {
    const api = await listen(app);
    const first = (await api('/papers/import', { link: 'https://paper.example/first' })).data.paper;
    const second = (await api('/papers/import', { link: 'https://paper.example/second' })).data.paper;
    const ids = [first.id, second.id];
    const inspect = async id => (await api('/papers/' + id)).data;
    const setSpeed = data => api('/summaries/speed', data, 'PATCH');
    await api('/summaries', { ids, model: 'example-a', fast: false, effort: 'high' });
    await waitFor(() => inspect(first.id), paper => paper.summaryStatus === 'running');
    assert.deepEqual((await setSpeed({ ids, fast: true })).data, { changed: 1, already: 0, skipped: 1, unsupported: 0 });
    assert.equal((await inspect(second.id)).summaryTier, 'priority');
    assert.deepEqual((await setSpeed({ ids, fast: false })).data, { changed: 1, already: 0, skipped: 1, unsupported: 0 });
    assert.equal((await inspect(second.id)).summaryTier, 'default');
    await setSpeed({ ids: [second.id], fast: true });
    gate.resolve();
    const completed = await Promise.all(ids.map(id => waitFor(() => inspect(id), paper => paper.summaryStatus === 'completed')));
    assert.deepEqual(completed.map(paper => [paper.summary.tier, paper.summary.effort]), [['default', 'high'], ['priority', 'high']]);
    assert.deepEqual((await setSpeed({ ids, fast: false })).data, { changed: 0, already: 0, skipped: 2, unsupported: 0 });
    assert.deepEqual(await Promise.all(ids.map(async id => (await inspect(id)).summaryId)), completed.map(paper => paper.summaryId));
    assert.equal(codex.calls.filter(call => call.kind === 'summary').length, 2);
  } finally {
    gate.resolve();
    await app.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test('task history retains failures and rerun comments and caches a paper-set synthesis across restarts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-board-'));
  const codex = new CodexFixture();
  let app;
  const gate = Promise.withResolvers();
  const generate = codex.generate.bind(codex);
  let holdSynthesis = false;
  codex.generate = async (thread, input, choice, hooks) => {
    if (holdSynthesis && hooks.schema?.properties?.relatedWork) await gate.promise;
    return generate(thread, input, choice, hooks);
  };
  try {
    app = makeApp({ directory, codex, importer: importOptions, generationConcurrency: 1 });
    let api = await listen(app);
    const inspect = async route => (await api(route)).data;
    const ids = [];
    for (const name of ['first', 'second']) ids.push((await api('/papers/import', { link: 'https://paper.example/' + name })).data.paper.id);
    assert.equal((await api('/syntheses', { ids: [ids[0]] })).status, 400);
    codex.failSummary = true;
    await api('/summaries', { ids: [ids[0]], fast: true, effort: 'high' });
    const failed = await waitFor(() => inspect('/summary-board?status=failed'), board => board.counts.failed === 1);
    assert.deepEqual(failed.counts, { total: 1, running: 0, queued: 0, completed: 0, failed: 1 });
    const [firstAttempt] = failed.tasks;
    assert(firstAttempt.canRetry);
    codex.failSummary = false;
    const retry = (await api('/summary-jobs/' + firstAttempt.id + '/retry', {})).data;
    assert.equal(retry.state, 'queued');
    const completed = await waitFor(() => inspect('/summary-board?status=completed'), board => board.counts.completed === 1);
    const [saved] = completed.tasks;
    assert.equal(saved.id, retry.jobId);
    assert.deepEqual([saved.model, saved.tier, saved.effort], ['example-a', 'priority', 'high']);
    const rerunRoute = '/summary-jobs/' + saved.id + '/rerun';
    assert.equal((await api(rerunRoute, { resultId: saved.resultId })).status, 400);
    assert.equal((await api(rerunRoute, { confirmed: true, resultId: randomUUID() })).status, 409);
    const comment = '请比较相同计算预算下的优势';
    const rerun = (await api(rerunRoute, { confirmed: true, resultId: saved.resultId, comment })).data;
    const history = await waitFor(() => inspect('/summary-board'), board => board.counts.completed === 2);
    assert.deepEqual(history.counts, { total: 3, running: 0, queued: 0, completed: 2, failed: 1 });
    assert.equal(history.tasks.find(task => task.id === rerun.jobId).comment, comment);
    assert.equal(history.tasks.find(task => task.id === firstAttempt.id).canRetry, false);
    const revised = codex.calls.filter(call => call.kind === 'summary').at(-1);
    assert.match(revised.input[2], /上一版总结/);
    assert(revised.input[3].includes(comment));

    holdSynthesis = true;
    const focus = '预算与证据';
    const [created, pending] = await Promise.all([
      api('/syntheses', { ids, focus }),
      api('/syntheses', { ids: ids.toReversed(), focus }),
    ]);
    assert.equal(created.data.id, pending.data.id);
    assert.deepEqual([created.data.state, pending.data.state].sort(), ['pending', 'queued']);
    const route = '/syntheses/' + created.data.id;
    const busy = await inspect('/summary-board?status=active&kind=synthesis');
    assert.equal(busy.counts.running + busy.counts.queued, 1);
    assert.equal(busy.tasks.length, 1);
    assert.equal((await inspect(route)).result, null);
    gate.resolve();
    const result = await waitFor(() => inspect(route), group => group.status === 'completed');
    assert.deepEqual(result.papers.map(paper => paper.id), ids.toSorted());
    assert.equal(result.result.relatedWork, '方法在 [1] 和 [2] 中得到验证。');
    assert.deepEqual(result.result.themes[0].references, [1, 2]);
    const synthesisCalls = () => codex.calls.filter(call => call.kind === 'synthesis');
    assert.equal(synthesisCalls().length, 1);
    assert.match(synthesisCalls()[0].input[0], /First paper/);
    assert.match(synthesisCalls()[0].input[0], /Second paper/);
    assert.match(synthesisCalls()[0].input[0], /问题来自原文/);
    assert.match(synthesisCalls()[0].input[1], /预算与证据/);
    await app.close();
    app = null;
    app = makeApp({ directory, codex, importer: importOptions });
    api = await listen(app);
    const calls = codex.calls.length;
    const cached = (await api('/syntheses', { ids: ids.toReversed(), focus: ' ' + focus + ' ', model: 'not-available' })).data;
    assert.equal(cached.id, result.id);
    assert.equal(cached.state, 'cached');
    assert.deepEqual(await inspect(route), result);
    assert.equal(codex.calls.length, calls);
    assert.equal((await inspect('/summary-board?kind=synthesis')).tasks.length, 1);
    // A draft saved by an older version can still be read, but not copied as valid.
    app.library.run("UPDATE synthesis_results SET body = json_set(body, '$.relatedWork', 'Legacy [99]') WHERE id = ?", result.result.id);
    const legacy = await inspect(route);
    assert.equal(legacy.result.invalidCitations, true);
    assert.equal(legacy.result.relatedWork, 'Legacy [99]');
    assert.equal(codex.calls.length, calls);
  } finally {
    gate.resolve();
    await app?.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test('discovery ranking uses both reactions and filters alternate identifiers and title spellings', () => {
  const papers = [
    { title: 'Evolutionary program synthesis', reaction: 'like', sourceUrl: 'https://arxiv.org/abs/2601.01010v1' },
    { title: 'Symbolic theorem proving', reaction: 'dislike', doi: '10.1234/proving' },
  ];
  const candidate = (title, link, rank = 0) => ({ title, links: [link], rank, provider: 'OpenAlex', publishedAt: '2026-10-01' });
  const preferred = candidate('Efficient evolutionary program synthesis with mutation operators', 'https://arxiv.org/abs/2610.02020', 3);
  const disfavored = candidate('Evolutionary program synthesis through symbolic theorem proving', 'https://arxiv.org/abs/2610.02021');
  const list = rankDiscoveries([
    disfavored, preferred,
    candidate('Evolutionary–Program Synthesis', 'https://publisher.example/another-copy'),
    candidate('A revised title from the preprint', 'https://arxiv.org/pdf/2601.01010v4'),
    candidate('A renamed version of the theorem article', 'https://doi.org/10.1234/PROVING'),
    candidate('Efficient evolutionary program synthesis with mutation operators', 'https://publisher.example/same')
  ], papers, discoveryProfile(papers, ''), '', '2026-12-01');
  assert.deepEqual(list.map(item => item.title), [preferred.title, disfavored.title]);
  assert.equal(discoveryProfile([{ title: 'Inference-time policy search', reaction: null }], '').queries[0], 'Inference-time policy search');
});

test('one configured discovery per local day imports new papers, skips duplicates, and queues summaries', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-discovery-'));
  const codex = new CodexFixture();
  const importedFixture = { ...importOptions, get: async url => {
    if (url.includes('/blocked')) throw Error('公开 PDF 暂不可用');
    return importOptions.get(url);
  } };
  const candidate = (title, key = title.split(' ')[0].toLowerCase()) => ({
    title, links: ['https://paper.example/' + key], provider: 'OpenAlex', publishedAt: '2026-11-05',
  });
  let searchCount = 0;
  const discovery = { clock: () => Date.parse('2026-11-30T16:25:00Z'), search: async request => {
    searchCount++;
    assert.equal(request.day, '2026-12-01');
    assert.equal(request.profile.liked, 1);
    assert.equal(request.profile.disliked, 1);
    assert.equal(request.topic, '我的主题');
    return { candidates: [candidate('First paper'), candidate('Blocked paper', 'blocked'), candidate('Third paper'),
      candidate('Fourth paper')], warnings: [] };
  } };
  let app;
  try {
    app = makeApp({ directory, codex, importer: importedFixture, discovery });
    let api = await listen(app);
    const read = async route => (await api(route)).data;
    const first = (await api('/papers/import', { link: 'https://paper.example/first' })).data.paper;
    const second = (await api('/papers/import', { link: 'https://paper.example/second' })).data.paper;
    await api('/papers/' + first.id + '/reaction', { reaction: 'like' }, 'PATCH');
    await api('/papers/' + second.id + '/reaction', { reaction: 'dislike' }, 'PATCH');
    const before = await read('/discoveries');
    assert.equal(before.day, '2026-12-01');
    assert.equal(before.today, null);
    assert.equal(searchCount, 0);
    const setup = { model: 'example-a', effort: 'high', fast: true, target: 2, topic: '我的主题' };
    for (const setting of ['model', 'effort', 'fast']) {
      assert.equal((await api('/discoveries', { ...setup, [setting]: undefined })).status, 400);
    }
    assert.equal((await api('/discoveries', { ...setup, effort: null })).status, 400);
    const submitted = await Promise.all([api('/discoveries', setup), api('/discoveries', setup)]);
    assert.deepEqual(submitted.map(result => result.status).sort(), [202, 409]);
    const { id } = submitted.find(result => result.status === 202).data;
    const run = await waitFor(() => read('/discoveries/' + id), value => value.status === 'completed' &&
      value.items.filter(item => item.summaryStatus === 'completed').length === 2);
    assert.equal(searchCount, 1);
    assert.deepEqual([run.imported, run.duplicates, run.failed, run.model, run.effort, run.tier],
      [2, 1, 1, 'example-a', 'high', 'priority']);
    const { papers, folders } = await read('/library');
    assert.equal(papers.length, 4);
    assert.equal(folders.find(folder => folder.id === run.folderId).name, '每日调研');
    assert.deepEqual(papers.filter(paper => paper.folders.includes(run.folderId)).map(paper => paper.title).sort(), ['Fourth paper', 'Third paper']);
    assert.equal((await read('/papers/' + first.id)).summaryId, null);
    assert.equal((await read('/papers/' + first.id)).reaction, 'like');
    const summaries = codex.calls.filter(call => call.kind === 'summary');
    assert.equal(summaries.length, 2);
    assert(summaries.every(call => call.choice.effort === 'high' && call.choice.tier === 'priority'));
    await app.close();
    app = null;
    app = makeApp({ directory, codex, importer: importedFixture, discovery });
    api = await listen(app);
    assert.equal((await read('/discoveries')).today.id, id);
    assert.deepEqual(await read('/discoveries/' + id), run);
    assert.equal((await api('/discoveries', setup)).status, 409);
    assert.equal((await read('/summary-board')).counts.total, 2);
  } finally {
    await app?.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test('a paused discovery resumes without downloading or summarizing its committed papers again', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-discovery-resume-'));
  const codex = new CodexFixture();
  const blocked = Promise.withResolvers();
  const downloaded = [];
  let pauseFourth = true;
  const importer = { ...importOptions, get: async (url, options) => {
    downloaded.push(new URL(url).pathname);
    if (pauseFourth && url.includes('/fourth')) {
      blocked.resolve();
      await pause(30_000, undefined, { signal: options.signal });
    }
    return importOptions.get(url);
  } };
  const discovery = { clock: () => Date.parse('2026-12-01T03:00:00Z'), search: async () => ({
    candidates: ['third', 'fourth'].map(key => ({ title: key[0].toUpperCase() + key.slice(1) + ' paper',
      links: ['https://paper.example/' + key], provider: 'OpenAlex' })), warnings: [],
  }) };
  let app;
  try {
    app = makeApp({ directory, codex, importer, discovery });
    let api = await listen(app);
    const { id } = (await api('/discoveries', { topic: '强化学习', model: 'example-a', effort: 'low', fast: false, target: 2 })).data;
    await blocked.promise;
    assert.equal((await api('/discoveries/' + id)).data.imported, 1);
    await app.close();
    app = null;
    pauseFourth = false;
    app = makeApp({ directory, codex, importer, discovery });
    api = await listen(app);
    const route = '/discoveries/' + id;
    assert.equal((await api(route)).data.status, 'paused');
    assert.equal((await api(route + '/resume', {})).status, 202);
    const run = await waitFor(async () => (await api(route)).data, value => value.status === 'completed');
    assert.equal(run.imported, 2);
    await waitFor(async () => (await api('/summary-board')).data, board => board.counts.completed === 2);
    assert.equal(downloaded.filter(path => path === '/third.pdf').length, 1);
    assert.equal(codex.calls.filter(call => call.kind === 'summary').length, 2);
  } finally {
    await app?.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test('the daily schedule persists, shares the manual daily limit, and can be paused', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-schedule-'));
  let clock = Date.parse('2026-11-30T23:59:00Z');
  const codex = new CodexFixture();
  const searched = [];
  const discovery = { clock: () => clock, scheduleInterval: 10, search: async ({ day, topic }) => {
    searched.push({ day, topic });
    const key = ['second', 'third', 'fourth'][searched.length - 1];
    return { candidates: [{ title: key[0].toUpperCase() + key.slice(1) + ' paper',
      links: ['https://paper.example/' + key], provider: 'OpenAlex' }], warnings: [] };
  } };
  const boot = () => makeApp({ directory, timezone: 'Asia/Shanghai', codex, importer: importOptions, discovery });
  let app;
  try {
    app = boot();
    let api = await listen(app);
    const dashboard = async () => (await api('/discoveries')).data;
    const update = (options, language) => api('/discoveries/schedule', options, 'PATCH', language);
    const setup = { enabled: true, time: '08:00', topic: '演化搜索', target: 1, model: 'example-a', effort: 'high', fast: true };
    assert.equal((await update({ ...setup, time: '24:00' })).status, 400);
    assert.equal((await update({ ...setup, effort: null })).status, 400);
    const { data: saved } = await update(setup, 'en');
    assert.equal(saved.language, 'en');
    assert.equal(saved.nextDay, '2026-12-01');
    await pause(25);
    assert.equal((await dashboard()).today, null);

    clock = Date.parse('2026-12-01T00:00:00Z');
    const first = (await waitFor(dashboard, value => value.today?.status === 'completed')).today;
    assert.deepEqual([first.day, first.scheduled, first.imported, first.effort, first.tier],
      ['2026-12-01', true, 1, 'high', 'priority']);
    assert.equal(first.language, 'en');
    assert.equal((await api('/discoveries', setup)).status, 409);
    assert.equal((await dashboard()).schedule.nextDay, '2026-12-02');

    clock = Date.parse('2026-12-01T23:30:00Z');
    assert.equal((await api('/discoveries', { ...setup, topic: '手动主题', effort: 'low', fast: false })).status, 202);
    const manual = (await waitFor(dashboard, value => value.today?.status === 'completed')).today;
    assert.equal(manual.scheduled, false);
    clock = Date.parse('2026-12-02T00:05:00Z');
    await pause(25);
    assert.equal((await dashboard()).today.id, manual.id);
    assert.equal(searched.length, 2);

    await app.close();
    app = null;
    clock = Date.parse('2026-12-03T03:15:00Z');
    app = boot();
    api = await listen(app);
    const resumed = await waitFor(dashboard, value => value.today?.status === 'completed');
    assert.equal(resumed.timezone, 'Asia/Shanghai');
    assert.equal(resumed.today.scheduled, true);
    assert.equal(resumed.today.topic, setup.topic);
    assert.equal(resumed.schedule.nextDay, '2026-12-04');
    const { data: paused } = await update({ enabled: false });
    assert.equal(paused.enabled, false);
    assert.equal(paused.time, '08:00');
    clock = Date.parse('2026-12-04T02:00:00Z');
    await pause(35);
    assert.equal((await dashboard()).today, null);
    assert.deepEqual(searched, [
      { day: '2026-12-01', topic: setup.topic }, { day: '2026-12-02', topic: '手动主题' }, { day: '2026-12-03', topic: setup.topic },
    ]);
    await waitFor(async () => (await api('/summary-board')).data, value => value.counts.completed === 3);
    const summaries = codex.calls.filter(call => call.kind === 'summary');
    assert.deepEqual(summaries.map(({ choice }) => [choice.effort, choice.tier, choice.language]),
      [['high', 'priority', 'en'], ['low', 'default', 'zh-CN'], ['high', 'priority', 'en']]);
    assert.match(summaries[2].input[1], /paper summary in English/);
  } finally {
    await app?.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test('English requests localize diagnostics and new model tasks while reusing saved results across languages', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-locale-'));
  const codex = new CodexFixture();
  const app = makeApp({ directory, codex, importer: importOptions });
  try {
    const api = await listen(app);
    assert.deepEqual(await api('/papers/invalid-id', undefined, 'GET', 'en'), { status: 400, data: { error: 'Invalid identifier.' } });
    assert.equal((await api('/papers/invalid-id', undefined, 'GET', 'zh-CN')).data.error, '标识格式有误。');
    const first = (await api('/papers/import', { link: 'https://paper.example/first' })).data.paper;
    const second = (await api('/papers/import', { link: 'https://paper.example/second' })).data.paper;
    const { data: { session } } = await api('/papers/' + first.id + '/sessions', {}, 'POST', 'en');
    assert.equal(session.title, 'New chat');
    await api('/summaries', { ids: [first.id] }, 'POST', 'en');
    const saved = await waitFor(async () => (await api('/papers/' + first.id)).data, paper => paper.summaryStatus === 'completed');
    assert.match(codex.calls.find(call => call.kind === 'summary').input[1], /paper summary in English/);
    assert.equal((await api('/summaries', { ids: [first.id] }, 'POST', 'zh-CN')).data[0].state, 'cached');
    assert.equal((await api('/papers/' + first.id)).data.summaryId, saved.summaryId);
    const group = (await api('/syntheses', { ids: [first.id, second.id] }, 'POST', 'en')).data;
    await waitFor(async () => (await api('/syntheses/' + group.id)).data, result => result.status === 'completed');
    assert.match(codex.calls.find(call => call.kind === 'synthesis').input[1], /English related work/);
    const board = '/summary-board?kind=synthesis';
    assert.equal((await api(board, undefined, 'GET', 'en')).data.tasks[0].title, 'Synthesis of 2 papers');
    assert.equal((await api(board, undefined, 'GET', 'zh-CN')).data.tasks[0].title, '2 篇论文归纳');
  } finally {
    await app.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test('configured API models generate and cache results and continue a branched conversation across providers', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-api-provider-'));
  const observed = [];
  const modelServer = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    observed.push({ body, route: req.url, headers: req.headers });
    if (body.messages.at(-1).content === '慢速请求') return;
    const system = body.system || body.messages[0].content;
    const text = system.includes('"scientificQuestion"') ? JSON.stringify({ scientificQuestion: '科学问题', approach: '方法' }) :
      system.includes('"relatedWork"') ? JSON.stringify({
        overview: '归纳', themes: [{ title: '方法', discussion: '可比证据', references: [1, 2] }], gaps: '局限', relatedWork: '相关工作 [1] [2]。',
      }) : '模型的回答';
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(req.url.endsWith('/messages') ?
      { content: [{ type: 'text', text }] } : { choices: [{ message: { content: text } }] }));
  });
  let app;
  try {
    await new Promise((resolve, reject) => {
      modelServer.once('error', reject);
      modelServer.listen(0, '127.0.0.1', resolve);
    });
    const env = { PAPERREADING_API_BASE_URL: 'http://127.0.0.1:' + modelServer.address().port + '/v1',
      PAPERREADING_API_KEY: 'fixture-credential' };
    const provider = createModelProvider(directory, { ...env, PAPERREADING_PROVIDER: 'openai',
      PAPERREADING_MODELS: JSON.stringify([{ id: 'custom-model', efforts: ['low', 'high'], defaultEffort: 'low', fastTier: 'priority' }]) });
    app = makeApp({ directory, provider, importer: importOptions });
    let api = await listen(app);
    const inspect = async route => (await api(route)).data;
    const catalog = await inspect('/models');
    assert.equal(catalog.provider, 'openai');
    const model = catalog.models[0].id;
    assert.equal(model, 'openai:custom-model');
    assert(!JSON.stringify(catalog).includes(env.PAPERREADING_API_KEY));
    const ids = [];
    for (const name of ['first', 'second']) ids.push((await api('/papers/import', { link: 'https://paper.example/' + name })).data.paper.id);

    await api('/summaries', { ids: [ids[0]], model, effort: 'high', fast: true });
    const saved = await waitFor(() => inspect('/papers/' + ids[0]), paper => paper.summaryStatus === 'completed');
    assert.equal(saved.summary.scientificQuestion, '科学问题');
    assert.deepEqual([observed[0].route, observed[0].headers.authorization, observed[0].body.model,
      observed[0].body.reasoning_effort, observed[0].body.service_tier],
    ['/v1/chat/completions', 'Bearer fixture-credential', 'custom-model', 'high', 'priority']);
    await api('/summaries', { ids: [ids[0]], model });
    assert.equal(observed.length, 1);
    const group = (await api('/syntheses', { ids, model })).data;
    const synthesis = await waitFor(() => inspect('/syntheses/' + group.id), result => result.status === 'completed');
    assert.equal(synthesis.result.relatedWork, '相关工作 [1] [2]。');

    const { session } = (await api('/papers/' + ids[0] + '/sessions', {})).data;
    const path = '/sessions/' + session.id;
    const first = randomUUID();
    await api(path + '/turns', { requestId: first, question: '第一个问题', model });
    await waitFor(() => inspect(path), result => result.turns[0]?.status === 'completed');
    await api(path + '/turns', { requestId: randomUUID(), question: '慢速请求', model });
    await waitFor(() => observed.at(-1)?.body.messages.at(-1).content, value => value === '慢速请求');
    assert.equal((await api(path + '/stop', {})).status, 200);
    await waitFor(() => inspect(path), result => result.turns.at(-1).status === 'interrupted');

    await app.close();
    app = null;
    const claudeApi = createModelProvider(directory, { ...env, PAPERREADING_PROVIDER: 'anthropic',
      PAPERREADING_MODELS: JSON.stringify([{ id: 'another-model', efforts: ['medium'], fastTier: 'fast' }]) });
    app = makeApp({ directory, provider: claudeApi, importer: importOptions });
    api = await listen(app);
    const { data: reloaded } = await api(path + '/reload', {});
    assert.equal(reloaded.turns[0].answer, '模型的回答');
    const { data: branch } = await api(path + '/fork', { through: first });
    const branchPath = '/sessions/' + branch.session.id;
    await api(branchPath + '/turns', { requestId: randomUUID(), model: 'anthropic:another-model',
      effort: 'medium', fast: true, question: '分支追问' });
    await waitFor(() => inspect(branchPath), result => result.turns.length === 2 && result.turns[1].status === 'completed');
    const request = observed.at(-1);
    assert.equal(request.route, '/v1/messages');
    assert.equal(request.headers['x-api-key'], 'fixture-credential');
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.body.model, 'another-model');
    assert.equal(request.body.speed, 'fast');
    assert.equal(request.body.output_config.effort, 'medium');
    assert.deepEqual(request.body.messages.slice(1), [
      { role: 'user', content: '第一个问题' },
      { role: 'assistant', content: '模型的回答' },
      { role: 'user', content: '分支追问' },
    ]);
    assert.equal((await inspect('/papers/' + ids[0])).summaryId, saved.summaryId);
    assert.equal((await inspect('/syntheses/' + group.id)).result.id, synthesis.result.id);
  } finally {
    await app?.close();
    modelServer.closeAllConnections();
    if (modelServer.listening) await new Promise(resolve => modelServer.close(resolve));
    await rm(directory, { force: true, recursive: true });
  }
});

test('Claude Code receives PDF text through standard input and uses the configured model and effort', { skip: process.platform === 'win32' }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-claude-provider-'));
  let app;
  try {
    const executable = join(directory, 'claude-fixture');
    const script = [
      '#!/usr/bin/env node',
      'const args = process.argv.slice(2);',
      'if (args.includes("--version")) { console.log("Claude fixture"); process.exit(0); }',
      'let input = ""; process.stdin.setEncoding("utf8");',
      'process.stdin.on("data", chunk => { input += chunk; });',
      'process.stdin.on("end", () => {',
      '  const flag = key => args[args.indexOf(key) + 1];',
      '  if (flag("--model") !== "opus" || flag("--effort") !== "high") process.exit(1);',
      '  if (!args.includes("--safe-mode") || flag("--tools") !== "") process.exit(2);',
      '  if (!input.includes("Evidence on first page.") || !flag("--json-schema").includes("scientificQuestion")) process.exit(3);',
      '  if (JSON.parse(flag("--settings")).fastMode !== true) process.exit(4);',
      '  console.log(JSON.stringify({ structured_output: { scientificQuestion: "科学问题", approach: "CLI 的方法" } }));',
      '});',
    ].join('\n');
    await writeFile(executable, script, { mode: 0o700 });
    const provider = createModelProvider(directory, { PAPERREADING_PROVIDER: 'claude', CLAUDE_BIN: executable,
      PAPERREADING_MODELS: JSON.stringify([{ id: 'opus', efforts: ['high'], fastTier: 'fast' }]) });
    app = makeApp({ directory, provider, importer: importOptions });
    const api = await listen(app);
    const catalog = (await api('/models')).data;
    assert.equal(catalog.provider, 'claude');
    assert.equal(catalog.models[0].fastTier, 'fast');
    const paper = (await api('/papers/import', { link: 'https://paper.example/first' })).data.paper;
    await api('/summaries', { ids: [paper.id], model: 'claude:opus', effort: 'high', fast: true });
    const saved = await waitFor(async () => (await api('/papers/' + paper.id)).data, value => value.summaryStatus === 'completed');
    assert.equal(saved.summary.approach, 'CLI 的方法');
  } finally {
    await app?.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test('import, folder placement, cached batch summaries, explicit replacement, and session branches', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-test-'));
  const codex = new CodexFixture();
  let app;
  const firstURL = 'https://paper.example/first';
  const secondURL = 'https://paper.example/second';
  try {
    app = makeApp({ directory, codex, importer: importOptions });
    let api = await listen(app);
    const folder = (await api('/folders', { name: '重点阅读' })).data;
    const child = (await api('/folders', { name: '方法', parentId: folder.id })).data;
    const imported = await api('/papers/import', { link: firstURL, folderId: folder.id });
    assert.equal(imported.status, 201);
    const first = imported.data.paper;
    assert.equal(first.summary, null);
    assert.equal(first.reaction, null);
    assert.equal(first.authors[0].affiliations[0], 'East University');
    assert.equal(first.hasText, true);
    const duplicate = await api('/papers/import', { link: firstURL + '.pdf', folderId: child.id });
    assert.equal(duplicate.data.paper.id, first.id);
    assert.equal(duplicate.data.paper.addedAt, first.addedAt);
    assert.deepEqual(new Set(duplicate.data.paper.folders), new Set([folder.id, child.id]));
    const byTitle = await api('/papers/import', { link: 'https://publisher.example/alternate', folderId: child.id });
    assert.equal(byTitle.status, 201);
    assert.notEqual(byTitle.data.paper.id, first.id);
    assert.equal(byTitle.data.similarId, first.id);
    assert.equal(byTitle.data.paper.sourceUrl, 'https://publisher.example/alternate');
    assert.deepEqual(await readFile(app.library.pdf(byTitle.data.paper.id).path), pdfFixture('Different bytes from publisher'));
    assert.deepEqual(await readFile(app.library.pdf(first.id).path), pdfFixture('First paper'));
    assert.equal((await readdir(app.library.pdfDirectory)).length, 2);
    const wrongTitle = await api('/papers/import', { link: 'https://paper.example/third', expectedTitle: 'An unrelated title' });
    assert.equal(wrongTitle.status, 409);
    const second = (await api('/papers/import', { link: secondURL })).data.paper;
    assert.equal(codex.calls.length, 0);
    const changed = await api('/papers/place', { ids: [first.id], mode: 'move', source: folder.id, folderId: null });
    assert.equal(changed.status, 200);
    const detail = async id => (await api('/papers/' + id)).data;
    assert.deepEqual((await detail(first.id)).folders, [child.id]);

    const ids = [first.id, second.id];
    const unavailableEffort = await api('/summaries', { ids, model: 'example-b', effort: 'high' });
    assert.equal(unavailableEffort.status, 409);
    assert.equal((await detail(first.id)).summaryStatus, 'none');
    const batch = await api('/summaries', { ids, model: 'example-a', fast: true, effort: 'high' });
    assert.deepEqual(batch.data.map(item => item.state), ['queued', 'queued']);
    await Promise.all(ids.map(paperId => waitFor(() => detail(paperId), paper => paper.summaryStatus === 'completed')));
    const calls = kind => codex.calls.filter(call => call.kind === kind);
    assert.equal(calls('summary').length, 2);
    assert(calls('summary').every(call => call.choice.tier === 'priority' && call.choice.effort === 'high'));
    const saved = (await detail(first.id)).summary;
    assert(saved.scientificQuestion);
    assert.equal(saved.effort, 'high');
    assert.deepEqual((await api('/summaries', { ids, model: 'example-a', effort: 'low' })).data.map(item => item.state), ['cached', 'cached']);
    const cached = await api('/summaries', { ids, model: 'an-unavailable-model', fast: true });
    assert.deepEqual(cached.data.map(item => item.state), ['cached', 'cached']);
    assert.equal(calls('summary').length, 2);
    const blocked = await api('/summaries', { ids: [first.id], regenerate: { summaryId: saved.id, confirmed: false } });
    assert.equal(blocked.status, 400);
    codex.failSummary = true;
    await api('/summaries', { ids: [first.id], model: 'example-b', regenerate: { summaryId: saved.id, confirmed: true } });
    const failure = await waitFor(() => detail(first.id), paper => paper.summaryStatus === 'failed');
    assert.equal(failure.summary.id, saved.id);
    assert.equal(failure.summary.effort, 'high');
    codex.failSummary = false;
    await api('/summaries', { ids: [first.id], model: 'example-b', regenerate: { summaryId: saved.id, confirmed: true } });
    const replacement = await waitFor(() => detail(first.id), paper => paper.summaryStatus === 'completed');
    assert.notEqual(replacement.summary.id, saved.id);
    assert.equal(replacement.summary.tier, 'default');
    assert.equal(replacement.summary.effort, 'medium');
    assert.equal((await api('/summaries', { ids: [first.id], regenerate: { summaryId: saved.id, confirmed: true } })).data[0].state, 'cached');

    const react = (id, reaction) => api('/papers/' + id + '/reaction', { reaction }, 'PATCH');
    assert.deepEqual((await react(first.id, 'like')).data, { id: first.id, reaction: 'like' });
    assert.deepEqual((await react(first.id, 'dislike')).data, { id: first.id, reaction: 'dislike' });
    assert.equal((await react(first.id, 'skip')).status, 400);
    assert.equal((await react(randomUUID(), 'like')).status, 404);
    assert.equal((await react(second.id, 'like')).data.reaction, 'like');
    assert.equal((await detail(first.id)).summary.id, replacement.summary.id);

    const annotationsRoute = '/papers/' + first.id + '/annotations';
    const anchors = [{ page: 1, rects: [[.1, .2, .3, .05]] }];
    const added = await api(annotationsRoute, { quote: 'Evidence on first page.', note: '初稿', anchors });
    assert.equal(added.status, 201);
    const updated = await api(annotationsRoute + '/' + added.data.id, { note: '这个结论如何验证？' }, 'PATCH');
    assert.equal(updated.data.note, '这个结论如何验证？');
    assert.equal((await api(annotationsRoute, { quote: '超出实际页数', anchors: [{ ...anchors[0], page: 3 }] })).status, 400);
    const citations = [
      { quote: updated.data.quote, note: updated.data.note, anchors },
      { quote: 'Methods on the second page.', note: '和第一条有什么关系？', anchors: [{ ...anchors[0], page: 2 }] },
    ];
    const session = (await api('/papers/' + first.id + '/sessions', {})).data.session;
    const sessionRoute = '/sessions/' + session.id;
    const firstTurn = { requestId: randomUUID(), question: '论文方法是什么？', citations, model: 'example-a', fast: true, effort: 'medium' };
    const answer = async route => (await api(route)).data;
    const complete = route => waitFor(() => answer(route), result => result.turns.at(-1)?.status === 'completed');
    assert.equal((await api(sessionRoute + '/turns', { ...firstTurn, model: 'example-b', fast: false, effort: 'high' })).status, 409);
    const [once, twice] = await Promise.all(Array.from({ length: 2 }, () => api(sessionRoute + '/turns', firstTurn)));
    assert.equal(once.status, 202);
    assert.equal(twice.status, 202);
    const original = await complete(sessionRoute);
    assert.equal(original.turns.length, 1);
    assert.equal(original.turns[0].effort, 'medium');
    assert.deepEqual(original.turns[0].citations, citations);
    assert.equal(calls('chat').length, 1);
    assert.match(calls('chat')[0].input[0], /Evidence on first page/);
    assert.match(calls('chat')[0].input[1], /这个结论如何验证/);
    assert.match(calls('chat')[0].input[1], /Methods on the second page/);
    assert.equal(calls('chat')[0].choice.tier, 'priority');
    assert.equal(calls('chat')[0].choice.effort, 'medium');
    const secondTurn = { requestId: randomUUID(), question: '作者的假设是什么？', model: 'example-b', fast: false };
    await api(sessionRoute + '/turns', secondTurn);
    await waitFor(() => answer(sessionRoute), result => result.turns.length === 2 && result.turns[1].status === 'completed');
    assert.deepEqual(calls('chat')[1].input, [secondTurn.question]);
    assert.equal(calls('chat')[1].choice.tier, 'default');
    assert.equal(calls('chat')[1].choice.effort, 'medium');
    const fork = (await api(sessionRoute + '/fork', { through: firstTurn.requestId })).data;
    assert.equal(fork.session.parentId, session.id);
    assert.deepEqual(fork.turns.map(turn => turn.id), [firstTurn.requestId]);
    assert.equal(fork.turns[0].effort, 'medium');
    assert.deepEqual(fork.turns[0].citations, citations);
    assert.equal(calls('fork')[0].lastTurnId, 'turn-' + firstTurn.requestId);
    assert.equal((await api(sessionRoute + '/reload', {})).data.turns.length, 2);
    assert.equal(calls('chat').length, 2);
    await app.close();
    app = null;

    app = makeApp({ directory, codex, importer: importOptions });
    api = await listen(app);
    assert.equal((await detail(first.id)).summary.id, replacement.summary.id);
    assert.equal((await detail(first.id)).summary.effort, 'medium');
    const ratings = new Map((await api('/library')).data.papers.map(paper => [paper.id, paper.reaction]));
    assert.equal(ratings.get(first.id), 'dislike');
    assert.equal(ratings.get(second.id), 'like');
    assert.deepEqual((await react(first.id, null)).data, { id: first.id, reaction: null });
    assert.equal((await detail(first.id)).reaction, null);
    assert.equal((await answer(sessionRoute)).turns[1].answer, '回答来自第 1 页。');
    assert.equal((await answer('/sessions/' + fork.session.id)).turns.length, 1);
    assert.equal((await answer('/sessions/' + fork.session.id)).turns[0].effort, 'medium');
    assert.equal((await api(annotationsRoute)).data[0].note, '这个结论如何验证？');
    assert.equal((await api(annotationsRoute + '/' + added.data.id, {}, 'DELETE')).data.removed, true);
    assert.deepEqual((await answer(sessionRoute)).turns[0].citations, citations);

    app.library.db.exec(`
      DROP INDEX papers_by_title_key;
      ALTER TABLE papers DROP COLUMN title_key;
      ALTER TABLE papers DROP COLUMN reaction;
      ALTER TABLE summaries DROP COLUMN effort;
      CREATE TABLE legacy_summary_jobs AS
        SELECT j.id, j.paper_id, j.model, j.tier, j.status, j.thread_id, j.turn_id, j.error, j.created_at
        FROM summary_jobs j WHERE j.rowid = (
          SELECT rowid FROM summary_jobs WHERE paper_id = j.paper_id ORDER BY created_at DESC, rowid DESC LIMIT 1
        );
      DROP TABLE summary_jobs;
      ALTER TABLE legacy_summary_jobs RENAME TO summary_jobs;
      ALTER TABLE chat_turns DROP COLUMN effort;
      ALTER TABLE chat_turns DROP COLUMN citations;
      PRAGMA user_version = 0;
    `);
    await app.close();
    app = null;
    app = makeApp({ directory, codex, importer: importOptions });
    api = await listen(app);
    const migratedSummary = (await detail(first.id)).summary;
    assert.equal(migratedSummary.id, replacement.summary.id);
    assert.equal(migratedSummary.scientificQuestion, replacement.summary.scientificQuestion);
    assert.equal(migratedSummary.effort, null);
    assert.equal((await detail(first.id)).reaction, null);
    const linkedExisting = await api('/papers/import', { link: 'https://new-source.example/item', expectedTitle: 'FIRST PAPER!' });
    assert.equal(linkedExisting.data.paper.id, first.id);
    assert.deepEqual(linkedExisting.data.paper.summary, migratedSummary);
    assert.equal((await answer(sessionRoute)).turns[0].answer, '回答来自第 1 页。');
    assert.equal((await answer(sessionRoute)).turns[0].effort, null);
    assert.deepEqual((await answer(sessionRoute)).turns[0].citations, []);
    assert.deepEqual((await api('/summaries', { ids, model: 'example-a', effort: 'high' })).data.map(item => item.state), ['cached', 'cached']);
    assert.equal(calls('chat').length, 2);
    assert.equal(calls('summary').length, 4);
  } finally {
    await app?.close();
    await rm(directory, { force: true, recursive: true });
  }
});

test('chat history searches nonempty sessions across papers and returns the matching turn without model calls', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-chat-history-'));
  const codex = new CodexFixture();
  const app = makeApp({ directory, codex, importer: importOptions });
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const api = await listen(app);
  const { library } = app;
  const first = (await api('/papers/import', { link: 'https://example.org/first' })).data.paper;
  const second = (await api('/papers/import', { link: 'https://example.org/second' })).data.paper;
  const history = async (query = '', paperId, page = 1) => {
    const params = new URLSearchParams({ q: query, page });
    if (paperId) params.set('paperId', paperId);
    const response = await api('/sessions?' + params);
    assert.equal(response.status, 200);
    return response.data;
  };
  const add = (session, question, answer, citations = []) => {
    const turn = library.queueChat(session, { id: randomUUID(), question, model: 'example-a',
      tier: 'default', contextKey: 'internal-context', citations });
    library.storeChat(library.claimNextChat(), answer);
    return turn.id;
  };
  library.saveSession(first.id, 'Only a draft');
  assert.equal((await history()).total, 0);
  const session = library.saveSession(first.id, 'New chat', null, 'internal-thread');
  const initial = add(session, '如何验证结论？', 'x'.repeat(300) + ' HiddenResult ' + 'y'.repeat(300),
    [{ quote: '95%_confidence', note: '检验条件', anchors: [{ page: 1, rects: [[0, 0, 1, 1]] }] }]);
  library.renameSession(session.id, 'Methods and evidence');
  const latest = add(library.session(session.id), '后续问题', 'Later reply');
  const other = library.saveSession(second.id, 'Other session');
  add(other, 'What is the baseline?', 'Basic comparison');
  const branch = library.saveBranch(session, library.turns(session.id).slice(0, 1), null, 'en');
  const result = await history();
  assert.deepEqual([result.total, result.paperCount], [3, 2]);
  assert.deepEqual(result.items.map(item => item.id), [branch.id, other.id, session.id]);
  assert.equal(result.items[0].parentId, session.id);
  assert.equal(result.items[2].turnCount, 2);
  assert.equal(result.items[2].preview, '后续问题');
  assert.equal(result.items[2].matchTurnId, null);
  assert.doesNotMatch(JSON.stringify(result), /internal-context|internal-thread|rects|Only a draft/);
  const papers = (await api('/library')).data.papers;
  const one = papers.find(paper => paper.id === first.id);
  const two = papers.find(paper => paper.id === second.id);
  assert.deepEqual([one.sessionCount, one.onlySessionId, two.sessionCount, two.onlySessionId], [2, null, 1, other.id]);
  assert.doesNotMatch(JSON.stringify(papers), /HiddenResult|internal-context|检验条件|后续问题/);
  const matches = await history('hiddenresult');
  assert.equal(matches.total, 2);
  assert.ok(matches.items.every(item => item.matchTurnId === initial && item.preview.includes('HiddenResult') && item.preview.length < 170));
  assert.equal((await history('后续')).items[0].matchTurnId, latest);
  assert.equal((await history('检验条件')).total, 2);
  assert.equal((await history('%_')).total, 2);
  assert.equal((await history('rects')).total, 0);
  assert.equal((await history('FIRST PAPER')).total, 2);
  assert.equal((await history('METHODS AND EVIDENCE')).items[0].id, session.id);
  assert.equal((await history('', first.id)).total, 2);
  assert.equal((await history('hiddenresult', second.id)).total, 0);
  assert.equal((await api('/sessions?page=0')).status, 400);
  assert.equal((await api('/sessions?q=' + 'z'.repeat(201))).status, 400);
  assert.equal((await api('/sessions?paperId=invalid')).status, 400);
  assert.equal((await api('/sessions?paperId=' + randomUUID())).status, 404);
  for (let n = 0; n < 24; n++) add(library.saveSession(second.id, 'Chat ' + n), 'Another question', 'Answer');
  const page1 = await history();
  const page2 = await history('', null, 2);
  assert.deepEqual([page1.pages, page1.items.length, page2.items.length], [2, 25, 2]);
  assert.equal(new Set([...page1.items, ...page2.items].map(row => row.id)).size, 27);
  assert.equal(codex.calls.length, 0);
});

test('same title with distinct authors, DOIs and files keeps each DOI bound to its own PDF', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-identities-'));
  const importer = {
    get: async url => {
      if (url.includes('api.crossref.org')) return { url, body: Buffer.from('{}') };
      const name = url.endsWith('/a') ? 'Alice' : 'Bob';
      return url.endsWith('.pdf') ? { url, body: pdfFixture(url) } : { url, body: Buffer.from(
        '<meta name="citation_title" content="Identical title"><meta name="citation_author" content="' + name + '">' +
        '<meta name="citation_pdf_url" content="https://journal.example/' + name + '.pdf">') };
    },
    extract: importOptions.extract,
  };
  const app = makeApp({ directory, codex: new CodexFixture(), importer });
  try {
    const api = await listen(app);
    const add = async suffix => (await api('/papers/import', { link: '10.1234/' + suffix, expectedTitle: 'Identical title' })).data;
    const first = await add('a');
    const second = await add('b');
    assert.notEqual(first.paper.id, second.paper.id);
    assert.equal(first.paper.authors[0].name, 'Alice');
    assert.equal(second.paper.authors[0].name, 'Bob');
    assert.equal(second.similarId, first.paper.id);
    assert.equal((await add('b')).paper.id, second.paper.id);
    assert.equal((await add('a')).paper.id, first.paper.id);
    assert.equal((await api('/library')).data.papers.length, 2);
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('screening waits for confirmation, reads only the shortlist, retries from notes and preserves the last valid draft', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-shortlist-'));
  const codex = new CodexFixture();
  const original = codex.generate.bind(codex);
  const screens = [], reads = [];
  let invalidQuote = true, invalidCite = false;
  codex.generate = async (thread, input, choice, hooks) => {
    if (hooks.schema.properties.reviews) {
      screens.push(input.join('\n'));
      return JSON.stringify({ reviews: JSON.parse(input[0]).map(({ number, title }) => ({
        number, verdict: title === 'Third paper' ? 'exclude' : 'include', reason: 'Reason ' + number,
      })) });
    }
    if (hooks.schema.properties.findings) {
      const { title } = JSON.parse(input[0]);
      assert.match(input[0], /Methods on the second page/);
      assert.doesNotMatch(input[0], /from the publisher|问题来自原文/);
      assert.equal(choice.model, 'example-b');
      reads.push(title);
      const bad = invalidQuote && reads.length === 2;
      return JSON.stringify({ findings: [{ point: 'Method ' + title, page: bad ? 1 : 2, quote: 'Methods on the second page.' }],
        limitations: 'One setting' });
    }
    if (hooks.schema.properties.relatedWork && invalidCite) {
      return JSON.stringify({ overview: 'Intro', themes: [{ title: 'A', discussion: 'B', references: [1] }], gaps: 'C', relatedWork: '[99]' });
    }
    return original(thread, input, choice, hooks);
  };
  let app = makeApp({ directory, codex, importer: importOptions });
  try {
    let api = await listen(app);
    const ids = [];
    for (const name of ['first', 'second', 'third', 'fourth']) {
      ids.push((await api('/papers/import', { link: 'https://paper.example/' + name })).data.paper.id);
    }
    const get = async path => (await api(path)).data;
    const wait = (id, status = 'completed') => waitFor(() => get('/syntheses/' + id), r => r.status === status);
    const plan = { mode: 'screen', ids: ids.slice(0, 3), focus: 'compare budgets', model: 'example-a' };
    await api('/summaries', { ids: [ids[0]], model: 'example-a' });
    const status = await waitFor(async () => (await api('/summaries/status', { ids: [ids[0]] })).data,
      rows => rows[0]?.summaryStatus === 'completed');
    assert.equal(status.length, 1);
    assert.deepEqual(Object.keys(status[0]).sort(), ['id', 'summaryId', 'summaryStatus', 'summaryTier']);
    const screen = await wait((await api('/syntheses', plan)).data.id);
    assert.equal(screen.mode, 'screen');
    assert.equal(screen.result.reviews.length, 3);
    assert.match(screens[0], /from the publisher/);
    assert.doesNotMatch(screens[0], /问题来自原文|Evidence on first|Methods on/);
    assert.equal((await api('/syntheses', { ...plan, ids: plan.ids.toReversed() })).data.state, 'cached');
    assert.equal(screens.length, 1);
    assert.deepEqual(reads, []);
    const deep = { mode: 'deep', ids: ids.slice(0, 2), screenId: screen.id, screenResultId: screen.result.id, model: 'example-b' };
    assert.equal((await api('/syntheses', { ...deep, ids: [ids[0], ids[3]] })).status, 409);
    assert.equal((await api('/syntheses', { ...deep, screenResultId: randomUUID() })).status, 409);
    const start = (await api('/syntheses', deep)).data;
    const failed = await wait(start.id, 'failed');
    assert.match(failed.error, /原句/);
    assert.equal(failed.result, null);
    assert.deepEqual(new Set(reads), new Set(['First paper', 'Second paper']));
    await app.close();
    app = makeApp({ directory, codex, importer: importOptions });
    api = await listen(app);
    invalidQuote = false;
    const retry = (await api('/summary-jobs/' + start.jobId + '/retry', {})).data;
    const done = await wait(start.id);
    assert.equal(done.result.readings.length, 2);
    assert.equal(done.result.readings[0].findings[0].page, 2);
    assert.equal(done.focus, plan.focus);
    assert.equal(reads.length, 3);
    assert.equal(reads[1], reads[2]);
    const draft = codex.calls.find(call => call.kind === 'synthesis');
    assert.match(draft.input[0], /Methods on the second page/);
    assert.doesNotMatch(draft.input[0], /Third paper|Fourth paper/);
    assert.equal((await api('/syntheses', deep)).data.state, 'cached');
    invalidCite = true;
    await api('/summary-jobs/' + retry.jobId + '/rerun', { confirmed: true, resultId: done.result.id, comment: 'Explain' });
    const preserved = await wait(start.id, 'failed');
    assert.equal(preserved.result.id, done.result.id);
    assert.match(preserved.error, /引用编号/);
    assert.equal(reads.length, 3);
    assert.equal((await get('/papers/' + ids[0])).summary.id, status[0].summaryId);
    assert.equal((await get('/papers/' + ids[1])).summary, null);
    assert.equal((await get('/papers/' + ids[2])).summary, null);
    // Overlapping selections share notes. A manual override may include the
    // third paper, but a new selection must never pull in the fourth.
    invalidCite = false;
    const overlap = await Promise.all([[ids[0], ids[2]], [ids[1], ids[2]]].map(async selected => {
      const next = await api('/syntheses', { ...deep, ids: selected });
      return wait(next.data.id);
    }));
    assert(overlap.every(group => group.result.readings.length === 2));
    assert.equal(reads.filter(title => title === 'Third paper').length, 1);
    assert(!reads.includes('Fourth paper'));
  } finally {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  }
});
