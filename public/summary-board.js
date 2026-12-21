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
      [['all', t('board.allTasks')], ['paper', t('board.paperTask')], ['synthesis', t('board.synthesisTask')]].map(([value, label]) => {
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
    const type = synthesisId ? [t('board.synthesisTask'), t('common.paperCount', { count: paperCount })].join(' · ') : t('board.paperTask');
    const href = synthesisId ? '#synthesis/' + synthesisId : '#paper/' + paperId;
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

export function renderSynthesis(host, group, options) {
  const { focus, papers, result, status, error } = group;
  const title = focus || t('synthesis.titleCount', { count: papers.length });
  const heading = el('header', { class: 'library-heading synthesis-heading' }, el('div', {},
    el('h1', {}, title), el('p', {}, t('synthesis.relatedWorkCount', { count: papers.length }))),
    badge(status));
  const reference = number => {
    const source = papers[number - 1];
    return source && el('a', { class: 'synthesis-reference', href: '#paper/' + source.id, title: source.title,
      'aria-label': t('synthesis.openReference', { number, title: source.title }) }, '[' + number + ']');
  };
  const sourceList = el('aside', { class: 'synthesis-sources', 'aria-label': t('synthesis.referenceList') },
    el('h2', {}, t('synthesis.references')), el('ol', {}, papers.map(paper => el('li', {},
      el('a', { href: '#paper/' + paper.id }, paper.title)))));
  const content = el('div', { class: 'synthesis-content' });
  if (error) content.append(el('div', { class: 'synthesis-notice error' }, el('p', {}, error),
    el('a', { href: '#summaries', class: 'button quiet' }, t('board.open'))));
  if (status === 'queued' || status === 'running') content.append(el('div', { class: 'synthesis-notice', role: 'status' },
    el('span', { class: 'spinner' }), el('p', {}, status === 'queued' ? t('synthesis.queued') : t('synthesis.generating')),
    result ? el('span', { class: 'synthesis-notice-note' }, t('synthesis.previousResult')) : null));
  if (result) {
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
          button(t('synthesis.copyDraft'), 'copy', () => options.copy(result.relatedWork), { kind: 'quiet' })),
        readable(result.relatedWork, null, reference))));
  }
  host.replaceChildren(heading, el('div', { class: 'synthesis-layout' }, content, sourceList));
}
