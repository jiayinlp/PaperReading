import { chatBadge } from './chat-history.js';
import { reasonLine } from './personal.js';
import { t } from './i18n.js';
import { button, el, icon } from './ui.js';
import { readable } from './rich-text.js';

const tabs = [
  ['browse', t('review.toReview'), 'layers'],
  ['like', t('reaction.like'), 'heart'],
  ['dislike', t('reaction.dislike'), 'close'],
];

// Horizontal scrolling inside rich text must not rate the paper.
const scrollableContent = '.markdown-table, .math-display, .math-inline, .readable pre';

function cardSwipe(card, cue, choose) {
  let drag;
  const reset = () => {
    drag = null;
    card.style.removeProperty('--swipe-x');
    card.style.removeProperty('--swipe-angle');
    delete card.dataset.swipe;
    cue.hidden = true;
  };
  card.addEventListener('pointerdown', event => {
    if (!event.isPrimary || event.button !== 0 || event.target.closest('a, button, ' + scrollableContent)) return;
    if (event.pointerType === 'mouse' && !event.target.closest('.review-card-head')) return;
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
  });
  card.addEventListener('pointermove', event => {
    if (drag?.id !== event.pointerId) return;
    const x = event.clientX - drag.x;
    const y = event.clientY - drag.y;
    if (!drag.swiping) {
      if (Math.abs(y) > 10 && Math.abs(y) >= Math.abs(x)) { reset(); return; }
      if (Math.abs(x) < 12) return;
      card.setPointerCapture(event.pointerId);
      drag.swiping = true;
    }
    const direction = x < 0 ? 'dislike' : 'like';
    card.dataset.swipe = direction;
    card.style.setProperty('--swipe-x', Math.max(-160, Math.min(160, x)) + 'px');
    card.style.setProperty('--swipe-angle', Math.max(-7, Math.min(7, x / 21)) + 'deg');
    cue.textContent = t(direction === 'like' ? 'reaction.like' : 'reaction.dislike');
    cue.hidden = Math.abs(x) < 34;
  });
  card.addEventListener('pointerup', event => {
    if (drag?.id !== event.pointerId) return;
    const x = event.clientX - drag.x;
    const y = event.clientY - drag.y;
    const committed = drag.swiping && Math.abs(x) >= 70 && Math.abs(x) > Math.abs(y) * 1.25;
    reset();
    if (committed) choose(x < 0 ? 'dislike' : 'like');
  });
  card.addEventListener('pointercancel', reset);
  card.addEventListener('lostpointercapture', event => { if (event.target === card) reset(); });
  card.addEventListener('pointerleave', () => { if (!drag?.swiping) reset(); });
}

export class PaperReview {
  constructor(host, options) {
    this.host = host;
    this.options = options;
    this.skipped = options.skipped;
    this.saving = new Set();
    this.links = new Map();
    const nav = el('nav', { class: 'segmented review-tabs', 'aria-label': t('review.tabs') },
      tabs.map(([mode, label, symbol]) => {
        const count = el('small', {}, '0');
        const link = el('a', { class: 'segment' }, icon(symbol), label, count);
        this.links.set(mode, { link, count });
        return link;
      }));
    const filters = el('button', { type: 'button', class: 'button quiet review-filter-toggle',
      'aria-controls': 'library-tools', 'aria-expanded': 'false',
      onclick: ({ currentTarget }) => {
        const open = currentTarget.getAttribute('aria-expanded') === 'true';
        currentTarget.setAttribute('aria-expanded', String(!open));
      },
    }, icon('search'), t('review.filters'));
    this.ranked = options.ranked;
    this.ranking = new Map();
    this.order = el('input', { type: 'checkbox', checked: this.ranked, onchange: async () => {
      this.ranked = this.order.checked;
      options.save('ranked', this.ranked);
      if (this.ranked) await this.refreshRanking();
      this.active = null;
      options.render();
    } });
    this.rail = el('div', { class: 'review-rail' }, nav,
      el('label', { class: 'review-order' }, this.order, t('rec.prioritize')), filters);
    this.remaining = el('span', { class: 'review-remaining', role: 'status' });
    this.revisit = button('', 'refresh', () => this.revisitSkipped(), { kind: 'quiet review-revisit' });
    this.stack = el('div', { class: 'review-stack' });
    const dislike = button(t('reaction.dislike'), 'close', () => this.choose(this.active, 'dislike'), { kind: 'review-dislike' });
    const skip = button(t('review.skip'), 'skip', () => this.skip(), { kind: 'quiet review-skip' });
    const like = button(t('reaction.like'), 'heart', () => this.choose(this.active, 'like'), { kind: 'primary review-like' });
    dislike.setAttribute('aria-keyshortcuts', 'ArrowLeft');
    like.setAttribute('aria-keyshortcuts', 'ArrowRight');
    this.controls = [dislike, skip, like];
    this.deck = el('div', { class: 'review-deck', hidden: true },
      el('div', { class: 'review-deck-top' }, this.remaining, this.revisit),
      this.stack, el('div', { class: 'review-controls', role: 'group', 'aria-label': t('review.ratePaper') }, this.controls),
      el('p', { class: 'review-hint' }, t('review.swipeHint')));
    this.results = el('div', { class: 'review-results' });
    host.append(this.rail, this.deck, this.results);
    document.addEventListener('keydown', event => {
      if (!['ArrowLeft', 'ArrowRight'].includes(event.key) || event.repeat || event.defaultPrevented ||
        event.metaKey || event.altKey || event.ctrlKey || event.shiftKey || event.isComposing ||
        this.deck.hidden || host.closest('[hidden]') || document.querySelector('dialog[open]') ||
        event.target.closest?.('input, select, textarea, [contenteditable], ' + scrollableContent) || getSelection()?.toString()) return;
      event.preventDefault();
      this.choose(this.active, event.key === 'ArrowLeft' ? 'dislike' : 'like');
    });
  }

  async refreshRanking() {
    if (!this.ranked) return;
    const token = this.token = Symbol();
    try {
      const list = await this.options.api('/recommendations');
      if (this.token !== token) return;
      this.ranking = new Map(list.map((item, rank) => [item.id, { rank, reason: item.reason }]));
    } catch (error) { this.options.onError(error); }
  }

  render(papers, mode, loading) {
    const pending = papers.filter(paper => !paper.reaction);
    const queue = pending.filter(paper => !this.skipped.has(paper.id));
    this.order.parentElement.hidden = mode !== 'browse';
    if (this.ranked) queue.sort((a, b) => (this.ranking.get(a.id)?.rank ?? Infinity) - (this.ranking.get(b.id)?.rank ?? Infinity));
    this.skippedHere = pending.filter(paper => this.skipped.has(paper.id));
    const groups = { browse: queue, like: papers.filter(paper => paper.reaction === 'like'),
      dislike: papers.filter(paper => paper.reaction === 'dislike') };
    for (const [value, { link, count }] of this.links) {
      link.href = this.options.href(value);
      count.textContent = groups[value].length;
      if (mode === value) link.setAttribute('aria-current', 'page');
      else link.removeAttribute('aria-current');
    }
    this.mode = mode;
    this.revisit.lastChild.textContent = t('review.revisit', { count: this.skippedHere.length });
    this.revisit.hidden = !this.skippedHere.length;
    const next = mode === 'browse' && queue[0];
    this.deck.hidden = !next;
    this.results.hidden = !!next;
    if (next) {
      this.active = next;
      this.remaining.textContent = t('review.remaining', { count: queue.length });
      this.controls.forEach(control => { control.disabled = this.saving.has(next.id); });
      this.stack.classList.toggle('has-next', queue.length > 1);
      const version = JSON.stringify([next.id, next.sessionCount, next.onlySessionId, next.publishedAt, next.summaryId, next.summaryStatus, next.insightJobId, next.insightStatus,
        this.ranked && this.ranking.get(next.id)?.reason]);
      if (this.mounted !== version) this.showCard(next, version);
      return;
    }
    this.unmountCard();
    if (loading) {
      this.showEmpty(t('reader.loading'), 'clock');
    } else if (mode === 'browse') {
      this.showEmpty(this.skippedHere.length ? t('review.finished') : t('review.empty'), 'layers',
        this.skippedHere.length ? button(this.revisit.textContent, 'refresh', () => this.revisitSkipped(),
          { kind: 'quiet' }) : null);
    } else if (groups[mode].length) {
      this.showHistory(groups[mode], mode);
    } else {
      this.showEmpty(mode === 'like' ? t('review.emptyLiked') : t('review.emptyDisliked'), mode === 'like' ? 'heart' : 'close');
    }
  }

  showCard(paper, version) {
    this.unmountCard();
    const request = new AbortController();
    this.request = request;
    this.mounted = version;
    const href = '#paper/' + paper.id;
    const tabs = el('div', { class: 'review-content-tabs', role: 'group', 'aria-label': t('review.content'), hidden: true });
    const body = el('div', { class: 'review-card-body' });
    const cue = el('span', { class: 'review-swipe-cue', hidden: true, 'aria-hidden': 'true' });
    const scroll = el('div', { class: 'review-card-scroll', role: 'region', tabindex: '0', 'aria-label': t('review.body') },
      el('header', { class: 'review-card-head' },
        el('div', { class: 'review-card-meta' },
          el('div', { class: 'review-source-line' },
            el('span', { class: 'review-card-source' }, icon('file'), this.options.sourceName(paper)),
            this.options.publicationTime(paper), chatBadge(paper)),
          el('a', { href, class: 'review-paper-open' }, t('reader.openPaper'), icon('arrow'))),
        this.ranked && reasonLine(this.ranking.get(paper.id)?.reason),
        el('h2', { id: 'review-card-title', title: paper.title }, paper.title),
        paper.authors.length ? el('p', { class: 'review-byline' }, paper.authors.map(author => author.name).join(t('common.listSeparator'))) : null),
      tabs, body);
    const card = el('article', { class: 'review-card', 'aria-labelledby': 'review-card-title' }, scroll, cue);
    cardSwipe(card, cue, reaction => this.choose(paper, reaction));
    this.stack.replaceChildren(card);
    const load = async () => {
      body.replaceChildren(el('p', { class: 'metadata-empty' }, t('review.loading')));
      try {
        const detail = await this.options.loadPaper(paper.id, request.signal);
        if (request.signal.aborted) return;
        this.showContent(detail, tabs, body, scroll);
      } catch (error) {
        if (!request.signal.aborted) body.replaceChildren(el('p', { class: 'metadata-empty' }, t('review.loadFailed')),
          button(t('common.retry'), 'refresh', load, { kind: 'quiet' }));
      }
    };
    load();
  }

  showContent(paper, tabs, body, scroll) {
    const units = [...new Set([...paper.affiliations, ...paper.authors.flatMap(author => author.affiliations)])];
    const summarySection = (title, text) =>
      el('section', { class: 'review-summary-section' }, el('h3', {}, title), readable(text));
    const content = tab => {
      summary.setAttribute('aria-pressed', String(tab === 'summary'));
      abstract.setAttribute('aria-pressed', String(tab === 'abstract'));
      personal.setAttribute('aria-pressed', String(tab === 'personal'));
      this.contentTab = { id: paper.id, tab };
      if (tab === 'personal') {
        body.replaceChildren(this.options.personal(paper));
      } else if (tab === 'abstract') {
        body.replaceChildren(...[
          units.length ? el('p', { class: 'review-units' }, units.join(' · ')) : null,
          el('p', { class: paper.abstract ? 'abstract-text' : 'metadata-empty' }, paper.abstract || t('reader.noAbstract')),
        ].filter(Boolean));
      } else if (paper.summary) {
        body.replaceChildren(summarySection(t('summary.question'), paper.summary.scientificQuestion),
          ...['approach', 'experiments', 'limitations'].filter(key => paper.summary[key])
            .map(key => summarySection(t('summary.' + key), paper.summary[key])));
      } else {
        const pending = ['queued', 'running'].includes(paper.summaryStatus);
        body.replaceChildren(el('div', { class: 'review-summary-empty' },
          el('p', {}, pending ? (paper.summaryStatus === 'queued' ? t('summary.queued') : t('summary.generating')) : t('summary.noSummary')),
          pending ? el('a', { href: '#summaries', class: 'button quiet' }, t('board.open')) :
            button(t('summary.summarize'), 'sparkle', () => this.options.summarize(paper.id), { kind: 'accent' })));
      }
      scroll.scrollTop = 0;
    };
    const summary = button(t('summary.title'), 'sparkle', () => content('summary'), { kind: 'review-content-tab' });
    const abstract = button(t('review.originalAbstract'), 'file', () => content('abstract'), { kind: 'review-content-tab' });
    const personal = button(t('personal.title'), 'compass', () => content('personal'), { kind: 'review-content-tab' });
    tabs.replaceChildren(summary, personal, abstract);
    tabs.hidden = false;
    content(this.contentTab?.id === paper.id && this.contentTab.tab === 'personal' ? 'personal' : paper.summary ? 'summary' : 'abstract');
  }

  unmountCard() {
    this.request?.abort();
    this.request = null;
    this.mounted = null;
    this.stack.replaceChildren();
  }

  showEmpty(message, symbol, action) {
    this.historyKey = null;
    this.results.replaceChildren(el('div', { class: 'empty compact review-empty' },
      el('div', { class: 'empty-icon' }, icon(symbol)), el('h2', {}, message), action));
  }

  showHistory(papers, mode) {
    const key = JSON.stringify([mode, papers.map(paper => [paper.id, paper.title, paper.sessionCount, paper.onlySessionId, paper.publishedAt, paper.preferenceNote, paper.authors.map(author => author.name), this.saving.has(paper.id)])]);
    if (this.historyKey === key) return;
    this.historyKey = key;
    const other = mode === 'like' ? 'dislike' : 'like';
    const label = t(other === 'like' ? 'review.switchToLike' : 'review.switchToDislike');
    this.results.replaceChildren(el('ul', { class: 'review-history' }, papers.map(paper => {
      const disabled = this.saving.has(paper.id);
      return el('li', {},
        el('span', { class: 'review-history-icon ' + mode }, icon(mode === 'like' ? 'heart' : 'close')),
        el('div', { class: 'review-history-paper' },
          el('a', { href: '#paper/' + paper.id }, paper.title),
          el('p', { class: 'review-source-line' },
            el('span', {}, paper.authors.slice(0, 3).map(author => author.name).join(t('common.listSeparator')) +
              (paper.authors.length > 3 ? t('common.etAl') : '') || this.options.sourceName(paper)),
            this.options.publicationTime(paper), chatBadge(paper)),
          paper.preferenceNote ? el('p', { class: 'preference-note' }, paper.preferenceNote) : null),
        el('div', { class: 'review-history-actions' },
          button(t('rec.reason'), 'edit', () => this.options.reason(paper), { kind: 'quiet', disabled }),
          button(label, other === 'like' ? 'heart' : 'close', () => this.choose(paper, other), { kind: 'quiet', disabled }),
          button(t('common.clearSelection'), null, () => this.choose(paper, null), { kind: 'review-undo', disabled })));
    })));
  }

  skip() {
    if (!this.active || this.saving.has(this.active.id) || this.deck.hidden) return;
    this.skipped.add(this.active.id);
    this.options.saveSkips(this.skipped);
    this.options.render();
  }

  revisitSkipped() {
    for (const paper of this.skippedHere) this.skipped.delete(paper.id);
    this.options.saveSkips(this.skipped);
    this.options.render();
  }

  async choose(paper, reaction) {
    if (!paper || this.saving.has(paper.id)) return;
    this.saving.add(paper.id);
    const mode = this.mode;
    this.options.render();
    try {
      await this.options.saveReaction(paper.id, reaction);
      if (this.skipped.delete(paper.id)) this.options.saveSkips(this.skipped);
    } catch (error) {
      this.options.onError(error);
    } finally {
      this.saving.delete(paper.id);
      this.options.render();
      if (mode !== 'browse' && this.mode === mode && !this.host.closest('[hidden]') &&
        document.activeElement === document.body) this.links.get(mode).link.focus();
    }
  }
}
