import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHTML } from 'linkedom';

// Load the browser module in this test worker with a fixed locale.
globalThis.location = { search: '?lang=zh-CN' };
Object.defineProperty(globalThis, 'localStorage', { value: null, configurable: true });
const { readable } = await import('../public/rich-text.js');
globalThis.document = parseHTML('<!DOCTYPE html><html><body></body></html>').document;

test('renders multiline and inline TeX, even next to Markdown lists, headings and equations', () => {
  const view = readable(String.raw`## 定义 \(p_{iA}\)
两模型的差距
\[
\Delta_i
=
p_{iA}-p_{iB}
\]

- **支配指数** \(D\)
- 收益 $G$

$$
\boxed{G=\frac12\mathbb E_w|\Delta|(1-D)}
$$

\[\underbrace{x+y}_{\text{总损失}}\]`);
  assert.equal(view.querySelectorAll('.math-display .katex').length, 3);
  assert.equal(view.querySelectorAll('.math-inline .katex').length, 3);
  assert.equal(view.querySelectorAll('li .katex').length, 2);
  assert.equal(view.querySelectorAll('math').length, 6);
  assert.match(view.querySelector('.math-display annotation').textContent, /p_\{iA\}-p_\{iB\}/);
  assert(view.querySelector('math mfrac'));
  assert.equal(view.querySelector('math munder mtext').textContent, '总损失');
  assert.equal(readable('**$x^*$**').querySelector('strong math annotation').textContent, 'x^*');
});

test('formats stand-alone aligned equations and math fences but leaves TeX examples intact', () => {
  const view = readable([
    'Two equations', '\\begin{align*}', 'x &= 1 \\\\', 'y &= 2', '\\end{align*}', '',
    '```math', 'a^2+b^2=c^2', '```', '',
    '```tex', '\\[z\\]', '```', '',
    '- [x] read', '- [ ] check',
  ].join('\n'));
  assert.equal(view.querySelectorAll('.math-display .katex').length, 2);
  assert.equal(view.querySelectorAll('math mtr').length, 2);
  assert.equal(view.querySelector('pre code').textContent, '\\[z\\]');
  assert.deepEqual([...view.querySelectorAll('li')].map(item => item.textContent), ['☑ read', '☐ check']);
});

test('keeps formulas, literal pipes, alignment, code and links in the right cells', () => {
  const view = readable([
    '| Name | $|x|$ | Source |',
    '|:-----|:-----:|-------:|',
    '| **A** | \\( |x| + |y| \\) | [paper](https://example.org/) |',
    '| `a|b` | $2.50 | $3.00 |',
    '| C \\| D | 2 | 3 |',
    '', 'After',
  ].join('\n'));
  assert.equal(view.querySelectorAll('th[scope=col]').length, 3);
  assert.equal(view.querySelectorAll('tbody tr').length, 3);
  assert.equal(view.querySelectorAll('td').length, 9);
  assert.equal(view.querySelector('th.align-center annotation').textContent, '|x|');
  assert.equal(view.querySelector('td.align-center annotation').textContent, '|x| + |y|');
  assert.equal(view.querySelector('td strong').textContent, 'A');
  assert.equal(view.querySelector('td.align-right a').getAttribute('href'), 'https://example.org/');
  assert.equal(view.querySelector('td code').textContent, 'a|b');
  assert.equal(view.querySelector('tbody tr:nth-child(2) td:last-child').textContent, '$3.00');
  assert.equal(view.querySelector('tbody tr:last-child td').textContent, 'C | D');
  assert.equal(view.lastElementChild.textContent, 'After');
});

test('page links and synthesis references work in bold, lists and cells but stay literal inside math and code', () => {
  const pages = [];
  const view = readable([
    '**第 5、7–8 页** 和 [1][2]', '',
    '> - Page 12', '', '| Source | Data |', '| --- | --- |', '| 第 3 页 | $x[2]$ |',
    '', '`第 8 页 [3] $x$`', '',
    '```js', 'Page 9 **strong** [1] \\[x\\]', '```',
  ].join('\n'), n => pages.push(n), n => {
    const a = document.createElement('a');
    a.href = '#paper/' + n;
    return a;
  });
  for (const button of view.querySelectorAll('.page-reference')) button.click();
  assert.deepEqual(pages, [5, 7, 8, 12, 3]);
  assert.deepEqual([...view.querySelectorAll('a')].map(a => a.href), ['#paper/1', '#paper/2']);
  assert.equal(view.querySelectorAll('.katex').length, 1);
  assert.equal(view.querySelector('pre code').textContent, 'Page 9 **strong** [1] \\[x\\]');
  assert(view.querySelector('blockquote li button'));
});

test('does not execute HTML, embed remote images or create unsafe links', () => {
  const view = readable(String.raw`Before <img src="https://example.org/" onerror="bad()"> <script>alert(0)</script>

[bad](javascript:alert(1)) ![alt](https://example.org/x.png)

\(\href{javascript:alert(1)}{bad}\) \(\includegraphics{https://example.org/x}\)

**After**`);
  assert.equal(view.querySelector('a, img, script, [onerror], iframe, object'), null);
  assert.equal(view.querySelector('strong').textContent, 'After');
});

test('isolates invalid TeX and keeps escaped dollars, currency and incomplete drafts readable', () => {
  const view = readable(String.raw`Cost $5 and $10. Escaped \$3. Formula $x$.

\[\notacommand{a}\]

A valid equation \(z^2\) follows.

\[
incomplete`);
  assert.match(view.textContent, /Cost \$5 and \$10\. Escaped \$3\./);
  assert.equal(view.querySelectorAll('.katex').length, 2);
  assert.equal(view.querySelector('.math-source').textContent, '\\notacommand{a}');
  assert(view.textContent.endsWith('\\[\nincomplete'));
  assert.equal(readable('Draft \\(x').textContent, 'Draft \\(x');
});
