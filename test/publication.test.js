import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { publicationLabel } from '../public/calendar.js';
import { Library } from '../src/library.js';
import { publicationDate, publicationFallback } from '../src/publication.js';
import { downloadPaper, identifySource, makeMetadata, readLanding } from '../src/source.js';

const arxiv = 'https://arxiv.org/abs/2403.12345';
const stamp = 'arXiv:2403.12345v1 [cs.LG] 29 Feb 2024';
const reply = (url, text) => ({ url, body: Buffer.from(text) });

test('publication dates retain source precision and calendar days in both languages', () => {
  assert.equal(publicationDate('2024-02-29T23:40:00-08:00'), '2024-02-29');
  assert.equal(publicationDate('2024/2'), '2024-02');
  assert.equal(publicationDate('May 2020'), '2020-05');
  assert.equal(publicationDate([2021]), '2021');
  for (const invalid of ['2023-02-29', '2024-02-31', '2024-00', '2024-13', '2024-04-00', 'maybe 2024', '', null]) {
    assert.equal(publicationDate(invalid), null);
  }
  assert.equal(publicationLabel('2024-02-29', 'en'), 'Feb 29, 2024');
  assert.equal(publicationLabel('2024-02-29', 'zh-CN'), '2024年2月29日');
  assert.equal(publicationLabel('2024-02', 'zh-CN'), '2024年2月');
  assert.equal(publicationLabel('2024-02', 'en'), 'February 2024');
  assert.equal(publicationLabel('2024', 'zh-CN'), '2024年');
  assert.equal(publicationLabel('2024', 'en'), '2024');
  assert.equal(publicationLabel(null), '');
});

test('arXiv uses the first submission and ignores later version stamps and unrelated preprints', async () => {
  const download = await downloadPaper(identifySource(arxiv + 'v2'), async url => reply(url,
    url.includes('/pdf/') ? '%PDF-1.7' : '<meta name="citation_date" content="2024/04/10">' +
      '[Submitted on 29 Feb 2024 (v1), last revised 10 Apr 2024 (this version, v2)]'));
  const revised = stamp.replace('v1', 'v2').replace('29 Feb', '10 Apr');
  assert.equal(makeMetadata(download, { pages: [revised] }).publishedAt, '2024-02-29');
  assert.equal(publicationFallback(arxiv, stamp), '2024-02-29');
  assert.equal(publicationFallback(arxiv, revised), null);
  assert.equal(publicationFallback(arxiv, stamp.replace('12345', '99999')), null);
  assert.equal(publicationFallback(arxiv, revised, { provider: 'arXiv', publishedAt: '2024-02-29' }), '2024-02-29');
  assert.equal(publicationFallback(arxiv, revised, { provider: 'OpenAlex', publishedAt: '2025' }), null);
  assert.equal(publicationFallback('https://journal.example/paper', stamp), null);
  assert.equal(publicationFallback('https://proceedings.neurips.cc/paper_files/paper/2024/article', ''), null);
});

test('publisher, structured data and DOI dates are independent from last modification', async () => {
  assert.equal(readLanding('<meta name="citation_publication_date" content="2022/10">').publishedAt, '2022-10');
  assert.equal(readLanding('<script type="application/ld+json">' +
    '{"@type":"ScholarlyArticle","datePublished":"2021-09-07","dateModified":"2025-01-01"}</script>').publishedAt, '2021-09-07');
  assert.equal(readLanding('<meta name="dcterms.modified" content="2020-01-01">').publishedAt, null);
  const download = await downloadPaper(identifySource('10.1234/example'), async url => reply(url,
    url.includes('api.crossref.org') ? JSON.stringify({ message: { published: { 'date-parts': [[2023, 8]] } } }) : '%PDF-1.7'));
  assert.equal(makeMetadata(download).publishedAt, '2023-08');
});

test('library stores, migrates and edits publication dates without changing import dates', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'paperreading-pub-'));
  let library = new Library(directory);
  t.after(async () => { library.close(); await rm(directory, { recursive: true, force: true }); });
  const paper = { title: 'Sample', authors: [], affiliations: [], abstract: 'Text' };
  const file = join(directory, 'paper.pdf');
  await writeFile(file, '%PDF-1.7');
  const { id } = library.registerPaper({ canonical: arxiv, aliases: [], pdfUrl: arxiv, doi: '' }, 'digest',
    { ...paper, publishedAt: '2024-02-29' }, { pageCount: 1, pages: [stamp] }, file);
  const { addedAt, publishedAt } = library.list().papers[0];
  assert.equal(publishedAt, '2024-02-29');
  library.db.exec('ALTER TABLE papers DROP COLUMN published_at; PRAGMA user_version = 10;');
  library.close();
  library = new Library(directory);
  assert.equal(library.paper(id).publishedAt, publishedAt);
  assert.equal(library.editPaper(id, paper).publishedAt, publishedAt);
  assert.throws(() => library.editPaper(id, { ...paper, publishedAt: '2023-02-29' }), /发表时间/);
  assert.equal(library.editPaper(id, { ...paper, publishedAt: '2024-02' }).publishedAt, '2024-02');
  assert.equal(library.list().papers[0].publishedAt, '2024-02');
  assert.equal(library.editPaper(id, { ...paper, publishedAt: '' }).publishedAt, null);
  assert.equal(library.paper(id).addedAt, addedAt);
});
