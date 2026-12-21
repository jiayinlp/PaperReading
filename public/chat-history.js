import { t } from './i18n.js';
import { button, el, icon } from './ui.js';

export function chatHref(paperId, sessionId, turnId) {
  return '#paper/' + paperId + '/chat/' + sessionId + (turnId ? '/turn/' + turnId : '');
}

export function chatBadge(paper) {
  if (!paper.sessionCount) return null;
  const label = t(paper.onlySessionId ? 'history.resume' : 'history.choose', { paper: paper.title });
  const href = paper.onlySessionId ? chatHref(paper.id, paper.onlySessionId) : '#chats/' + paper.id;
  return el('a', { class: 'chat-badge', href, title: label, 'aria-label': label },
    icon('bubble'), t('history.count', { count: paper.sessionCount }));
}

function highlighted(value, query) {
  if (!query) return value;
  const index = value.toLowerCase().indexOf(query.toLowerCase());
  if (index < 0) return value;
  return [value.slice(0, index), el('mark', {}, value.slice(index, index + query.length)), value.slice(index + query.length)];
}

export class ChatHistory {
  constructor(host, { api, date, modelName }) {
    this.host = host;
    this.api = api;
    this.date = date;
    this.modelName = modelName;
    this.page = 1;
    this.count = el('p', { 'aria-live': 'polite' });
    this.search = el('input', { type: 'search', maxlength: 200, autocomplete: 'off', placeholder: t('history.search'),
      'aria-label': t('history.search'), oninput: () => {
        this.page = 1;
        this.cancel();
        this.timer = setTimeout(() => this.refresh(true), 180);
      } });
    this.scope = el('div', { class: 'history-scope', hidden: true });
    this.results = el('div', { class: 'history-results' });
    host.append(el('div', { class: 'library-heading' }, el('div', {}, el('h1', {}, t('history.title')), this.count),
      el('label', { class: 'search' }, icon('search'), this.search)), this.scope, this.results);
  }

  cancel() {
    clearTimeout(this.timer);
    this.request?.abort();
  }

  open(paperId, restore) {
    this.host.hidden = false;
    const reset = paperId !== this.paperId;
    this.paperId = paperId;
    if (reset || restore) {
      this.search.value = restore?.query || '';
      this.page = restore?.page || 1;
      this.scope.hidden = true;
      this.count.textContent = '';
      this.results.replaceChildren();
    }
    this.refresh(reset);
  }

  close() {
    this.cancel();
    this.host.hidden = true;
  }

  remember() {
    return { query: this.search.value, page: this.page };
  }

  async refresh(reset = false) {
    if (this.host.hidden) return;
    this.cancel();
    const request = this.request = new AbortController();
    const query = this.search.value.trim();
    const params = new URLSearchParams({ page: this.page });
    if (query) params.set('q', query);
    if (this.paperId) params.set('paperId', this.paperId);
    if (!this.results.childElementCount) this.count.textContent = t('history.loading');
    this.results.setAttribute('aria-busy', 'true');
    try {
      const data = await this.api('/sessions?' + params, { signal: request.signal });
      if (request.signal.aborted) return;
      this.page = data.page;
      this.count.textContent = [t('history.count', { count: data.total }), t('common.paperCount', { count: data.paperCount }),
        data.total > 1 && t('history.recent')].filter(Boolean).join(' · ');
      this.scope.hidden = !data.paperTitle;
      if (data.paperTitle) this.scope.replaceChildren(icon('file'), el('strong', {}, data.paperTitle),
        el('a', { href: '#chats' }, t('history.scope'), icon('close')));
      if (!data.total) {
        this.results.replaceChildren(el('div', { class: 'empty compact' }, el('div', { class: 'empty-icon' }, icon('bubble')),
          el('h2', {}, t(query ? 'history.noResults' : 'history.empty')),
          query ? button(t('history.clear'), null, () => {
            this.search.value = '';
            this.search.focus();
            this.refresh(true);
          }, { kind: 'quiet' }) : el('p', {}, t('history.start'))));
      } else {
        this.results.replaceChildren(el('ul', { class: 'history-list' }, data.items.map(item => this.row(item, query))));
        if (data.pages > 1) {
          const go = page => { this.page = page; this.refresh(true); };
          this.results.append(el('div', { class: 'board-paging' },
            button(t('common.previousPage'), null, () => go(data.page - 1), { kind: 'quiet', disabled: data.page <= 1 }),
            data.page + ' / ' + data.pages,
            button(t('common.nextPage'), null, () => go(data.page + 1), { kind: 'quiet', disabled: data.page >= data.pages })));
        }
      }
      if (reset) this.host.scrollTop = 0;
    } catch (error) {
      if (request.signal.aborted) return;
      this.count.textContent = '';
      this.results.replaceChildren(el('div', { class: 'empty compact' }, el('p', {}, error.message),
        button(t('common.retry'), 'refresh', () => this.refresh(), { kind: 'quiet' })));
    } finally {
      if (this.request === request) this.results.removeAttribute('aria-busy');
    }
  }

  row(item, query) {
    const status = { queued: 'board.queued', running: 'board.running', failed: 'board.failed', interrupted: 'history.interrupted' }[item.status];
    const href = chatHref(item.paperId, item.id, item.matchTurnId);
    return el('li', {}, el('a', { class: 'history-entry', href },
      el('span', { class: 'history-icon' }, icon(item.parentId ? 'fork' : 'bubble')),
      el('div', { class: 'history-text' },
        el('div', { class: 'history-paper' }, icon('file'), highlighted(item.paperTitle, query)),
        el('h2', {}, highlighted(item.title || t('history.noTitle'), query)),
        item.preview && item.preview !== item.title ? el('p', {}, highlighted(item.preview, query)) : null,
        el('div', { class: 'history-meta' },
          el('time', { datetime: item.updatedAt }, this.date(item.updatedAt, true)),
          el('span', {}, t('history.turns', { count: item.turnCount })),
          el('span', {}, this.modelName(item.model)),
          status ? el('strong', {}, t(status)) : null)),
      icon('chevron')));
  }
}
