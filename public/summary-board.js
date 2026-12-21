import { t } from './i18n.js';
import { button, el, icon } from './ui.js';
import { readable } from './rich-text.js';

const states = {
  running: [t('board.running'), 'pending', 'clock'],
  queued: [t('board.queued'), 'muted', 'clock'],
  completed: [t('board.completed'), 'ready', 'check'],
  failed: [t('board.failed'), 'failed', 'info'],
};
const filters = [['all', t('board.submitted'), 'total', 'layers'], ...Object.entries(states)
  .map(([key, [label, , symbol]]) => [key, label, key, symbol])];

function badge(status) {
  const [label, kind, symbol] = states[status] || states.queued;
  return el('span', { class: 'badge ' + kind }, status === 'running' ? el('span', { class: 'spinner' }) : icon(symbol), label);
}

function modelLabel(task, { modelName, effortName }) {
  return [modelName(task.model), task.effort ? t('model.effortDisplay', { level: effortName(task.effort) }) : '', task.tier !== 'default' ? 'Fast' : '']
    .filter(Boolean).join(' · ');
}

const modeLabel = mode => t(mode === 'screen' ? 'synthesis.screenTitle' :
  mode === 'deep' ? 'synthesis.deepTitle' : 'synthesis.overviewTitle');

export class SummaryBoard {
  constructor(host, options) {
    this.host = host;
    this.options = options;
    this.status = 'all';
    this.kind = 'all';
    this.page = 1;
    this.stats = new Map();
    this.active = button('', 'clock', () => this.filter('active'), { kind: 'quiet board-active' });
    this.titleRefresh = button(t('common.refresh'), 'refresh', () => this.refresh(true), { kind: 'quiet' });
    const metrics = el('div', { class: 'board-metrics', role: 'group', 'aria-label': t('board.metrics') },
      filters.map(([status, label, key, symbol]) => {
        const count = el('strong', {}, '—');
        const metric = el('button', { type: 'button', class: 'board-metric', onclick: () => this.filter(status) },
          el('span', {}, icon(symbol), label), count);
        this.stats.set(status, { metric, count, key });
        return metric;
      }));
    this.kinds = new Map();
    const categories = el('div', { class: 'segmented', role: 'group', 'aria-label': t('board.taskTypes') },
      [['all', t('board.allTasks')], ['paper', t('board.paperTask')], ['synthesis', t('board.synthesisTask')], ['personal', t('personal.board')]].map(([value, label]) => {
        const control = el('button', { type: 'button', class: 'segment', onclick: () => {
          this.kind = value;
          this.page = 1;
          this.refresh();
        } }, label);
        this.kinds.set(value, control);
        return control;
      }));
    this.list = el('div', { class: 'board-list', 'aria-live': 'polite' });
    this.paging = el('div', { class: 'board-paging', hidden: true });
    host.append(el('div', { class: 'library-heading board-heading' }, el('h1', {}, t('board.fullName')), this.titleRefresh),
      metrics, el('div', { class: 'board-toolbar' }, categories, this.active), this.list, this.paging);
  }

  filter(status) {
    this.status = status;
    this.page = 1;
    this.refresh();
  }

  refresh(force = false) {
    if (this.host.hidden) return;
    const query = new URLSearchParams({ status: this.status, kind: this.kind, page: this.page }).toString();
    if (!force && this.request?.query === query) return this.request.promise;
    this.request?.controller.abort();
    const controller = new AbortController();
    const task = { query, controller };
    this.request = task;
    for (const [status, { metric }] of this.stats) metric.setAttribute('aria-pressed', String(this.status === status));
    for (const [value, control] of this.kinds) control.setAttribute('aria-pressed', String(this.kind === value));
    this.active.setAttribute('aria-pressed', String(this.status === 'active'));
    if (this.renderedQuery !== query) {
      this.signature = null;
      this.list.replaceChildren(el('div', { class: 'empty compact' }, el('span', { class: 'spinner' }), t('board.loading')));
      this.paging.hidden = true;
    }
    task.promise = this.options.api('/summary-board?' + query, { signal: controller.signal }).then(snapshot => {
      if (this.request !== task || this.host.hidden) return;
      this.renderedQuery = query;
      this.render(snapshot);
    }).catch(error => {
      if (controller.signal.aborted || this.host.hidden) return;
      if (this.signature) return;
      this.list.replaceChildren(el('div', { class: 'empty compact' },
        el('h2', {}, t('board.loadFailed')), el('p', {}, error.message),
        button(t('common.retry'), 'refresh', () => this.refresh(true), { kind: 'quiet' })));
    }).finally(() => { if (this.request === task) this.request = null; });
    return task.promise;
  }

  render({ counts, tasks, hasMore }) {
    for (const { count, key } of this.stats.values()) count.textContent = counts[key];
    this.active.lastChild.textContent = t('board.activeCount', { count: counts.running + counts.queued });
    const signature = JSON.stringify({ tasks, hasMore, page: this.page });
    if (signature === this.signature) return;
    this.signature = signature;
    const expanded = new Set([...this.list.querySelectorAll('details[open]')].map(item => item.dataset.job));
    const focused = document.activeElement?.dataset.jobAction;
    this.list.replaceChildren(tasks.length ? el('ul', { class: 'summary-tasks' }, tasks.map(task => this.row(task, expanded))) :
      el('div', { class: 'empty compact' }, el('div', { class: 'empty-icon' }, icon('inbox')), el('h2', {}, t('board.empty'))));
    if (focused) [...this.list.querySelectorAll('[data-job-action]')].find(item => item.dataset.jobAction === focused)?.focus();
    this.paging.hidden = this.page === 1 && !hasMore;
    this.paging.replaceChildren(button(t('common.previousPage'), 'back', () => { this.page--; this.refresh(); }, { kind: 'quiet', disabled: this.page === 1 }),
      el('span', {}, t('common.page', { page: this.page })),
      button(t('common.nextPage'), 'arrow', () => { this.page++; this.refresh(); }, { kind: 'quiet', disabled: !hasMore }));
  }

  row(task, expanded) {
    const { synthesisId, paperId, title, paperCount, comment, createdAt, error } = task;
    const type = task.mode === 'profile' ? t('profile.title') : task.mode === 'insight' ?
      t('personal.title') + ' · ' + task.profileKey.slice(0, 6) : synthesisId ? [modeLabel(task.mode), t('common.paperCount', { count: paperCount })].join(' · ') : t('board.paperTask');
    const href = task.mode === 'profile' ? '#profile/' + synthesisId : task.insightPaperId ? '#paper/' + task.insightPaperId : synthesisId ? '#synthesis/' + synthesisId : '#paper/' + paperId;
    const action = task.canRetry ? button(t('common.retry'), 'refresh', async () => {
      action.disabled = true;
      try { await this.options.retry(task); } finally { action.disabled = false; }
    }, { kind: 'quiet' }) : task.canRerun ? button(t('summary.rerun'), 'refresh', () => this.options.rerun(task), { kind: 'quiet' }) : null;
    if (action) action.dataset.jobAction = task.id;
    return el('li', { class: 'summary-task' },
      el('div', { class: 'summary-task-icon' }, icon(synthesisId ? 'layers' : 'file')),
      el('div', { class: 'summary-task-main' },
        el('a', { class: 'summary-task-title', href }, title),
        el('div', { class: 'summary-task-meta' }, el('span', {}, type), el('span', {}, modelLabel(task, this.options)),
          el('time', { datetime: createdAt, title: t('board.submittedAt') }, this.options.date(createdAt, true))),
        comment ? el('details', { class: 'task-comment', 'data-job': task.id, open: expanded.has(task.id) },
          el('summary', {}, t('summary.rerunComment')), el('p', {}, comment)) : null,
        error ? el('p', { class: 'task-error' }, error) : null),
      el('div', { class: 'summary-task-actions' }, badge(task.status), action));
  }
}

function shortlist(group, options) {
  const { papers, result } = group;
  const choices = result.reviews.map(review => ({ ...review, paper: papers[review.number - 1] }));
  const defaults = choices.filter(row => row.verdict === 'include' && row.paper.hasText).map(row => row.paper.id);
  const saved = options.loadSelection(result.id);
  const selection = new Set(Array.isArray(saved) ? saved : defaults);
  const count = el('strong', { role: 'status' });
  const submit = button(t('synthesis.configureDeep'), 'arrow', () => options.deep(selected(), group), { kind: 'primary' });
  const selected = () => choices.filter(row => row.input.checked).map(row => row.paper.id);
  const update = () => {
    const ids = selected();
    count.textContent = t('synthesis.chosen', { count: ids.length, total: papers.length });
    submit.disabled = ids.length < 2;
    options.saveSelection(result.id, ids);
  };
  const select = ids => {
    for (const { paper, input } of choices) input.checked = ids.includes(paper.id);
    update();
  };
  const rows = choices.map(row => {
    const { paper, reason, verdict } = row;
    row.input = el('input', { type: 'checkbox', disabled: !paper.hasText, 'aria-label': paper.title,
      checked: paper.hasText && selection.has(paper.id), onchange: update });
    return el('li', { class: 'screen-row' }, row.input,
      el('div', {}, el('div', { class: 'screen-head' },
        el('span', { class: 'badge ' + ({ include: 'ready', uncertain: 'pending' }[verdict] || 'muted') }, t('synthesis.' + verdict)),
        !paper.hasText ? el('span', { class: 'task-error' }, t('synthesis.noText')) : null,
        el('a', { href: '#paper/' + paper.id }, paper.title)),
      reason ? el('p', {}, reason) : null,
      paper.abstract ? el('details', {}, el('summary', {}, t(paper.truncated ? 'synthesis.partialAbstract' : 'reader.abstract')),
        el('p', {}, paper.abstract)) : null));
  });
  update();
  return el('section', { class: 'screen-panel' },
    el('div', { class: 'screen-toolbar' }, count,
      button(t('synthesis.recommended'), null, () => select(defaults), { kind: 'quiet' }),
      button(t('common.clearSelection'), null, () => select([]), { kind: 'quiet' }), submit),
    el('p', { class: 'screen-note' }, t('synthesis.reviewHint'), ' · ', modelLabel(result, options)),
    el('ol', { class: 'screen-list' }, rows));
}

function showEvidence(paper, reading, number, options) {
  const dialog = el('dialog', { class: 'dialog dialog-wide evidence-dialog', 'aria-label': t('synthesis.evidence') });
  dialog.addEventListener('close', () => dialog.remove());
  const href = '#paper/' + paper.id;
  dialog.append(el('header', { class: 'dialog-head' },
    el('div', {}, el('h2', {}, '[' + number + '] ', paper.title), el('p', {},
      t(reading.partial ? 'synthesis.excerpts' : 'synthesis.fullText'), ' · ', options.modelName(reading.model))),
    button(t('common.closeDialog'), null, () => dialog.close(), { kind: 'quiet' })),
  el('div', { class: 'dialog-body' },
    el('p', { class: 'field-hint' }, t('synthesis.verify')),
    reading.findings.map(item => el('section', { class: 'evidence-item' },
      readable(item.point), el('blockquote', {}, item.quote),
      el('a', { href: href + '/page/' + item.page, onclick: () => dialog.close() },
        t('pdf.pagesLabel', { page: item.page }), icon('arrow')))),
    reading.limitations ? el('p', {}, el('strong', {}, t('synthesis.limits')), ' ', reading.limitations) : null,
    reading.omitted ? el('p', { class: 'field-hint' }, t('synthesis.omitted', { count: reading.omitted })) : null,
    el('a', { class: 'button quiet', href, onclick: () => dialog.close() }, t('reader.openPaper'))));
  document.body.append(dialog);
  dialog.showModal();
}

export function renderSynthesis(host, group, options) {
  const { focus, papers, result, status, error } = group;
  const title = focus || t('synthesis.titleCount', { count: papers.length });
  const heading = el('header', { class: 'library-heading synthesis-heading' }, el('div', {},
    el('h1', {}, title), el('p', {}, modeLabel(group.mode), group.profile?.key ? ' · ' + t('profile.title') + ' ' + group.profile.key.slice(0, 6) : '', ' · ', t('common.paperCount', { count: papers.length }),
      group.screenId ? el('a', { class: 'screen-back', href: '#synthesis/' + group.screenId }, t('synthesis.backScreen')) : null)),
    badge(status));
  const reference = number => {
    const source = papers[number - 1];
    const reading = result?.readings?.[number - 1];
    if (source && reading) return el('button', { type: 'button', class: 'synthesis-reference', title: source.title,
      'aria-label': t('synthesis.evidence') + ' ' + number, onclick: () => showEvidence(source, reading, number, options) }, '[' + number + ']');
    return source && el('a', { class: 'synthesis-reference', href: '#paper/' + source.id, title: source.title,
      'aria-label': t('synthesis.openReference', { number, title: source.title }) }, '[' + number + ']');
  };
  const sourceList = el('aside', { class: 'synthesis-sources', 'aria-label': t('synthesis.referenceList') },
    el('h2', {}, t('synthesis.references')), el('ol', {}, papers.map((paper, index) => el('li', {},
      el('a', { href: '#paper/' + paper.id }, paper.title),
      result?.readings?.[index] ? button(t('synthesis.evidence'), 'quote',
        () => showEvidence(paper, result.readings[index], index + 1, options), { kind: 'quiet' }) : null))));
  const content = el('div', { class: 'synthesis-content' });
  const progress = group.progress;
  const current = papers.find(paper => paper.id === progress?.current);
  if (error) content.append(el('div', { class: 'synthesis-notice error' }, el('p', {}, error),
    current ? el('a', { href: '#paper/' + current.id }, current.title) : null,
    el('a', { href: '#summaries', class: 'button quiet' }, t('board.open'))));
  const pending = progress && progress.count < papers.length ? t('synthesis.readingProgress', { count: progress.count, total: papers.length }) :
    status === 'queued' ? t('synthesis.queued') : t(group.mode === 'screen' ? 'synthesis.screening' : 'synthesis.generating');
  if (status === 'queued' || status === 'running') content.append(el('div', { class: 'synthesis-notice', role: 'status' },
    el('span', { class: 'spinner' }), el('p', {}, pending),
    result ? el('span', { class: 'synthesis-notice-note' }, t('synthesis.previousResult')) : null));
  if (group.mode === 'screen') {
    if (result) content.append(shortlist(group, options));
    host.replaceChildren(heading, content);
    return;
  }
  if (result) {
    if (result.invalidCitations) content.append(el('div', { class: 'synthesis-notice error' }, t('synthesis.invalidCitations')));
    if (result.readings) content.append(el('div', { class: 'synthesis-notice' }, icon('quote'), t('synthesis.evidenceHint')));
    const textSection = (label, value) => el('section', { class: 'synthesis-section' }, el('h2', {}, label), readable(value, null, reference));
    content.append(el('article', { class: 'synthesis-result' },
      el('div', { class: 'synthesis-result-meta' }, icon('sparkle'), modelLabel(result, options), el('time', {
        datetime: result.createdAt,
      }, options.date(result.createdAt, true))),
      textSection(t('synthesis.overview'), result.overview),
      el('section', { class: 'synthesis-section' }, el('h2', {}, t('synthesis.themes')),
        result.themes.map(theme => el('section', { class: 'synthesis-theme' }, el('h3', {}, theme.title),
          readable(theme.discussion, null, reference), el('div', { class: 'synthesis-theme-refs' }, theme.references.map(reference))))),
      textSection(t('synthesis.gaps'), result.gaps),
      el('section', { class: 'synthesis-section synthesis-draft' },
        el('div', { class: 'card-section-head' }, el('h2', {}, t('synthesis.draft')),
          button(t('synthesis.copyDraft'), 'copy', () => options.copy(result.relatedWork), { kind: 'quiet', disabled: result.invalidCitations })),
        readable(result.relatedWork, null, reference))));
  }
  host.replaceChildren(heading, el('div', { class: 'synthesis-layout' }, content, sourceList));
}
