import test from 'node:test';
import assert from 'node:assert/strict';
import { abstractSnapshot, parseReading, parseScreen, passages, screenPrompt } from '../src/reading.js';
import { parseSynthesis } from '../src/synthesis.js';

test('synthesis validates inline citations in every section and expands groups and ranges', () => {
  const draft = { overview: 'Background [1]', themes: [{ title: 'T', discussion: 'D', references: [1, 2] }],
    gaps: 'Unknown', relatedWork: 'Result [1, 2] and [1–3].' };
  const parse = patch => parseSynthesis(JSON.stringify({ ...draft, ...patch }), 3);
  assert.equal(parse({}).relatedWork, 'Result [1][2] and [1][2][3].');
  assert.equal(parse({ relatedWork: 'Test $x \\in [0,1]$ [1]' }).relatedWork, 'Test $x \\in [0,1]$ [1]');
  assert.throws(() => parse({ relatedWork: 'Invalid [1]【９９】' }), /引用编号/);
  assert.throws(() => parse({ relatedWork: 'Only math $x[1]$' }), /引用编号/);
  for (const bad of ['Result [99]', '[0]', '[-1]', '[1][99]', '[1, 4]', '[1–99]', '[1.5]', '[2-1]', '【5】', 'No sources']) {
    assert.throws(() => parse({ relatedWork: bad }), /引用编号/);
  }
  assert.throws(() => parse({ gaps: 'Unclear [4]' }), /引用编号/);
  assert.throws(() => parse({ overview: 'Intro [44]' }), /引用编号/);
  assert.throws(() => parse({ themes: [{ ...draft.themes[0], discussion: '[4]' }] }), /引用编号/);
});

test('80-paper screening only sends titles and abstracts and accounts for every original number', () => {
  const materials = abstractSnapshot(Array.from({ length: 80 }, (_, index) => ({
    title: 'Paper ' + index, abstract: index === 1 ? '' : 'Text '.repeat(650), approach: 'cached-notes', pages: ['pdf-body'],
  })));
  const [prompt] = screenPrompt(materials, 'focus', 'en');
  assert.doesNotMatch(prompt, /pdf-body|cached-notes/);
  const sent = JSON.parse(prompt);
  assert.equal(sent.length, 79);
  assert(sent.every(item => item.truncated));
  assert(sent.every(item => item.number !== 2));
  assert(sent.reduce((total, item) => total + item.abstract.length, 0) <= 96000);
  const reviews = sent.map(({ number }) => ({ number, verdict: number < 7 ? 'include' : 'exclude', reason: 'Relevance' }));
  const parse = rows => parseScreen(JSON.stringify({ reviews: rows }), materials);
  assert.equal(parse(reviews).reviews.at(-1).verdict, 'missing');
  assert.throws(() => parse(reviews.slice(1)), /初筛/);
  assert.throws(() => parse([...reviews, reviews[0]]), /初筛/);
  assert.throws(() => parse([{ ...reviews[0], number: 81 }, ...reviews.slice(1)]), /初筛/);
  assert.throws(() => abstractSnapshot([{ title: 'No data', abstract: ' ' }]), /摘要/);
});

test('focus and section coverage reach later pages and only matching source quotes survive', () => {
  const pages = Array.from({ length: 65 }, () => 'General background. '.repeat(70));
  pages[7] = 'Method: we compare several policies.';
  pages[35] = 'Ablation experiment. The budget was\n  fixed at 100 runs.';
  pages[49] = '路由置信区间 across unseen tasks.';
  pages[57] = 'Limitations: one small sample.';
  const evidence = passages(pages, '预算与路由置信区间');
  assert.equal(evidence.partial, true);
  assert(evidence.passages.reduce((n, part) => n + part.text.length, 0) <= 36000);
  for (const page of [8, 36, 50, 58]) assert(evidence.passages.some(item => item.page === page));
  const valid = { page: 36, quote: 'The budget was fixed at 100 runs.', point: 'Matched budget' };
  const parse = findings => parseReading(JSON.stringify({ findings, limitations: 'Small sample' }), evidence);
  assert.deepEqual(parse([valid, { ...valid, page: 8 }, { ...valid, quote: 'The budget was 1 run.' }]).findings, [valid]);
  assert.throws(() => parse([{ ...valid, page: 80 }]), /原句/);
  assert.throws(() => passages(['', '  '], ''), /PDF/);
});
