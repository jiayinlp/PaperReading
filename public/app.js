import { changeLocale, locale, localizeDocument, t } from './i18n.js';
import { dateLabel, dayKey, insidePeriod, periodBounds, publicationLabel } from './calendar.js';
import { insightPanel, ProfileView } from './personal.js';
import { chatBadge, chatHref, ChatHistory } from './chat-history.js';
import { PaperReview } from './review.js';
import { button, citationPages, el, field, icon, iconButton, safeURL } from './ui.js';
import { readable } from './rich-text.js';

const $ = selector => document.querySelector(selector);
const byId = id => document.getElementById(id);
const periods = [['all', t('date.all')], ['day', t('date.today')], ['week', t('date.thisWeek')], ['month', t('date.thisMonth')]];
const pendingStatus = value => value === 'queued' || value === 'running';
const state = {
  papers: [], folders: [], timezone: 'Asia/Shanghai', loading: true, location: 'all', period: 'all', reviewTab: null,
  anchor: null, ascending: false, query: '', selection: new Set(),
  catalog: { models: [], auth: 'loading' }, paperId: null, paper: null, readerTab: 'card', pdfPage: null,
  boardOpen: false, discoveryOpen: false, profileOpen: false, profileKey: null, synthesisId: null, paperBackHref: null,
  historyHref: null, chatOpen: innerWidth >= 1050, sessions: [], sessionId: null, turns: [], sending: false,
  sessionMemory: new Map(), drafts: new Map(),
};

function stored(name, target = localStorage) {
  try { return JSON.parse(target.getItem('paperreading.' + name)); } catch { return null; }
}
function save(name, value, target = localStorage) {
  try { target.setItem('paperreading.' + name, JSON.stringify(value)); } catch {}
}
const prefs = { chat: stored('chat') || {}, summary: stored('summary') || {} };
for (const kind of ['screen', 'deep', 'insight', 'profile']) prefs[kind] = stored(kind) || structuredClone(prefs.summary);
const pendingSends = stored('pending-sends', sessionStorage) || {};
state.sessionMemory = new Map(stored('sessions', sessionStorage) || []);
const citationDrafts = new Map(stored('citation-drafts', sessionStorage) || []);
const savedView = stored('language-view', sessionStorage);
let restoredView = savedView?.hash === location.hash ? savedView : null;
let restoredDiscovery = restoredView?.discovery;
if (savedView) save('language-view', null, sessionStorage);
if (restoredView) {
  const { query, period, anchor, ascending, drafts } = restoredView;
  Object.assign(state, { query, period, anchor, ascending, drafts: new Map(drafts) });
}

async function api(path, { method = 'GET', data, signal } = {}) {
  const response = await fetch('/api' + path, {
    method, signal,
    headers: { 'Accept-Language': locale, ...(data ? { 'Content-Type': 'application/json' } : {}) },
    ...(data ? { body: JSON.stringify(data) } : {}),
  });
  const payload = await response.json();
  if (!response.ok) {
    const error = new Error(payload.error || t('common.requestFailed'));
    error.status = response.status;
    throw error;
  }
  return payload;
}
const post = (path, data = {}) => api(path, { method: 'POST', data });
const patch = (path, data) => api(path, { method: 'PATCH', data });

let toastTimer;
function toast(text, { error = false, action, label } = {}) {
  const element = byId('toast');
  clearTimeout(toastTimer);
  element.classList.toggle('toast-error', error);
  const actionButton = action ? button(label, null, () => { element.hidden = true; action(); }, { kind: 'toast-action' }) : null;
  element.replaceChildren(...[icon(error ? 'info' : 'check'), el('span', {}, text), actionButton,
    iconButton(t('common.closeNotification'), 'close', () => { element.hidden = true; }, { kind: 'small' })].filter(Boolean));
  element.hidden = false;
  toastTimer = setTimeout(() => { element.hidden = true; }, error ? 8500 : 5200);
}

function fail(error) { toast(error.message || t('common.actionFailed'), { error: true }); }
function today() { return dayKey(Date.now(), state.timezone); }
const formats = new Map();
function localDate(value, withTime = false) {
  const key = state.timezone + withTime;
  if (!formats.has(key)) formats.set(key, new Intl.DateTimeFormat(locale, {
    timeZone: state.timezone, dateStyle: 'medium', ...(withTime ? { timeStyle: 'short', hourCycle: 'h23' } : {}),
  }));
  return formats.get(key).format(new Date(value));
}

function openForm({ title, description, content, submitLabel, submit, wide = false }) {
  const dialog = byId('dialog');
  const problem = el('p', { class: 'form-error', role: 'alert', hidden: true });
  const cancel = button(t('common.cancel'), null, () => dialog.close(), { kind: 'quiet' });
  const submitButton = el('button', { type: 'submit', class: 'button primary' }, submitLabel);
  const close = iconButton(t('common.closeDialog'), 'close', () => dialog.close());
  const form = el('form', {},
    el('header', { class: 'dialog-head' }, el('div', {}, el('h2', { id: 'dialog-title' }, title),
      description ? el('p', {}, description) : null), close),
    el('div', { class: 'dialog-body' }, content),
    el('footer', { class: 'dialog-footer' }, problem, el('div', { class: 'dialog-actions' }, cancel, submitButton)));
  dialog.classList.toggle('dialog-wide', wide);
  dialog.setAttribute('aria-labelledby', 'dialog-title');
  dialog.replaceChildren(form);
  form.addEventListener('submit', async event => {
    event.preventDefault();
    problem.hidden = true;
    submitButton.disabled = cancel.disabled = close.disabled = true;
    dialog.dataset.busy = 'true';
    try {
      if (await submit() !== false) dialog.close();
    } catch (error) {
      problem.textContent = error.message || t('common.actionFailed');
      problem.hidden = false;
    } finally {
      submitButton.disabled = cancel.disabled = close.disabled = false;
      delete dialog.dataset.busy;
    }
  });
  if (!dialog.open) dialog.showModal();
  (form.querySelector('[autofocus]') || form.querySelector('input, textarea, select') || submitButton).focus();
  return { form, submitButton };
}

function currentFolder() { return state.folders.find(item => item.id === state.location); }
function locationName() { return currentFolder()?.name || (state.location === 'unfiled' ? t('library.unfiled') : t('library.all')); }
function locationHref() { return state.location === 'all' ? '#' : state.location === 'unfiled' ? '#unfiled' : '#folder/' + state.location; }
function reviewHref(tab = 'browse') {
  const scope = locationHref().slice(1);
  return '#cards' + (tab === 'browse' ? '' : '/' + tab) + (scope ? '/' + scope : '');
}
function libraryReturnHref() { return state.paperBackHref || (state.reviewTab ? reviewHref(state.reviewTab) : locationHref()); }
function navigate(href) {
  closeNav();
  if ((location.hash || '#') === href) route();
  else location.hash = href;
}

function folderPath(folder) {
  const path = [];
  const seen = new Set();
  while (folder && !seen.has(folder.id)) {
    seen.add(folder.id);
    path.unshift(folder.name);
    folder = state.folders.find(item => item.id === folder.parentId);
  }
  return path.join(' / ');
}

function folderSelect(value, rootLabel, { exclude } = {}) {
  const select = el('select', { class: 'control' }, rootLabel == null ? null : el('option', { value: '' }, rootLabel),
    state.folders.filter(folder => folder.id !== exclude)
      .sort((left, right) => folderPath(left).localeCompare(folderPath(right), locale))
      .map(folder => el('option', { value: folder.id }, folderPath(folder))));
  if ([...select.options].some(option => option.value === value)) select.value = value;
  return select;
}

function folderDialog(folder = null) {
  const name = el('input', { class: 'control', value: folder?.name || '', required: true, maxlength: 100, placeholder: t('folder.nameExample'), autofocus: true });
  const parent = folderSelect(currentFolder()?.id || '', t('folder.topLevel'));
  openForm({
    title: folder ? t('folder.rename') : t('folder.new'),
    content: [field(t('folder.name'), name), folder ? null : field(t('folder.parent'), parent)],
    submitLabel: folder ? t('common.save') : t('folder.create'),
    submit: async () => {
      const saved = folder ? await patch('/folders/' + folder.id, { name: name.value }) :
        await post('/folders', { name: name.value, parentId: parent.value || null });
      await loadLibrary();
      toast(folder ? t('folder.nameUpdated') : t('folder.created', { name: saved.name }));
      if (!folder) navigate('#folder/' + saved.id);
    },
  });
}

function renderSidebar() {
  byId('total-count').textContent = state.papers.length;
  byId('unfiled-count').textContent = state.papers.filter(paper => !paper.folders.length).length;
  renderChatCount();
  const focusedLocation = state.historyHref ? 'chats' : state.profileOpen ? 'profile' : state.discoveryOpen ? 'discovery' :
    state.boardOpen || state.synthesisId ? 'summaries' : state.location;
  document.querySelectorAll('[data-location]').forEach(item => {
    if (item.dataset.location === focusedLocation) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });
  const groups = Map.groupBy(state.folders, folder => folder.parentId);
  const branch = parent => (groups.get(parent) || []).map(folder => el('div', { class: 'folder-branch' },
    el('a', { class: 'nav-item', href: '#folder/' + folder.id,
      'aria-current': folder.id === focusedLocation ? 'page' : null, title: folderPath(folder) },
    icon('folder'), el('span', {}, folder.name), el('small', {}, folder.count)),
    groups.has(folder.id) ? el('div', { class: 'folder-level' }, branch(folder.id)) : null));
  byId('folder-tree').replaceChildren(...(state.folders.length ? branch(null) : [
    button(t('folder.add'), 'plus', () => folderDialog(), { kind: 'empty-folder' }),
  ]));
}

function breadcrumbs() {
  const target = byId('breadcrumbs');
  if (state.paperId) {
    const back = state.paperBackHref?.startsWith('#chats') ? t('history.back') : state.paperBackHref ? ({ '#summaries': t('board.back'), '#discovery': t('discovery.back') }[state.paperBackHref] || t('synthesis.back')) :
      state.reviewTab ? t('review.back') : t('library.back');
    target.replaceChildren(el('a', { href: libraryReturnHref(), class: 'crumb-back', 'aria-label': back, onclick: event => {
      event.preventDefault();
      navigate(libraryReturnHref());
    } }, icon('back'), el('span', {}, back)), el('span', { class: 'crumb-slash' }, '/'),
    el('span', { class: 'crumb-title', title: state.paper?.title || '' }, state.paper?.title || t('library.paper')));
  } else if (state.synthesisId) {
    target.replaceChildren(el('a', { class: 'crumb-back', href: '#summaries', 'aria-label': t('board.back') },
      icon('back'), el('span', {}, t('board.name'))), icon('chevron'),
    el('span', { class: 'crumb-title' }, t('synthesis.name')));
  } else if (state.boardOpen) {
    target.replaceChildren(el('span', { class: 'crumb-title' }, t('board.name')));
  } else if (state.historyHref) {
    target.replaceChildren(el('span', { class: 'crumb-title' }, t('history.title')));
  } else if (state.profileOpen) {
    target.replaceChildren(el('span', { class: 'crumb-title' }, t('profile.title')));
  } else if (state.discoveryOpen) {
    target.replaceChildren(el('span', { class: 'crumb-title' }, t('discovery.name')));
  } else {
    target.replaceChildren(el('span', { class: 'crumb-home' }, t('library.name')), icon('chevron'),
      el('span', { class: 'crumb-title' }, currentFolder() ? folderPath(currentFolder()) :
        state.reviewTab && state.location === 'all' ? t('review.name') : locationName()));
  }
}

function filteredPapers() {
  const scoped = state.papers.filter(paper => state.location === 'all' ||
    (state.location === 'unfiled' ? !paper.folders.length : paper.folders.includes(state.location)));
  const range = state.period === 'all' ? null : periodBounds(state.period, state.anchor || today());
  const query = state.query.trim().toLocaleLowerCase();
  let result = scoped.filter(paper => insidePeriod(paper.day, range) && (!query ||
    [paper.title, paper.doi, paper.sourceUrl, ...paper.authors.map(item => item.name)].join(' ').toLocaleLowerCase().includes(query)));
  if (state.ascending) result = result.toReversed();
  return { scoped, result };
}

function renderPeriods(scoped) {
  const date = today();
  byId('periods').replaceChildren(...periods.map(([key, text]) => {
    const range = key === 'all' ? null : periodBounds(key, date);
    const count = range ? scoped.filter(item => insidePeriod(item.day, range)).length : scoped.length;
    return el('button', {
      type: 'button', class: 'segment', 'aria-pressed': String(!state.anchor && state.period === key),
      onclick: () => setPeriod(key, null),
    }, text, el('small', {}, count));
  }));
  byId('date-label').textContent = state.anchor ? dateLabel(state.period, state.anchor, locale) : t('date.pick');
  byId('date-filter').classList.toggle('date-active', !!state.anchor);
}

function setPeriod(key, anchor) {
  state.period = key;
  state.anchor = anchor;
  state.selection.clear();
  renderLibrary();
}

function dateDialog() {
  const grain = el('select', { class: 'control' }, [['day', t('date.byDay')], ['week', t('date.byWeek')], ['month', t('date.byMonth')]].map(([value, name]) => el('option', { value }, name)));
  grain.value = state.period === 'all' ? 'day' : state.period;
  const date = el('input', { type: 'date', class: 'control', required: true, max: today(), value: state.anchor || today() });
  const hint = el('p', { class: 'field-hint' });
  const refreshHint = () => {
    hint.textContent = date.value ? t('date.addedWithin', { range: dateLabel(grain.value, date.value, locale) }) : '';
  };
  date.addEventListener('change', refreshHint);
  grain.addEventListener('change', refreshHint);
  refreshHint();
  openForm({
    title: t('date.browseByDate'),
    description: t('date.timezoneHint', { timezone: state.timezone }),
    content: [field(t('date.range'), grain), field(t('common.date'), date), hint],
    submitLabel: t('date.showPapers'),
    submit: () => setPeriod(grain.value, date.value),
  });
}

function statusBadge(paper) {
  if (pendingStatus(paper.summaryStatus)) {
    const running = paper.summaryStatus === 'running';
    const label = running ? t('board.generating') : t('board.queued');
    const fast = paper.summaryTier && paper.summaryTier !== 'default';
    return el('span', { class: 'badge pending', title: fast ? label + ' · Fast' : label },
      running ? el('span', { class: 'spinner' }) : icon('clock'), label, fast ? icon('bolt') : null);
  }
  if (paper.summaryId) return el('span', { class: 'badge ready' }, icon('check'), t('summary.generated'));
  if (paper.summaryStatus === 'failed') return el('span', { class: 'badge failed' }, icon('info'), t('summary.failed'));
  return el('span', { class: 'badge muted' }, el('span', { class: 'status-dot' }), t('summary.toSummarize'));
}

function sourceName(paper) {
  try {
    const host = new URL(paper.sourceUrl).hostname.replace(/^www\./, '');
    if (/(\.|^)arxiv\.org$/.test(host)) return 'arXiv';
    return {
      'openreview.net': 'OpenReview',
      'aclanthology.org': 'ACL Anthology',
      'proceedings.mlr.press': 'PMLR',
      'proceedings.iclr.cc': 'ICLR',
      'proceedings.colm.cc': 'COLM',
      'proceedings.neurips.cc': 'NeurIPS',
      'research.ibm.com': 'IBM Research',
      'doi.org': 'DOI',
    }[host] || host;
  } catch { return 'PDF'; }
}

function publicationTime(paper) {
  if (!paper.publishedAt) return el('span', { class: 'publication-date' }, t('reader.unknownPublication'));
  const key = sourceName(paper) === 'arXiv' ? 'reader.submittedOn' : 'reader.publishedOn';
  return el('time', { class: 'publication-date', datetime: paper.publishedAt },
    t(key, { date: publicationLabel(paper.publishedAt, locale) }));
}

function normalLink(name, symbol, href, kind = 'quiet') {
  return el('a', { class: 'button ' + kind, href, target: '_blank', rel: 'noreferrer' }, icon(symbol), name);
}

function renderSelection(papers) {
  const selected = papers.filter(paper => state.selection.has(paper.id));
  const ids = selected.map(paper => paper.id);
  const queued = selected.filter(paper => paper.summaryStatus === 'queued' && paper.summaryTier);
  const container = byId('selection-bar');
  if (!ids.length) { container.replaceChildren(); return; }
  container.replaceChildren(el('div', { class: 'selection-bar' },
    el('strong', {}, t('library.selected', { count: ids.length })),
    el('div', { class: 'selection-actions' },
      button(t('summary.summarize'), 'sparkle', () => summaryDialog(ids), { kind: 'accent' }),
      button(t('personal.title'), 'compass', () => insightDialog(ids), { kind: 'quiet' }),
      ids.length >= 2 ? button(t('synthesis.selected'), 'layers', () => synthesisDialog(ids), { kind: 'quiet' }) : null,
      queued.length ? button(t('summary.queueSpeed'), 'bolt', () => summarySpeedDialog(queued), { kind: 'quiet' }) : null,
      button(t('folder.copyTo'), 'copy', () => placeDialog('copy', ids), { kind: 'quiet' }),
      button(t('folder.moveTo'), 'move', () => placeDialog('move', ids), { kind: 'quiet' })),
    iconButton(t('common.clearSelection'), 'close', () => { state.selection.clear(); renderList(papers); }, { kind: 'small' })));
}

function renderList(papers) {
  renderSelection(papers);
  if (state.loading) {
    byId('paper-list').replaceChildren(el('div', { class: 'empty compact' }, el('span', { class: 'spinner' }), t('library.loading')));
    return;
  }
  if (!papers.length) {
    const filtered = state.period !== 'all' || !!state.query.trim();
    byId('paper-list').replaceChildren(!filtered && !state.papers.length && state.location === 'all' ? welcome() :
      el('div', { class: 'empty compact' }, el('div', { class: 'empty-icon' }, icon(filtered ? 'search' : 'inbox')),
        el('h2', {}, filtered ? t('library.noMatches') : t('library.noPapers')),
        filtered ? button(t('library.clearFilters'), null, () => {
          state.query = '';
          byId('search').value = '';
          setPeriod('all', null);
        }, { kind: 'quiet' }) : button(t('import.addPapers'), 'plus', importDialog, { kind: 'quiet' })));
    return;
  }
  const selectedCount = papers.filter(paper => state.selection.has(paper.id)).length;
  const checkAll = el('input', { type: 'checkbox', checked: selectedCount === papers.length,
    indeterminate: selectedCount > 0 && selectedCount < papers.length, 'aria-label': t('library.selectAll'),
    onchange: event => {
      for (const paper of papers) if (event.target.checked) state.selection.add(paper.id);
      else state.selection.delete(paper.id);
      renderList(papers);
      $('#paper-list thead input')?.focus();
    } });
  const rows = papers.map(paper => {
    const checked = state.selection.has(paper.id);
    const query = '#paper/' + paper.id;
    const authors = paper.authors.map(author => author.name);
    const subtitle = authors.length ? authors.slice(0, 3).join(t('common.listSeparator')) + (authors.length > 3 ? t('common.etAl') : '') : sourceName(paper);
    const link = safeURL(paper.sourceUrl);
    const menu = el('details', { class: 'row-menu' }, el('summary', { class: 'icon-button small', 'aria-label': t('library.paperActions'), title: t('library.paperActions') }, icon('more')));
    const action = (mode, label, symbol) => button(label, symbol, () => { menu.open = false; placeDialog(mode, [paper.id]); });
    menu.append(el('div', { class: 'row-popover' }, action('copy', t('folder.copyToFolder'), 'copy'),
      action('move', t('folder.moveToFolder'), 'move'), link ? normalLink(t('library.openSource'), 'external', link) : null));
    return el('tr', { class: checked ? 'selected' : '', 'data-paper': paper.id },
      el('td', { class: 'check-cell' }, el('input', { type: 'checkbox', checked, 'aria-label': t('library.selectPaper', { title: paper.title }),
        onchange: event => {
          if (event.target.checked) state.selection.add(paper.id);
          else state.selection.delete(paper.id);
          event.target.closest('tr').classList.toggle('selected', event.target.checked);
          const count = papers.filter(item => state.selection.has(item.id)).length;
          checkAll.checked = count === papers.length;
          checkAll.indeterminate = count > 0 && count < papers.length;
          renderSelection(papers);
        } })),
      el('td', { class: 'paper-cell' }, el('div', { class: 'paper-row-main' },
        el('span', { class: 'file-icon' }, icon('file')),
        el('div', { class: 'paper-row-text' },
          el('a', { href: query, class: 'paper-link', title: paper.title }, paper.title),
          el('div', { class: 'paper-subline' }, el('span', { title: authors.join(t('common.listSeparator')) }, subtitle),
            authors.length ? el('span', { class: 'source-name' }, sourceName(paper)) : null, chatBadge(paper))))),
      el('td', { class: 'date-cell' }, el('time', { datetime: paper.addedAt, title: localDate(paper.addedAt, true) }, localDate(paper.addedAt))),
      el('td', { class: 'status-cell' }, statusBadge(paper)),
      el('td', { class: 'more-cell' }, menu));
  });
  byId('paper-list').replaceChildren(el('div', { class: 'table-wrap' }, el('table', { class: 'paper-table' },
    el('thead', {}, el('tr', {}, el('th', { class: 'check-cell', scope: 'col' }, checkAll),
      el('th', { scope: 'col' }, t('library.paper')),
      el('th', { scope: 'col', class: 'date-cell', 'aria-sort': state.ascending ? 'ascending' : 'descending' }, t('library.added')),
      el('th', { scope: 'col', class: 'status-cell' }, t('summary.short')),
      el('th', { scope: 'col', class: 'more-cell' }, el('span', { class: 'sr-only' }, t('library.actions'))))),
    el('tbody', {}, rows))));
}

function renderLibrary() {
  if (state.paperId || state.historyHref || state.boardOpen || state.discoveryOpen || state.profileOpen || state.synthesisId) return;
  const { scoped, result } = filteredPapers();
  const inReview = !!state.reviewTab;
  const count = result.length !== scoped.length ? t('library.filteredCount', { visible: result.length, total: scoped.length }) :
    t('library.count', { count: scoped.length });
  byId('library-title').textContent = inReview ? t('review.name') : locationName();
  byId('library-count').textContent = state.loading ? t('library.loading') :
    (inReview && state.location !== 'all' ? locationName() + ' · ' : '') + count;
  const actions = currentFolder() ? [
    button(t('common.rename'), 'edit', () => folderDialog(currentFolder()), { kind: 'quiet' }),
    button(t('folder.newSubfolder'), 'plus', () => folderDialog(), { kind: 'quiet' }),
  ] : [];
  actions.push(el('a', { class: 'button quiet library-view-switch', href: inReview ? locationHref() : reviewHref() },
    icon(inReview ? 'layers' : 'card'), inReview ? t('library.listView') : t('review.name')));
  byId('folder-actions').replaceChildren(...actions);
  renderPeriods(scoped);
  const showReview = inReview && !state.libraryError;
  const library = byId('library-view');
  const libraryTools = byId('library-tools');
  const toolsHost = showReview ? paperReview.rail : library;
  if (libraryTools.parentElement !== toolsHost) {
    toolsHost.insertBefore(libraryTools, showReview ? null : byId('selection-bar'));
    byId('search').placeholder = t(showReview ? 'library.search' : 'library.searchPlaceholder');
  }
  library.classList.toggle('review-active', showReview);
  byId('review-view').hidden = !showReview;
  byId('selection-bar').hidden = inReview;
  byId('paper-list').hidden = showReview;
  if (showReview) {
    paperReview.render(result, state.reviewTab, state.loading);
  } else {
    paperReview.unmountCard();
    if (state.libraryError) byId('paper-list').replaceChildren(el('div', { class: 'empty compact' },
      el('h2', {}, t('library.loadFailed')), el('p', {}, state.libraryError.message),
      button(t('common.retry'), 'refresh', () => loadLibrary().catch(fail), { kind: 'quiet' })));
    else renderList(result);
  }
}

let libraryRequest;
async function loadLibrary() {
  if (libraryRequest) return libraryRequest;
  libraryRequest = api('/library').then(async snapshot => {
    state.loading = false;
    state.libraryError = null;
    state.timezone = snapshot.timezone;
    const changedProfile = state.profileKey !== snapshot.profileKey;
    state.profileKey = snapshot.profileKey;
    if (changedProfile && state.paper) renderPaperCard();
    if (changedProfile && state.reviewTab) paperReview.unmountCard();
    if (state.reviewTab === 'browse') await paperReview.refreshRanking();
    state.papers = snapshot.papers.map(paper => ({ ...paper, day: dayKey(paper.addedAt, snapshot.timezone) }));
    state.folders = snapshot.folders;
    renderSidebar();
    breadcrumbs();
    renderLibrary();
  }).finally(() => { libraryRequest = null; });
  return libraryRequest;
}

let pollingSummaries = false;
async function pollSummaries() {
  if (libraryRequest || pollingSummaries) return;
  const library = state.papers;
  const active = new Map(library.filter(paper => pendingStatus(paper.summaryStatus) || pendingStatus(paper.insightStatus)).map(paper => [paper.id, paper]));
  if ((pendingStatus(state.paper?.summaryStatus) || pendingStatus(state.paper?.insightStatus)) && !active.has(state.paperId)) active.set(state.paperId, null);
  if (!active.size) return;
  pollingSummaries = true;
  try {
    const updates = await post('/summaries/status', { ids: [...active.keys()] });
    if (library !== state.papers || libraryRequest) return;
    let changed = false;
    for (const row of updates) {
      const paper = active.get(row.id);
      const differs = item => item && (row.summaryStatus !== item.summaryStatus ||
        row.summaryId !== item.summaryId || row.summaryTier !== item.summaryTier ||
        row.insightStatus !== item.insightStatus || row.insightJobId !== item.insightJobId);
      if (row.id === state.paperId && differs(state.paper)) loadPaper(row.id).catch(() => {});
      if (!differs(paper)) continue;
      Object.assign(paper, row);
      changed = true;
      if (!state.reviewTab) $('#paper-list tr[data-paper="' + row.id + '"] .status-cell')?.replaceChildren(statusBadge(paper));
    }
    if (changed && !byId('library-view').hidden) {
      if (state.reviewTab) paperReview.render(filteredPapers().result, state.reviewTab, state.loading);
      else if (state.selection.size) renderSelection(filteredPapers().result);
    }
  } finally { pollingSummaries = false; }
}

async function savePaperReaction(id, reaction) {
  const saved = await patch('/papers/' + id + '/reaction', { reaction });
  await libraryRequest?.catch(() => {});
  const paper = state.papers.find(item => item.id === saved.id);
  if (paper) {
    if (paper.reaction !== saved.reaction) paper.preferenceNote = '';
    paper.reaction = saved.reaction;
  }
  // Keep the mix for this deck. Rebuilding after each swipe would always
  // start at the highest-weight category and starve the other two.
  if (state.paper?.id === saved.id) state.paper.reaction = saved.reaction;
}

function welcome() {
  const input = el('input', { type: 'text', required: true, 'aria-label': t('import.linkOrDOI'), placeholder: t('import.linkPlaceholder'), spellcheck: 'false', autocomplete: 'off' });
  const submit = el('button', { type: 'submit', class: 'button primary' }, t('import.add'), icon('arrow'));
  const form = el('form', { class: 'quick-import', onsubmit: async event => {
    event.preventDefault();
    if (submit.disabled) return;
    submit.disabled = true;
    submit.replaceChildren(el('span', { class: 'spinner' }), t('import.adding'));
    try {
      const result = await post('/papers/import', { link: input.value });
      await loadLibrary();
      importToast(result);
    } catch (error) {
      fail(error);
      submit.disabled = false;
      submit.replaceChildren(t('import.add'), icon('arrow'));
    }
  } }, el('label', { class: 'quick-link' }, icon('link'), input), submit);
  const sheet = el('div', { class: 'art-sheet' }, el('div', { class: 'art-top' }),
    el('div', { class: 'art-title' }), el('div', { class: 'art-title short' }),
    el('div', { class: 'art-author' }), el('div', { class: 'art-content' },
      el('div', { class: 'art-column' }), el('div', { class: 'art-column' })),
    el('div', { class: 'art-chart' }, el('i'), el('i'), el('i'), el('i'), el('i')));
  return el('div', { class: 'welcome' },
    el('div', { class: 'welcome-copy' }, el('span', { class: 'welcome-mark' }, icon('file')),
      el('h2', {}, t('import.firstPaper')), el('p', {}, t('import.downloadAndOrganize')), form,
      el('small', {}, t('import.supportedSources'))),
    el('div', { class: 'welcome-art', 'aria-hidden': 'true' }, el('div', { class: 'art-orbit' }), sheet,
      el('span', { class: 'art-tag' }, icon('plus'))));
}

function importToast({ paper, existing, similarId }) {
  const title = paper.title.length > 72 ? paper.title.slice(0, 69) + '…' : paper.title;
  toast(t(similarId ? 'import.similar' : existing ? 'import.existingPaper' : 'import.addedPaper', { title }), {
    label: t(similarId ? 'import.checkOther' : 'reader.openPaper'), action: () => navigate('#paper/' + (similarId || paper.id)),
  });
}

function importDialog() {
  const links = el('textarea', { class: 'control', rows: 4, required: true, spellcheck: 'false',
    'aria-label': t('import.linkOrDOI'), placeholder: 'https://aclanthology.org/…', autofocus: true });
  const folder = folderSelect(currentFolder()?.id || '', t('library.unfiled'));
  const progress = el('div', { class: 'import-progress', role: 'status' });
  openForm({
    title: t('import.addPapers'),
    description: t('import.multipleLinks'),
    content: [field(t('import.linkOrDOI'), links), field(t('import.folder'), folder), progress],
    submitLabel: t('import.download'),
    submit: async () => {
      const urls = [...new Set(links.value.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
      if (!urls.length) throw new Error(t('import.linkRequired'));
      const failures = [];
      const successes = [];
      for (const [index, link] of urls.entries()) {
        progress.replaceChildren(el('span', { class: 'spinner' }), t('import.progress', { current: index + 1, total: urls.length }));
        try { successes.push(await post('/papers/import', { link, folderId: folder.value || null })); }
        catch (error) { failures.push({ link, error: error.message }); }
      }
      await loadLibrary();
      if (failures.length) {
        links.value = failures.map(item => item.link).join('\n');
        progress.replaceChildren(el('p', {}, t('import.partial', { count: successes.length })),
          el('ul', {}, failures.map(item => el('li', {}, el('strong', {}, item.link), el('span', {}, item.error)))));
        return false;
      }
      if (successes.length === 1) importToast(successes[0]);
      else {
        const existing = successes.filter(result => result.existing).length;
        const similar = successes.filter(result => result.similarId).length;
        toast([t('import.newPapers', { count: successes.length - existing }),
          similar ? t('import.similarCount', { count: similar }) : '',
          existing ? t('import.existingPapers', { count: existing }) : ''].filter(Boolean).join(' · '));
      }
      return true;
    },
  });
}

function placeDialog(mode, ids) {
  const move = mode === 'move';
  const fromUnfiled = state.location === 'unfiled';
  const requiresFolder = !move || fromUnfiled;
  const from = currentFolder()?.id;
  if (requiresFolder && !state.folders.some(folder => folder.id !== from)) {
    toast(t('folder.createFirst'), { label: t('folder.new'), action: () => folderDialog() });
    return;
  }
  const folder = folderSelect('', requiresFolder ? t('folder.choose') :
    (state.location === 'all' ? t('library.unfiled') : t('folder.removeFromCurrent')), { exclude: from });
  const description = move && state.location === 'all' ?
    t('folder.replacePlacement') : null;
  openForm({
    title: t(move ? 'folder.moveTitle' : 'folder.copyTitle', { count: ids.length }), description,
    content: field(t('folder.target'), folder),
    submitLabel: t(move ? 'folder.movePapers' : 'folder.copyPapers'),
    submit: async () => {
      if (requiresFolder && !folder.value) throw new Error(t('folder.chooseTarget'));
      await post('/papers/place', { ids, mode, folderId: folder.value || null, source: state.location });
      state.selection.clear();
      await loadLibrary();
      if (state.paperId) await loadPaper(state.paperId);
      toast(t(move ? 'folder.moved' : 'folder.copied', { count: ids.length }));
    },
  });
}

function chosenModel(kind) {
  const current = prefs[kind].model;
  return current ? state.catalog.models.find(model => model.id === current) :
    state.catalog.models.find(model => model.default) || state.catalog.models[0];
}

function modelAvailable(kind) {
  return !!chosenModel(kind) && !state.catalog.error && !['signed-out', 'loading'].includes(state.catalog.auth);
}

const providerNames = { codex: 'Codex', claude: 'Claude Code', openai: t('model.openaiCompatible'), anthropic: 'Claude API' };
const providerPrefix = /^(openai|anthropic|claude):/;

function modelName(id) { return state.catalog.models.find(model => model.id === id)?.name || id?.replace(providerPrefix, ''); }

const effortNames = {
  none: t('model.effortOff'), minimal: t('model.effortMinimal'), low: t('model.effortLow'), medium: t('model.effortMedium'), high: t('model.effortHigh'),
  xhigh: t('model.effortXHigh'), max: t('model.effortMax'), ultra: 'Ultra', ultracode: 'Ultracode',
};

function effortName(value) {
  return Object.hasOwn(effortNames, value) ? effortNames[value] : value;
}

function chosenEffort(kind, model) {
  const saved = prefs[kind].efforts?.[model?.id];
  const fallback = model?.defaultReasoningEffort;
  const efforts = model?.supportedReasoningEfforts ?? [];
  if (efforts.some(option => option.reasoningEffort === saved)) return saved;
  return efforts.some(option => option.reasoningEffort === fallback) ? fallback : null;
}

function generationSettings(kind) {
  const model = chosenModel(kind);
  return { model: model?.id, fast: !!(prefs[kind].fast && model?.fastTier), effort: chosenEffort(kind, model) };
}

function catalogProblem() {
  if (state.catalog.auth === 'loading') return t('model.syncing');
  if (state.catalog.error) return state.catalog.error;
  if (state.catalog.auth === 'signed-out') return t('model.signInInstructions');
  if (!state.catalog.models.length) return t('model.empty');
  return t('model.unavailable');
}

function renderPicker(target, kind) {
  target.dataset.kind = kind;
  const choice = chosenModel(kind);
  const isChat = kind === 'chat';
  const select = el('select', { class: 'model-select control', 'aria-label': isChat ? t('model.chat') : t('model.summary') },
    !choice ? el('option', { value: '', disabled: true }, state.catalog.models.length ? t('model.pleaseSelect') : t('model.waitingForSync')) : null,
    state.catalog.models.map(model => el('option', { value: model.id }, model.name)));
  select.value = choice?.id || '';
  select.disabled = !state.catalog.models.length;
  const efforts = choice?.supportedReasoningEfforts ?? [];
  const hasDefault = efforts.some(option => option.reasoningEffort === choice?.defaultReasoningEffort);
  const effort = el('select', { class: 'effort-select control', 'aria-label': t('model.reasoning'), title: t('model.reasoning'),
    disabled: !efforts.length },
    hasDefault ? null : el('option', { value: '' }, isChat ? t('model.effortDefault') : t('model.default')),
    efforts.map(({ reasoningEffort }) => {
      const label = effortName(reasoningEffort);
      return el('option', { value: reasoningEffort }, isChat ? t('model.effortDisplay', { level: label }) :
        reasoningEffort === choice.defaultReasoningEffort ? t('model.withDefault', { level: label }) : label);
    }));
  effort.value = chosenEffort(kind, choice) ?? '';
  effort.addEventListener('change', () => {
    prefs[kind].efforts = { ...prefs[kind].efforts, [choice.id]: effort.value };
    save(kind, prefs[kind]);
  });
  const fastOn = !!prefs[kind].fast && !!choice?.fastTier;
  const fast = el('button', { type: 'button', class: 'fast-toggle', disabled: !choice?.fastTier,
    'aria-label': isChat ? t('model.chatFast') : t('model.summaryFast'), 'aria-pressed': String(fastOn),
    title: choice?.fastTier ? t('model.toggleFast') : t('model.noFast'),
    onclick: () => {
      prefs[kind].fast = !fastOn;
      save(kind, prefs[kind]);
      renderPicker(target, kind);
      target.querySelector('button').focus();
    } }, icon('bolt'), 'Fast');
  select.addEventListener('change', () => {
    prefs[kind].model = select.value;
    save(kind, prefs[kind]);
    renderPicker(target, kind);
    target.querySelector('select').focus();
    updateComposer();
  });
  target.classList.add('model-picker');
  if (isChat) target.replaceChildren(select, effort, fast);
  else target.replaceChildren(el('div', { class: 'picker-model-row' }, select, fast), field(t('model.reasoning'), effort));
}

let modelRequest;
async function syncModels(force = false) {
  if (modelRequest) return modelRequest;
  const sync = byId('sync-models');
  sync.classList.add('spinning');
  sync.disabled = true;
  modelRequest = api('/models' + (force ? '?refresh=1' : '')).then(catalog => {
    state.catalog = catalog;
  }).catch(error => {
    state.catalog = { ...state.catalog, error: error.message };
  }).finally(() => {
    const { auth, error, syncedAt, models, provider } = state.catalog;
    byId('connection-provider').textContent = providerNames[provider] || t('model.service');
    const status = byId('connection-status');
    status.textContent = error ? (models.length ? t('model.cachedList') : t('model.connectionUnavailable')) :
      auth === 'signed-out' ? t('model.signIn') : auth === 'chatgpt' ? t('model.chatgptConnected') :
        auth === 'configured' ? t('model.configured') : auth === 'available' ? t('model.cliAvailable') : t('model.connected');
    status.title = error || (syncedAt ? t('model.syncDetail', { count: models.length, time: localDate(syncedAt, true) }) : '');
    byId('sidebar').classList.toggle('connected', !error && auth !== 'signed-out');
    sync.disabled = false;
    sync.classList.remove('spinning');
    renderPicker(byId('chat-model'), 'chat');
    const summaryPicker = byId('summary-model');
    if (summaryPicker) renderPicker(summaryPicker, summaryPicker.dataset.kind || 'summary');
    discoveryView?.setCatalog(state.catalog);
    updateComposer();
    modelRequest = null;
    if (force) toast(error || t('model.synced', { count: models.length }), { error: !!error });
  });
  return modelRequest;
}

function summaryDialog(ids, previous = null) {
  const papers = ids.map(id => state.papers.find(paper => paper.id === id) || state.paper).filter(Boolean);
  const cached = papers.filter(paper => !!paper.summaryId).length;
  const pending = papers.filter(paper => pendingStatus(paper.summaryStatus)).length;
  const ready = papers.filter(paper => !paper.summaryId && !pendingStatus(paper.summaryStatus)).length;
  const text = previous ? t('summary.replacementHint') :
    [ready ? t('summary.readyCount', { count: ready }) : '', cached ? t('summary.cachedCount', { count: cached }) : '',
      pending ? t('summary.processingCount', { count: pending }) : ''].filter(Boolean).join(' · ');
  const picker = el('div', { id: 'summary-model' });
  const confirm = el('input', { type: 'checkbox', required: true });
  const comment = el('textarea', { class: 'control', rows: 3, maxlength: 4000, placeholder: t('summary.commentPlaceholder') });
  const needsModel = previous || ready;
  const profileKey = state.profileKey;
  const modelBox = el('div', { class: 'field', hidden: !needsModel }, el('span', {}, t('model.summary')), picker);
  const insights = el('input', { type: 'checkbox', onchange: () => { modelBox.hidden = !needsModel && !insights.checked; } });
  const fields = [
    modelBox,
    profileKey ? el('label', { class: 'confirm-line' }, insights, el('span', {}, t('personal.withSummary'))) : null,
    previous ? field(t('summary.rerunCommentOptional'), comment) : null,
    previous ? el('label', { class: 'confirm-line' }, confirm, el('span', {}, t('summary.confirmReplacement'))) : null,
  ];
  openForm({
    title: previous ? t('summary.generateAgain') : ids.length > 1 ? t('summary.generateBatch') : t('summary.generatePaper'),
    description: text,
    content: fields,
    submitLabel: previous ? t('summary.confirmRegenerate') : ready ? t('summary.start') : t('common.confirm'),
    submit: async () => {
      if ((needsModel || insights.checked) && !modelAvailable('summary')) throw new Error(catalogProblem());
      const data = { ids, ...generationSettings('summary'), profileKey: insights.checked ? profileKey : undefined };
      if (previous) data.regenerate = { summaryId: previous, confirmed: confirm.checked, comment: comment.value };
      const results = await post('/summaries', data);
      const amount = results.filter(result => result.state === 'queued').length;
      for (const row of results) {
        const paper = state.papers.find(item => item.id === row.id);
        if (paper && row.state === 'queued') paper.summaryStatus = 'queued';
      }
      state.selection.clear();
      await loadLibrary();
      if (state.paperId) await loadPaper(state.paperId);
      const reused = results.filter(row => row.state === 'cached').length;
      const counts = [amount ? t('summary.enqueuedCount', { count: amount }) : '',
        reused ? t('summary.cachedCount', { count: reused }) : '',
        !amount && results.some(row => row.state === 'pending') ? t('summary.generatingNotice') : ''].filter(Boolean);
      if (insights.checked) {
        const queued = results.filter(row => row.insight?.state === 'queued').length;
        counts.push(t('personal.title') + ' · ' + t('personal.queued', { queued, reused: results.length - queued }));
      }
      toast(counts.join(' · ') || t('summary.processed'));
    },
  });
  if (needsModel || profileKey) renderPicker(picker, 'summary');
}

function reasonDialog(paper) {
  const input = el('textarea', { class: 'control', rows: 4, maxlength: 600, value: paper.preferenceNote || '',
    placeholder: t('rec.reasonHint') });
  openForm({ title: t(paper.reaction === 'like' ? 'rec.likeReason' : 'rec.dislikeReason'), description: paper.title,
    content: field(t('rec.reason'), input), submitLabel: t('common.save'), submit: async () => {
      await patch('/papers/' + paper.id + '/reaction', { reaction: paper.reaction, note: input.value });
      await loadLibrary();
    } });
}

function personalDialog({ kind, title, description, label, content, submit }) {
  const picker = el('div', { id: 'summary-model' });
  openForm({ title, description, submitLabel: label,
    content: [el('div', { class: 'field' }, el('span', {}, t('model.summary')), picker), content],
    submit: async () => {
      if (!modelAvailable(kind)) throw new Error(catalogProblem());
      await submit(generationSettings(kind));
    } });
  renderPicker(picker, kind);
}

function insightDialog(ids, previous = null) {
  const profileKey = previous?.profileKey || state.profileKey;
  if (!profileKey) { navigate('#profile'); toast(t('personal.setupHint')); return; }
  const comment = el('textarea', { class: 'control', rows: 3, maxlength: 4000, placeholder: t('summary.commentPlaceholder') });
  personalDialog({
    kind: 'insight', title: t(previous ? 'personal.regenerate' : 'personal.title'),
    description: t(previous ? 'personal.rerunHint' : 'personal.batchHint', { count: ids.length }),
    label: t(previous ? 'board.confirmRerun' : 'personal.submit'),
    content: [previous ? field(t('summary.rerunCommentOptional'), comment) : null,
      el('p', { class: 'field-hint' }, t('personal.version', { key: profileKey.slice(0, 6) }))],
    submit: async settings => {
      const jobs = previous ? [await post('/summary-jobs/' + previous.result.id + '/rerun',
        { confirmed: true, resultId: previous.result.id, comment: comment.value, ...settings })] :
        await post('/insights', { ids, profileKey, ...settings });
      const queued = jobs.filter(item => item.state === 'queued').length;
      state.selection.clear();
      await loadLibrary();
      if (state.paperId) await loadPaper(state.paperId);
      toast(t('personal.queued', { queued, reused: jobs.length - queued }));
    },
  });
}

function draftDialog() {
  const includeNotes = el('input', { type: 'checkbox' });
  personalDialog({ kind: 'profile', title: t('profile.refine'), description: t('profile.draftHint'), label: t('profile.generate'),
    content: el('label', { class: 'confirm-line' }, includeNotes, el('span', {}, t('profile.includeNotes'))),
    submit: async settings => {
      const result = await post('/profile/draft', { includeNotes: includeNotes.checked, ...settings });
      profileView.setDraft(await api('/syntheses/' + result.id));
      toast(t(result.state === 'cached' ? 'profile.reused' : 'profile.submitted'));
    } });
}

const profileView = new ProfileView(byId('profile-view'), {
  api, patch, toast, fail, draft: draftDialog, date: localDate, restored: restoredView?.profile,
  saved: async () => {
    await loadLibrary();
    toast(t('profile.saved'));
  },
});

function synthesisDialog(ids, screen = null) {
  const profileKey = state.profileKey;
  const personalized = el('input', { type: 'checkbox' });
  if (ids.length > 80) { toast(t('synthesis.selectCount'), { error: true }); return; }
  const focus = el('textarea', { class: 'control', rows: 2, maxlength: 1000, placeholder: t('synthesis.focusExample') });
  const picker = el('div', { id: 'summary-model' });
  let mode = screen ? 'deep' : 'screen';
  const kind = () => mode === 'overview' ? 'summary' : mode;
  const submitText = () => t(mode === 'screen' ? 'synthesis.screenAction' : screen ? 'synthesis.deepAction' : 'synthesis.generateOrOpen');
  const method = screen ? null : el('div', { class: 'synthesis-methods' }, ['screen', 'overview'].map(value =>
    el('label', {}, el('input', { type: 'radio', name: 'method', checked: value === mode, value, onchange: () => {
      mode = value;
      submitButton.textContent = submitText();
      renderPicker(picker, kind());
    } }), el('span', {}, el('strong', {}, t('synthesis.' + value + 'Title')), el('small', {}, t('synthesis.' + value + 'Hint'))))));
  const { submitButton } = openForm({
    title: t(screen ? 'synthesis.deepTitle' : 'synthesis.selected'),
    description: t(screen ? 'synthesis.deepCost' : 'synthesis.selectionHint', { count: ids.length }),
    content: [method, screen ? el('p', { class: 'field-hint' }, screen.focus || t('synthesis.commonTopic')) : field(t('synthesis.focus'), focus),
      !screen && profileKey ? el('label', { class: 'confirm-line' }, personalized, el('span', {}, t('personal.synthesis'))) : null,
      screen?.profile ? el('p', { class: 'field-hint' }, t('personal.snapshot')) : null,
      el('div', { class: 'field' }, el('span', {}, t('model.synthesis')), picker)],
    submitLabel: submitText(),
    submit: async () => {
      const group = await post('/syntheses', { ids, mode, focus: focus.value, profileKey: personalized.checked ? profileKey : undefined,
        screenId: screen?.id, screenResultId: screen?.result.id, ...generationSettings(kind()) });
      if (group.state === 'cached') toast(t('synthesis.openedCache'));
      else if (group.state === 'queued') toast(t('synthesis.submitted'));
      navigate('#synthesis/' + group.id);
    },
  });
  renderPicker(picker, kind());
}

let summaryBoard;
let synthesisRequest;
let synthesisSnapshot;
let discoveryView;

async function refreshDiscoveryView() {
  if (!state.discoveryOpen && !discoveryView?.active) return;
  if (!discoveryView) {
    const { DailyDiscoveryView } = await import('./daily-discovery.js');
    discoveryView ||= new DailyDiscoveryView(byId('discovery-view'), {
      api, modelName, effortName, openForm, notify: toast, onError: fail, catalogProblem, syncModels: () => syncModels(true),
      restored: restoredDiscovery,
      onStarted: () => toast(t('discovery.started')),
      onSnapshot: snapshot => { if (snapshot.ratings.total !== state.papers.length) loadLibrary().catch(() => {}); },
    });
    restoredDiscovery = null;
    discoveryView.setCatalog(state.catalog);
  }
  return discoveryView.refresh();
}

async function refreshGenerationView() {
  if (!state.boardOpen && !state.synthesisId) return;
  const ui = await import('./summary-board.js');
  const options = { date: localDate, modelName, effortName, api, retry: retrySummaryTask, rerun: rerunSummaryTask,
    deep: synthesisDialog, loadSelection: id => stored('screen-' + id, sessionStorage),
    saveSelection: (id, ids) => save('screen-' + id, ids, sessionStorage),
    copy: text => navigator.clipboard.writeText(text).then(() => toast(t('synthesis.copiedDraft'))).catch(fail) };
  if (state.boardOpen) {
    summaryBoard ||= new ui.SummaryBoard(byId('summary-board-view'), options);
    await summaryBoard.refresh();
    return;
  }
  const id = state.synthesisId;
  if (!id || synthesisRequest?.id === id) return;
  const target = byId('synthesis-view');
  if (synthesisSnapshot?.id !== id) target.replaceChildren(el('div', { class: 'empty compact' },
    el('span', { class: 'spinner' }), t('synthesis.loading')));
  const task = { id };
  synthesisRequest = task;
  try {
    const group = await api('/syntheses/' + id);
    if (state.synthesisId !== id || synthesisRequest !== task) return;
    if (group.mode === 'insight') return navigate('#paper/' + group.papers[0].id);
    if (group.mode === 'profile') return navigate('#profile/' + id);
    if (JSON.stringify(synthesisSnapshot) !== JSON.stringify(group)) ui.renderSynthesis(target, group, options);
    synthesisSnapshot = group;
  } catch (error) {
    if (state.synthesisId !== id || synthesisSnapshot?.id === id) return;
    target.replaceChildren(el('div', { class: 'empty compact' }, el('h2', {}, t('synthesis.loadFailed')), el('p', {}, error.message),
      button(t('common.retry'), 'refresh', () => refreshGenerationView().catch(fail), { kind: 'quiet' })));
  } finally {
    if (synthesisRequest === task) synthesisRequest = null;
  }
}

async function retrySummaryTask(task) {
  try {
    const result = await post('/summary-jobs/' + task.id + '/retry');
    toast(result.state === 'queued' ? t('board.retryQueued') : t('board.taskBusy'));
    await Promise.all([loadLibrary(), summaryBoard?.refresh(true)]);
  } catch (error) { fail(error); }
}

function rerunSummaryTask(task) {
  const comment = el('textarea', { class: 'control', rows: 4, maxlength: 4000, placeholder: t('summary.commentPlaceholder') });
  const reuse = el('input', { type: 'checkbox', checked: true });
  const picker = el('div', { id: 'summary-model' });
  const models = el('div', { class: 'field', hidden: true }, el('span', {}, t('model.summary')), picker);
  reuse.addEventListener('change', () => { models.hidden = reuse.checked; });
  openForm({
    title: t('board.rerunTitle'),
    description: task.title + (task.profileKey ? ' · ' + t('personal.version', { key: task.profileKey.slice(0, 6) }) : ''),
    content: [field(t('summary.rerunCommentOptional'), comment),
      el('label', { class: 'confirm-line' }, reuse, el('span', {}, t('board.reuseSettings'))), models],
    submitLabel: t('board.confirmRerun'),
    submit: async () => {
      if (!reuse.checked && !modelAvailable('summary')) throw new Error(catalogProblem());
      const result = await post('/summary-jobs/' + task.id + '/rerun', { confirmed: true, resultId: task.resultId,
        comment: comment.value, ...(reuse.checked ? {} : generationSettings('summary')) });
      toast(result.state === 'queued' ? t('board.rerunQueued') : t('board.taskBusy'));
      await Promise.all([loadLibrary(), summaryBoard?.refresh(true)]);
    },
  });
  renderPicker(picker, 'summary');
}

function summarySpeedDialog(papers) {
  const speeds = new Set(papers.map(paper => paper.summaryTier === 'default' ? 'standard' : 'fast'));
  const select = el('select', { class: 'control', required: true },
    el('option', { value: '', disabled: true }, t('summary.pickSpeed')),
    el('option', { value: 'standard' }, t('common.standard')), el('option', { value: 'fast' }, 'Fast'));
  select.value = speeds.size === 1 ? [...speeds][0] : '';
  openForm({
    title: t('summary.setQueueSpeed'),
    description: t('summary.queueSpeedHint'),
    content: field(t('summary.speed'), select),
    submitLabel: t('common.apply'),
    submit: async () => {
      const fast = select.value === 'fast';
      const { changed, already, skipped, unsupported } = await patch('/summaries/speed', { ids: papers.map(paper => paper.id), fast });
      await loadLibrary();
      if (state.paperId) await loadPaper(state.paperId);
      const name = fast ? 'Fast' : t('common.standard');
      const result = [
        changed ? t('summary.speedChanged', { count: changed, speed: name }) : '',
        already ? t('summary.speedAlready', { count: already, speed: name }) : '',
        skipped ? t('summary.speedSkipped', { count: skipped }) : '',
        unsupported ? t('summary.speedUnsupported', { count: unsupported }) : '',
      ].filter(Boolean);
      toast(result.join(' · '));
    },
  });
}

function splitUnits(value) { return value.split(/[\n;；]/).map(item => item.trim()).filter(Boolean); }

function editPaperDialog(paper) {
  const title = el('input', { class: 'control', value: paper.title, required: true, maxlength: 600 });
  const publishedAt = el('input', { class: 'control', value: paper.publishedAt || '', maxlength: 10, placeholder: 'YYYY-MM-DD' });
  const rows = [];
  const authors = el('div', { class: 'authors-editor' });
  function addAuthor(author = { name: '', affiliations: [] }, focus = false) {
    const name = el('input', { class: 'control', placeholder: t('reader.authorName'), 'aria-label': t('reader.authorName'), value: author.name, maxlength: 120 });
    const units = el('input', { class: 'control', placeholder: t('reader.affiliationHint'), 'aria-label': t('reader.affiliation'), value: author.affiliations.join('；') });
    const model = { name, units };
    const row = el('div', { class: 'author-editor-row' }, name, units, iconButton(t('reader.removeAuthor'), 'remove', () => {
      rows.splice(rows.indexOf(model), 1);
      row.remove();
    }));
    rows.push(model);
    authors.append(row);
    if (focus) name.focus();
  }
  paper.authors.forEach(author => addAuthor(author));
  if (!paper.authors.length) addAuthor();
  const affiliations = el('textarea', { class: 'control', rows: 2, value: paper.affiliations.join('\n'), placeholder: t('reader.oneAffiliationPerLine') });
  const abstract = el('textarea', { class: 'control', rows: 6, value: paper.abstract, maxlength: 25000 });
  openForm({
    title: t('reader.editCard'), wide: true,
    content: [
      field(t('common.title'), title),
      field(t(sourceName(paper) === 'arXiv' ? 'reader.submissionDate' : 'reader.publicationDate'), publishedAt, t('reader.publicationHint')),
      el('div', { class: 'field' }, el('div', { class: 'field-head' }, el('span', {}, t('reader.authorAndAffiliation')),
        button(t('reader.addAuthor'), 'plus', () => addAuthor(undefined, true), { kind: 'quiet' })), authors),
      field(t('reader.unlinkedAffiliations'), affiliations), field(t('reader.abstract'), abstract),
    ],
    submitLabel: t('reader.saveCard'),
    submit: async () => {
      const saved = await patch('/papers/' + paper.id, { title: title.value, abstract: abstract.value, publishedAt: publishedAt.value.trim(),
        affiliations: splitUnits(affiliations.value), authors: rows.map(row => ({ name: row.name.value, affiliations: splitUnits(row.units.value) })) });
      if (state.paperId === paper.id) {
        state.paper = saved;
        breadcrumbs();
        renderPaperCard();
      }
      await loadLibrary();
      toast(t('reader.cardSaved'));
    },
  });
}

function pdfHref(paperId = state.paperId) { return '/api/papers/' + paperId + '/pdf'; }

let pdfHandle;
let pdfLoading;
let pdfJump;

function showPdf(page = null, citation = null) {
  if (!state.paper) return;
  state.readerTab = 'pdf';
  if (page) {
    state.pdfPage = page;
    pdfJump = [page, citation];
  }
  renderReaderTabs();
}

function editPdfNote(citation, commit) {
  const note = el('textarea', { class: 'control', rows: 4, maxlength: 4000, value: citation.note,
    placeholder: t('pdf.notePlaceholder'), autofocus: true });
  openForm({
    title: citation.id ? t('pdf.editNote') : t('pdf.addNote'),
    description: t('pdf.pagesLabel', { page: citationPages(citation) }),
    content: [el('blockquote', { class: 'citation-preview' }, citation.quote), field(t('pdf.note'), note)],
    submitLabel: t('common.save'),
    submit: () => commit(note.value),
  });
}

function closePdfReader() {
  pdfHandle?.dispose?.();
  pdfHandle = pdfLoading = pdfJump = null;
  byId('pdf-pane').replaceChildren();
}

function renderPdfPane(paper) {
  if (pdfHandle) {
    if (pdfJump) { pdfHandle.goTo(...pdfJump); pdfJump = null; }
    return;
  }
  if (pdfLoading) return;
  const pane = byId('pdf-pane');
  const host = el('div', { class: 'pdf-mount' }, el('div', { class: 'empty compact' },
    el('span', { class: 'spinner' }), t('reader.loadingPDF')));
  pane.replaceChildren(host);
  pdfLoading = host;
  const url = pdfHref(paper.id);
  import('/pdf-reader.js').then(module => {
    if (pdfLoading !== host) return null;
    return module.mountPdfReader(host, { url, paperId: paper.id, api, onQuote: addCitation, editNote: editPdfNote,
      confirmDelete: submit => openForm({ title: t('pdf.confirmDelete'), submitLabel: t('common.delete'), submit }),
      onError: fail, onSaved: toast, onPage: number => {
        if (state.paperId !== paper.id) return;
        state.pdfPage = number;
        const link = $('#reader-actions .pdf-external');
        if (link) link.href = url + '#page=' + number;
      } });
  }).then(reader => {
    if (pdfLoading !== host) { reader?.dispose(); return; }
    pdfLoading = null;
    if (!reader) return;
    pdfHandle = reader;
    renderPdfPane(paper);
  }).catch(() => {
    if (pdfLoading !== host) return;
    pdfLoading = null;
    const frame = el('iframe', { src: url, title: paper.title + ' · ' + t('reader.publishedPdf') });
    host.replaceChildren(frame);
    pdfHandle = { goTo: page => { frame.src = url + '#page=' + page; } };
    renderPdfPane(paper);
  });
}

function renderReaderTabs() {
  const isPdf = state.readerTab === 'pdf';
  byId('reader-tabs').replaceChildren(
    el('button', { type: 'button', class: 'reader-tab', 'aria-pressed': String(!isPdf), onclick: () => {
      state.readerTab = 'card';
      renderReaderTabs();
    } }, icon('card'), t('reader.card')),
    el('button', { type: 'button', class: 'reader-tab', 'aria-pressed': String(isPdf), onclick: () => showPdf() }, icon('file'), t('reader.publishedPdf')));
  const paper = state.paper;
  const actions = [
    paper && isPdf ? normalLink(t('reader.openWindow'), 'external', pdfHref() + (state.pdfPage ? '#page=' + state.pdfPage : ''), 'quiet pdf-external') : null,
    paper ? el('a', { class: 'icon-button download-link', href: pdfHref() + '?download=1', title: t('reader.downloadPdf'), 'aria-label': t('reader.downloadPdf') }, icon('download')) : null,
    el('button', { type: 'button', class: 'button chat-toggle', 'aria-pressed': String(state.chatOpen),
      'aria-controls': 'chat-panel', 'aria-label': t('chat.name'),
      onclick: () => toggleChat(!state.chatOpen) }, icon('bubble'), el('span', {}, t('chat.name'))),
  ];
  byId('reader-actions').replaceChildren(...actions.filter(Boolean));
  const card = byId('paper-card');
  const pane = byId('pdf-pane');
  card.hidden = isPdf;
  pane.hidden = !isPdf;
  byId('reading-scroll').classList.toggle('pdf-active', isPdf);
  if (paper && isPdf) renderPdfPane(paper);
}

function summaryPanel(paper) {
  const head = el('div', { class: 'card-section-head' },
    el('div', { class: 'summary-heading' }, el('div', { class: 'summary-mark' }, icon('sparkle')), el('h2', {}, t('summary.title'))));
  const children = [];
  if (paper.summary) {
    const summary = paper.summary;
    head.append(button(t('summary.regenerate'), 'refresh', () => summaryDialog([paper.id], summary.id),
      { kind: 'quiet', disabled: pendingStatus(paper.summaryStatus) }));
    children.push(el('div', { class: 'summary-info' },
      el('span', {}, modelName(summary.model)),
      summary.effort ? el('span', {}, t('model.effortDisplay', { level: effortName(summary.effort) })) : null,
      summary.tier !== 'default' ? el('span', {}, 'Fast') : null,
      el('time', { datetime: summary.createdAt }, localDate(summary.createdAt, true))));
    for (const key of ['scientificQuestion', 'approach', 'experiments', 'limitations']) {
      if (summary[key]) children.push(el('section', { class: 'summary-section' },
        el('h3', {}, t('summary.' + (key === 'scientificQuestion' ? 'question' : key))), readable(summary[key], showPdf)));
    }
  }
  if (pendingStatus(paper.summaryStatus)) {
    const fast = paper.summaryTier && paper.summaryTier !== 'default' ? ' · Fast' : '';
    children.unshift(el('p', { class: 'pending-line', role: 'status' }, el('span', { class: 'spinner' }),
      (paper.summaryStatus === 'queued' ? t('summary.waiting') : t('summary.generating')) + fast));
    if (paper.summaryStatus === 'queued' && paper.summaryTier) {
      head.append(button(t('summary.queueSpeed'), 'bolt', () => summarySpeedDialog([paper]), { kind: 'quiet' }));
    }
  } else if (!paper.summary) {
    children.push(el('div', { class: 'summary-placeholder' },
      el('p', {}, t('summary.about')),
      button(paper.summaryStatus === 'failed' ? t('summary.retry') : t('summary.summarize'), 'sparkle', () => summaryDialog([paper.id]), { kind: 'accent' })));
  }
  if (paper.summaryError && !pendingStatus(paper.summaryStatus)) children.push(el('p', { class: 'inline-error', role: 'status' }, paper.summaryError));
  return el('section', { class: 'summary-card' }, head, children);
}

function renderPaperCard() {
  const target = byId('paper-card');
  const paper = state.paper;
  if (!paper) {
    target.replaceChildren(el('div', { class: 'empty compact' }, el('span', { class: 'spinner' }), t('reader.loading')));
    return;
  }
  const source = safeURL(paper.sourceUrl);
  const authorDetails = paper.authors.some(author => author.affiliations.length);
  const authors = paper.authors.length ? (authorDetails ?
    el('dl', { class: 'author-grid' }, paper.authors.map(author => el('div', {}, el('dt', {}, author.name),
      author.affiliations.length ? el('dd', {}, author.affiliations.join('；')) : null))) :
    el('p', { class: 'authors-inline' }, paper.authors.map(author => author.name).join(t('common.listSeparator')))) : el('p', { class: 'metadata-empty' }, t('reader.noAuthors'));
  const affiliations = paper.affiliations.length ? el('div', { class: 'affiliations' },
    el('span', {}, t('reader.paperAffiliations')), el('ul', {}, paper.affiliations.map(unit => el('li', {}, unit)))) : null;
  const folderLinks = paper.folders.map(id => state.folders.find(folder => folder.id === id)).filter(Boolean)
    .map(folder => el('a', { class: 'folder-chip', href: '#folder/' + folder.id, title: folderPath(folder) }, icon('folder'), folder.name));
  const article = el('article', { class: 'metadata-card' },
    el('header', { class: 'paper-head' },
      el('div', { class: 'paper-upper' },
        el('div', { class: 'paper-source' }, source ? el('a', { href: source, target: '_blank', rel: 'noreferrer' }, sourceName(paper), icon('external')) :
          el('span', {}, 'PDF'), paper.pageCount ? el('span', {}, t('common.pages', { count: paper.pageCount })) : null),
        iconButton(t('reader.editCard'), 'edit', () => editPaperDialog(paper))),
      el('h1', {}, paper.title),
      el('div', { class: 'paper-facts' }, publicationTime(paper),
        el('time', { datetime: paper.addedAt }, t('reader.addedOn', { date: localDate(paper.addedAt, true) })), folderLinks)),
    el('section', { class: 'metadata-section' }, el('h2', {}, t('reader.authorAndAffiliation')), authors, affiliations),
    el('section', { class: 'metadata-section abstract-section' }, el('h2', {}, t('reader.abstract')),
      el('p', { class: paper.abstract ? 'abstract-text' : 'metadata-empty' }, paper.abstract || t('reader.noAbstract'))));
  target.replaceChildren(article, summaryPanel(paper), insightPanel(paper, {
    profileKey: state.profileKey, generate: insightDialog, page: showPdf, modelName, date: localDate,
  }));
}

let paperRequest;
async function loadPaper(id) {
  if (paperRequest?.id === id) return paperRequest.promise;
  const task = api('/papers/' + id).then(paper => {
    if (state.paperId !== id) return;
    const changed = !state.paper || JSON.stringify(state.paper) !== JSON.stringify(paper);
    state.paper = paper;
    if (changed) {
      breadcrumbs();
      renderPaperCard();
      if (!byId('pdf-pane').firstElementChild) renderReaderTabs();
      updateComposer();
    }
  });
  paperRequest = { id, promise: task };
  try { await task; } finally { if (paperRequest?.promise === task) paperRequest = null; }
}

function toggleChat(open) {
  state.chatOpen = open;
  byId('chat-panel').hidden = !open;
  byId('reader-split').classList.toggle('with-chat', open);
  renderReaderTabs();
  if (open) {
    renderSessionToolbar();
    renderMessages(true);
    renderCitationDrafts();
    updateComposer();
  }
}

function sessionIsBusy() { return state.turns.some(turn => pendingStatus(turn.status)); }
let chatAction = false;

function renderSessionToolbar() {
  const select = el('select', { class: 'control session-select', 'aria-label': t('chat.switchSession'),
    disabled: !state.sessions.length || chatAction },
    !state.sessions.some(session => session.id === state.sessionId) ?
      el('option', { value: '' }, t('chat.newSession')) : null,
    state.sessions.map(session => el('option', { value: session.id }, session.title)));
  select.value = state.sessionId || '';
  select.addEventListener('change', () => selectSession(select.value || null).catch(fail));
  const hasSession = !!state.sessionId;
  const disabled = !hasSession || chatAction;
  byId('session-toolbar').replaceChildren(select,
    iconButton(t('chat.createSession'), 'plus', () => sessionOperation(newSession), { kind: 'small', disabled: chatAction }),
    iconButton(t('chat.reload'), 'refresh', () => sessionOperation(reloadChat), { kind: 'small', disabled }),
    iconButton(t('chat.forkSession'), 'fork', () => sessionOperation(() => forkChat()), { kind: 'small', disabled: disabled || sessionIsBusy() }),
    iconButton(t('chat.rename'), 'edit', renameChat, { kind: 'small', disabled }));
}

function chatKey() { return state.sessionId || 'new:' + state.paperId; }

function rememberCitations(key, items) {
  if (items.length) citationDrafts.set(key, items);
  else citationDrafts.delete(key);
  save('citation-drafts', [...citationDrafts], sessionStorage);
}

function jumpToCitation(citation) {
  if (innerWidth < 1050 && state.chatOpen) toggleChat(false);
  showPdf(citation.anchors[0].page, citation);
}

function addCitation({ quote, anchors, note }) {
  if (state.sending) {
    toast(t('chat.quoteWait'));
    return;
  }
  const key = chatKey();
  const draft = citationDrafts.get(key) || [];
  if (draft.length >= 20) {
    toast(t('chat.quoteLimit'), { error: true });
    return;
  }
  rememberCitations(key, [...draft, { id: crypto.randomUUID(), quote, anchors, note }]);
  if (!state.chatOpen) toggleChat(true);
  else {
    renderCitationDrafts();
    updateComposer();
  }
}

function renderCitationDrafts() {
  const target = byId('chat-citations');
  if (!target) return;
  const key = chatKey();
  const draft = citationDrafts.get(key) || [];
  target.hidden = !draft.length;
  if (!draft.length) { target.replaceChildren(); return; }
  target.replaceChildren(
    el('div', { class: 'citations-label' }, icon('quote'), t('chat.quotes', { count: draft.length })),
    el('div', { class: 'citation-drafts' }, draft.map((citation, index) => {
      const comment = el('textarea', { rows: 1, maxlength: 4000, disabled: state.sending, value: citation.note,
        placeholder: t('chat.quoteNote'), 'aria-label': t('chat.quoteNoteLabel', { number: index + 1 }),
        oninput: event => {
          citation.note = event.target.value;
          rememberCitations(key, draft);
        } });
      return el('article', { class: 'citation-draft' },
        el('div', { class: 'citation-draft-head' },
          button(t('common.page', { page: citationPages(citation) }), 'file', () => jumpToCitation(citation), { kind: 'quiet' }),
          iconButton(t('chat.removeQuote', { number: index + 1 }), 'close', () => {
            rememberCitations(key, draft.filter(item => item.id !== citation.id));
            renderCitationDrafts();
            updateComposer();
          }, { kind: 'small', disabled: state.sending })),
        el('blockquote', { class: 'citation-preview' }, citation.quote), comment);
    })));
}

function sentCitations(citations = []) {
  if (!citations.length) return null;
  return el('details', { class: 'sent-citations' },
    el('summary', {}, t('chat.sentQuotes', { count: citations.length })),
    citations.map(citation => el('div', {},
      button(t('common.page', { page: citationPages(citation) }), 'file', () => jumpToCitation(citation), { kind: 'quiet' }),
      el('blockquote', { class: 'citation-preview' }, citation.quote),
      citation.note ? el('div', { class: 'sent-citation-note' }, citation.note) : null)));
}

function chatError(message = '') {
  const node = byId('chat-error');
  node.textContent = message;
  node.hidden = !message;
}

function updateComposer() {
  const busy = sessionIsBusy();
  const send = byId('send');
  const stop = byId('stop');
  send.hidden = busy;
  stop.hidden = !busy;
  stop.disabled = !state.sessionId || state.turns.some(turn => turn.status === 'queued');
  const question = byId('question');
  const hasCitations = !!citationDrafts.get(chatKey())?.length;
  question.placeholder = hasCitations ? t('chat.promptWithQuotes') : t('chat.prompt');
  send.disabled = !state.paper || !modelAvailable('chat') || (!question.value.trim() && !hasCitations) || state.sending || chatAction;
  const message = modelAvailable('chat') ? '' : catalogProblem();
  send.title = message || t('chat.send');
  if (!byId('chat-error').dataset.manual) chatError(state.paper && message && state.catalog.auth !== 'loading' ? message : '');
}

function renderMessages(resetScroll = false) {
  const list = byId('messages');
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 55;
  if (!state.turns.length) {
    const prompts = [t('chat.scientificQuestion'), t('chat.coreMethod')];
    list.replaceChildren(el('div', { class: 'chat-empty' }, el('div', { class: 'chat-empty-mark' }, icon('bubble')),
      el('h3', {}, t('chat.askAboutPaper')),
      el('div', { class: 'prompt-list' }, prompts.map(prompt => button(prompt, null, () => {
        byId('question').value = prompt;
        state.drafts.set(chatKey(), prompt);
        updateComposer();
        byId('question').focus();
      }, { kind: 'prompt' })))));
    return;
  }
  // While a draft streams, keep completed formulas and table scroll positions.
  const rendered = new Map();
  if (!resetScroll) {
    for (const node of list.querySelectorAll('.readable[data-turn]')) rendered.set(node.dataset.turn, node);
  }
  list.replaceChildren(...state.turns.map(turn => {
    const props = [
      el('div', { class: 'user-message' }, el('div', { class: 'user-message-body' },
        readable(turn.question), sentCitations(turn.citations))),
    ];
    const reply = turn.answer || turn.draft;
    const body = reply ? rendered.get(turn.id) || readable(reply, showPdf) : null;
    if (body && turn.status === 'completed') body.dataset.turn = turn.id;
    const busy = pendingStatus(turn.status);
    const settings = [modelName(turn.model), turn.effort ? t('model.effortDisplay', { level: effortName(turn.effort) }) : '',
      turn.tier !== 'default' ? 'Fast' : ''].filter(Boolean).join(' · ');
    const top = el('div', { class: 'answer-head' }, el('span', { class: 'answer-mark' }, icon('codex')),
      el('strong', {}, providerNames[providerPrefix.exec(turn.model)?.[1] || 'codex']),
      el('span', { class: 'answer-model', title: settings }, settings));
    if (turn.status === 'completed') {
      top.append(iconButton(t('chat.copyReply'), 'copy', () => navigator.clipboard.writeText(turn.answer)
        .then(() => toast(t('chat.replyCopied'))).catch(fail), { kind: 'small answer-action' }),
      iconButton(t('chat.forkReply'), 'fork', () => sessionOperation(() => forkChat(turn.id)),
        { kind: 'small answer-action', disabled: sessionIsBusy() || chatAction }));
    }
    props.push(el('div', { class: 'assistant-message' }, top, body,
      busy ? el('p', { class: 'answer-pending' }, el('span', { class: 'spinner' }), turn.status === 'queued' ? t('chat.waiting') : t('chat.generating')) : null,
      turn.error ? el('p', { class: 'inline-error' }, turn.error) : null));
    return el('div', { class: 'exchange', 'data-exchange': turn.id }, props);
  }));
  if (atEnd || resetScroll) list.scrollTop = list.scrollHeight;
}

function renderChatCount() {
  byId('chat-count').textContent = state.papers.reduce((sum, paper) => sum + paper.sessionCount, 0);
}

// Keep badges current after sending a first question or creating a branch.
function syncPaperChats() {
  const paper = state.papers.find(item => item.id === state.paperId);
  if (!paper) return;
  const chats = state.sessions.filter(session => session.hasMessages);
  paper.sessionCount = chats.length;
  paper.onlySessionId = chats.length === 1 ? chats[0].id : null;
  renderChatCount();
}

function applyConversation(data, reset = false) {
  if (data.session.paperId !== state.paperId || data.session.id !== state.sessionId) return;
  const changed = reset || JSON.stringify(state.turns) !== JSON.stringify(data.turns);
  const wasBusy = sessionIsBusy();
  state.turns = data.turns;
  const index = state.sessions.findIndex(session => session.id === data.session.id);
  const update = index < 0 || state.sessions[index].title !== data.session.title;
  const session = { ...data.session, hasMessages: data.turns.length > 0 };
  const recount = state.sessions[index]?.hasMessages !== session.hasMessages;
  if (index >= 0) state.sessions[index] = session;
  else state.sessions.unshift(session);
  if (recount) syncPaperChats();
  if (changed) renderMessages(reset);
  if (reset || update || wasBusy !== sessionIsBusy()) renderSessionToolbar();
  updateComposer();
}

let chatRequest;
async function loadConversation(id, reset = false) {
  if (chatRequest?.id === id && !reset) return chatRequest.promise;
  const task = api('/sessions/' + id).then(data => applyConversation(data, reset));
  chatRequest = { id, promise: task };
  try { await task; } finally { if (chatRequest?.promise === task) chatRequest = null; }
}

async function selectSession(id, data = null) {
  if (state.sessionId !== id) state.drafts.set(chatKey(), byId('question').value);
  state.sessionId = id;
  if (id && location.hash.startsWith('#paper/' + state.paperId + '/chat/') &&
      !location.hash.startsWith(chatHref(state.paperId, id))) {
    history.replaceState(history.state, '', chatHref(state.paperId, id));
  }
  state.sessionMemory.set(state.paperId, id);
  save('sessions', [...state.sessionMemory], sessionStorage);
  if (!data) {
    state.turns = [];
    renderMessages(true);
    renderSessionToolbar();
  }
  byId('question').value = state.drafts.get(chatKey()) ?? pendingSends[id]?.question ?? '';
  renderCitationDrafts();
  delete byId('chat-error').dataset.manual;
  chatError();
  updateComposer();
  if (data) applyConversation(data, true);
  else if (id) await loadConversation(id, true);
}

let sessionRequest;
async function loadSessions(paperId, requested, turnId) {
  const request = sessionRequest = Symbol();
  const sessions = await api('/papers/' + paperId + '/sessions');
  if (sessionRequest !== request || state.paperId !== paperId) return;
  state.sessions = sessions;
  syncPaperChats();
  const preferred = requested || state.sessionMemory.get(paperId);
  const match = sessions.find(item => item.id === preferred);
  if (requested && !match) {
    await selectSession(null);
    throw new Error(t('history.missing'));
  }
  await selectSession(match?.id || sessions[0]?.id || null);
  if (turnId && sessionRequest === request && state.sessionId === requested) {
    const exchange = $('#messages [data-exchange="' + turnId + '"]');
    exchange?.classList.add('history-match');
    exchange?.scrollIntoView({ block: 'start' });
  }
}

async function newSession() {
  const paperId = state.paperId;
  if (!paperId) return null;
  const result = await post('/papers/' + paperId + '/sessions');
  if (state.paperId === paperId) await selectSession(result.session.id, result);
  return result.session.id;
}

async function reloadChat() {
  const id = state.sessionId;
  if (!id) return;
  const data = await post('/sessions/' + id + '/reload');
  applyConversation(data, true);
  if (state.sessionId === id) toast(t('chat.reloaded'));
}

async function forkChat(through) {
  const id = state.sessionId;
  if (!id) return;
  const result = await post('/sessions/' + id + '/fork', { through });
  if (state.sessionId === id) {
    await selectSession(result.session.id, result);
    toast(t('chat.branchCreated'));
  }
}

function renameChat() {
  const session = state.sessions.find(item => item.id === state.sessionId);
  if (!session) return;
  const title = el('input', { value: session.title, class: 'control', required: true, maxlength: 100 });
  openForm({
    title: t('chat.rename'), content: field(t('chat.sessionName'), title), submitLabel: t('common.save'),
    submit: async () => {
      const result = await patch('/sessions/' + session.id, { title: title.value });
      applyConversation(result);
      toast(t('chat.sessionNameUpdated'));
    },
  });
}

async function sessionOperation(operation) {
  if (chatAction) return;
  chatAction = true;
  renderSessionToolbar();
  updateComposer();
  try { await operation(); } catch (error) { fail(error); } finally {
    chatAction = false;
    renderSessionToolbar();
    renderMessages();
    updateComposer();
  }
}

async function submitChat(event) {
  event.preventDefault();
  const input = byId('question');
  const question = input.value.trim();
  const initialKey = chatKey();
  const draft = citationDrafts.get(initialKey) || [];
  if ((!question && !draft.length) || state.sending || sessionIsBusy() || !modelAvailable('chat')) return;
  const citations = draft.map(({ quote, note, anchors }) => ({ quote, note, anchors }));
  const paperId = state.paperId;
  const settings = generationSettings('chat');
  state.sending = true;
  delete byId('chat-error').dataset.manual;
  chatError();
  renderCitationDrafts();
  updateComposer();
  let sessionId = state.sessionId;
  try {
    sessionId ||= await newSession();
    if (!sessionId || state.paperId !== paperId) return;
    if (draft.length && initialKey !== sessionId) rememberCitations(sessionId, draft);
    let pending = pendingSends[sessionId];
    if (!pending || pending.question !== question || pending.model !== settings.model ||
      pending.fast !== settings.fast || (Object.hasOwn(pending, 'effort') && pending.effort !== settings.effort) ||
      JSON.stringify(pending.citations || []) !== JSON.stringify(citations)) {
      pending = { requestId: crypto.randomUUID(), question, citations, ...settings };
      pendingSends[sessionId] = pending;
      save('pending-sends', pendingSends, sessionStorage);
    }
    await post('/sessions/' + sessionId + '/turns', pending);
    delete pendingSends[sessionId];
    save('pending-sends', pendingSends, sessionStorage);
    state.drafts.delete(sessionId);
    state.drafts.delete('new:' + paperId);
    rememberCitations(sessionId, []);
    rememberCitations(initialKey, []);
    if (state.sessionId === sessionId) {
      input.value = '';
      await loadConversation(sessionId, true);
      input.focus();
    }
  } catch (error) {
    if (state.paperId === paperId && state.sessionId === sessionId) {
      input.value = question;
      byId('chat-error').dataset.manual = 'true';
      chatError(error.message);
    }
  } finally {
    state.sending = false;
    renderCitationDrafts();
    updateComposer();
  }
}

function openNav() {
  byId('sidebar').classList.add('sidebar-open');
  byId('sidebar-backdrop').hidden = false;
}
function closeNav() {
  byId('sidebar').classList.remove('sidebar-open');
  byId('sidebar-backdrop').hidden = true;
}

function route() {
  const view = restoredView;
  restoredView = null;
  const hash = location.hash.slice(1);
  const readRoute = hash.match(/^paper\/([a-f0-9-]{36})(?:\/page\/(\d+)|\/chat\/([a-f0-9-]{36})(?:\/turn\/([a-f0-9-]{36}))?)?$/i);
  const readId = readRoute?.[1];
  const page = Number(readRoute?.[2]) || null;
  const sessionId = readRoute?.[3];
  const turnId = readRoute?.[4];
  if (readId) {
    if (state.paperId === readId) {
      if (page) showPdf(page);
      if (sessionId) {
        toggleChat(true);
        loadSessions(readId, sessionId, turnId).catch(fail);
      }
      return;
    }
    if (state.paperId) state.drafts.set(chatKey(), byId('question').value);
    if (view) state.paperBackHref = view.paperBackHref;
    else if (!state.paperId) state.paperBackHref = state.historyHref || (state.discoveryOpen ? '#discovery' : state.boardOpen ? '#summaries' :
      state.synthesisId ? '#synthesis/' + state.synthesisId : null);
    state.historyHref = null;
    chatHistory.close();
    state.boardOpen = false;
    state.discoveryOpen = false;
    state.profileOpen = false;
    byId('profile-view').hidden = true;
    state.synthesisId = null;
    state.paperId = readId;
    state.paper = null;
    state.sessionId = null;
    state.sessions = [];
    state.turns = [];
    state.readerTab = view?.readerTab || (page ? 'pdf' : 'card');
    state.pdfPage = view?.pdfPage ?? page;
    if (view) state.chatOpen = view.chatOpen;
    else if (sessionId) state.chatOpen = true;
    else if (innerWidth < 1050) state.chatOpen = false;
    byId('question').value = state.drafts.get(chatKey()) || '';
    delete byId('chat-error').dataset.manual;
    closePdfReader();
    if (state.readerTab === 'pdf' && state.pdfPage) pdfJump = [state.pdfPage, null];
    paperReview.unmountCard();
    byId('library-view').hidden = true;
    byId('discovery-view').hidden = true;
    byId('summary-board-view').hidden = true;
    byId('synthesis-view').hidden = true;
    byId('reader-view').hidden = false;
    byId('reading-scroll').scrollTop = 0;
    breadcrumbs();
    renderPaperCard();
    toggleChat(state.chatOpen);
    loadPaper(readId).catch(error => {
      if (state.paperId !== readId) return;
      const back = button(t('library.back'), 'back', () => navigate(libraryReturnHref()), { kind: 'quiet' });
      byId('paper-card').replaceChildren(el('div', { class: 'empty compact' }, el('h2', {}, error.message), back));
    });
    loadSessions(readId, sessionId, turnId).catch(fail);
  } else {
    if (state.paperId) state.drafts.set(chatKey(), byId('question').value);
    if (state.paperId) closePdfReader();
    state.paperId = null;
    state.paper = null;
    state.sessionId = null;
    state.paperBackHref = null;
    const chatPath = hash.match(/^chats(?:\/([a-f0-9-]{36}))?$/i);
    state.historyHref = chatPath ? '#' + hash : null;
    if (chatPath) {
      paperReview.unmountCard();
      chatHistory.open(chatPath[1] || null, view?.chatHistory);
    } else chatHistory.close();
    state.boardOpen = hash === 'summaries';
    state.discoveryOpen = hash === 'discovery';
    const profilePath = hash.match(/^profile(?:\/([a-f0-9-]{36}))?$/i);
    state.profileOpen = !!profilePath;
    byId('profile-view').hidden = !state.profileOpen;
    if (state.profileOpen) { paperReview.unmountCard(); profileView.refresh(profilePath[1]).catch(fail); }
    state.synthesisId = hash.match(/^synthesis\/([a-f0-9-]{36})$/i)?.[1] || null;
    const review = hash.match(/^cards(?:\/(like|dislike))?(?:\/(unfiled|folder\/[a-f0-9-]{36}))?$/);
    const libraryPath = review ? review[2] || '' : hash;
    state.reviewTab = review ? review[1] || 'browse' : null;
    if (state.reviewTab === 'browse' && !state.loading) paperReview.refreshRanking().then(renderLibrary);
    state.location = libraryPath === 'unfiled' ? 'unfiled' : libraryPath.match(/^folder\/([a-f0-9-]{36})$/i)?.[1] || 'all';
    state.selection.clear();
    if (view) for (const id of view.selection) state.selection.add(id);
    byId('reader-view').hidden = true;
    byId('discovery-view').hidden = !state.discoveryOpen;
    byId('summary-board-view').hidden = !state.boardOpen;
    byId('synthesis-view').hidden = !state.synthesisId;
    byId('library-view').hidden = !!(state.historyHref || state.boardOpen || state.discoveryOpen || state.profileOpen || state.synthesisId);
    renderSidebar();
    breadcrumbs();
    renderLibrary();
    if (state.boardOpen || state.synthesisId) {
      paperReview.unmountCard();
      refreshGenerationView().catch(fail);
    }
    if (state.discoveryOpen) {
      paperReview.unmountCard();
      refreshDiscoveryView().catch(fail);
    }
  }
  closeNav();
}

const chatHistory = new ChatHistory(byId('chat-history'), { api, date: localDate, modelName });
const paperReview = new PaperReview(byId('review-view'), {
  href: reviewHref, render: renderLibrary, onError: fail, sourceName, publicationTime,
  loadPaper: (id, signal) => api('/papers/' + id, { signal }),
  saveReaction: savePaperReaction,
  summarize: id => summaryDialog([id]),
  reason: reasonDialog, api, save, ranked: stored('ranked') !== false,
  personal: paper => insightPanel(paper, { generate: insightDialog, profileKey: state.profileKey, modelName, date: localDate,
    page: page => navigate('#paper/' + paper.id + '/page/' + page) }, true),
  skipped: new Set(stored('review-skips', sessionStorage) || []),
  saveSkips: skipped => save('review-skips', [...skipped], sessionStorage),
});

localizeDocument();
const languageSelect = byId('language-select');
languageSelect.value = locale;
languageSelect.addEventListener('change', () => {
  if (languageSelect.value === locale) return;
  const { query, period, anchor, ascending, paperBackHref, readerTab, pdfPage, chatOpen, selection, drafts } = state;
  save('language-view', { hash: location.hash, query, period, anchor, ascending, paperBackHref, readerTab, pdfPage, chatOpen,
    chatHistory: state.historyHref ? chatHistory.remember() : null,
    selection: [...selection], drafts: [...drafts], profile: profileView.remember(), discovery: state.discoveryOpen ? discoveryView?.viewState() : null }, sessionStorage);
  changeLocale(languageSelect.value);
});
byId('search').value = state.query;
if (state.ascending) {
  byId('sort').title = t('library.sortAscending');
  byId('sort').classList.add('date-active');
}

byId('dialog').addEventListener('cancel', event => {
  if (byId('dialog').dataset.busy) event.preventDefault();
});
byId('import-button').addEventListener('click', importDialog);
byId('new-folder').addEventListener('click', () => folderDialog());
byId('date-filter').addEventListener('click', dateDialog);
byId('sort').addEventListener('click', () => {
  state.ascending = !state.ascending;
  byId('sort').title = state.ascending ? t('library.sortAscending') : t('library.sortDescending');
  byId('sort').classList.toggle('date-active', state.ascending);
  renderLibrary();
});
byId('search').addEventListener('input', event => {
  state.query = event.target.value;
  state.selection.clear();
  renderLibrary();
});
byId('sync-models').addEventListener('click', () => syncModels(true));
byId('toggle-sidebar').addEventListener('click', openNav);
byId('sidebar-backdrop').addEventListener('click', closeNav);
byId('close-chat').addEventListener('click', () => toggleChat(false));
byId('chat-form').addEventListener('submit', submitChat);
byId('question').addEventListener('input', event => {
  state.drafts.set(chatKey(), event.target.value);
  delete byId('chat-error').dataset.manual;
  updateComposer();
});
byId('question').addEventListener('keydown', event => {
  if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) {
    event.preventDefault();
    byId('chat-form').requestSubmit();
  }
});
byId('stop').addEventListener('click', () => {
  const id = state.sessionId;
  if (id) post('/sessions/' + id + '/stop').then(applyConversation).catch(fail);
});
window.addEventListener('hashchange', route);
document.querySelectorAll('[data-icon]').forEach(node => node.append(icon(node.dataset.icon)));
document.addEventListener('click', event => {
  document.querySelectorAll('.row-menu[open]').forEach(item => {
    if (!item.contains(event.target)) item.open = false;
  });
});

route();
loadLibrary().catch(error => {
  state.loading = false;
  state.libraryError = error;
  renderLibrary();
});
syncModels();
let lastDay = today();
setInterval(() => {
  if (document.hidden) return;
  pollSummaries().catch(() => {});
  if (state.profileOpen) profileView.poll().catch(() => {});
  if (state.sessionId && (sessionIsBusy() || state.sending)) loadConversation(state.sessionId).catch(() => {});
  if (state.boardOpen || (state.synthesisId && pendingStatus(synthesisSnapshot?.status))) refreshGenerationView().catch(() => {});
  if (state.discoveryOpen || discoveryView?.active) refreshDiscoveryView().catch(() => {});
  const date = today();
  if (date !== lastDay) { lastDay = date; renderLibrary(); }
}, 1050);
setInterval(() => { if (!document.hidden) syncModels(); }, 4 * 60_000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  loadLibrary().catch(() => {});
  if (state.historyHref) chatHistory.refresh();
  if (state.paperId) loadPaper(state.paperId).catch(() => {});
  if (state.sessionId) loadConversation(state.sessionId).catch(() => {});
  if (state.boardOpen || state.synthesisId) refreshGenerationView().catch(() => {});
  if (state.discoveryOpen || discoveryView?.active) refreshDiscoveryView().catch(() => {});
});
