import { t } from './i18n.js';
import { button, el, field, icon } from './ui.js';
import { readable } from './rich-text.js';

const fields = ['topics', 'questions', 'methods', 'experiments', 'opportunities', 'avoid'];
const categories = ['related', 'transfer', 'challenge'];
const reading = ['relevance', 'transfer', 'challenges', 'ideas', 'experiments', 'reading'];
const busy = job => ['queued', 'running'].includes(job?.status);

export function reasonLine(reason) {
  if (!reason || reason.category === 'other') return null;
  const terms = [...new Set([...reason.matches, reason.cue].filter(Boolean))].join(' · ');
  return el('div', { class: 'rec-reason ' + reason.category },
    el('strong', {}, t('rec.' + reason.category)),
    el('span', {}, t('rec.' + reason.source), terms ? ' · ' + terms : ''));
}

export function insightPanel(paper, options, compact = false) {
  const versions = paper.insights || [];
  const current = versions.find(item => item.current);
  const previous = versions.filter(item => !item.current && item.result);
  const card = el('section', { class: 'insight-panel' + (compact ? ' compact-reading' : ' summary-card') });
  const content = el('div');
  const history = el('select', { class: 'control', 'aria-label': t('personal.history') });
  const show = item => {
    const result = item?.result;
    content.replaceChildren();
    if (!result) return;
    content.append(el('div', { class: 'summary-info' },
      el('span', { title: item.topics }, (item.current ? t('personal.current') : t('personal.old')) + ' · ' + item.profileKey.slice(0, 6)),
      el('span', {}, options.modelName(result.model)), result.tier !== 'default' ? el('span', {}, 'Fast') : null,
      el('time', {}, options.date(result.createdAt, true))),
    !item.current && item.topics ? el('p', { class: 'field-hint' }, item.topics) : '',
    ...reading.map(key => el('section', { class: compact ? 'review-summary-section' : 'summary-section' },
      el('h3', {}, t('personal.' + key)), readable(result[key], options.page))));
  };
  const actions = el('div', { class: 'row-actions' });
  if (busy(current)) actions.append(el('a', { class: 'button quiet', href: '#summaries' }, el('span', { class: 'spinner' }),
    t(current.status === 'queued' ? 'summary.queued' : 'summary.generating')));
  else if (!options.profileKey) actions.append(el('a', { class: 'button accent', href: '#profile' }, t('profile.setup'), icon('arrow')));
  else actions.append(button(current?.result ? t('personal.regenerate') : t('personal.generate'), current?.result ? 'refresh' : 'sparkle',
    () => options.generate([paper.id], current?.result ? current : null), { kind: current?.result ? 'quiet' : 'accent' }));
  card.append(el('div', { class: 'card-section-head' },
    el('div', { class: 'summary-heading' }, icon('compass'), el('h2', {}, t('personal.title'))), actions));
  if (current?.error) card.append(el('p', { class: 'inline-error' }, current.error));
  if (!current?.result) card.append(el('p', { class: 'field-hint' }, !options.profileKey ? t('personal.setupHint') :
    previous.length ? t('personal.changed') : t('personal.hint')));
  const choices = [...(current?.result ? [current] : []), ...previous];
  if (choices.length > 1) {
    choices.forEach((item, i) => history.append(el('option', { value: String(i) },
      (item.current ? t('personal.current') : t('personal.old')) + ' · ' + options.date(item.result.createdAt, true) + ' · ' + item.profileKey.slice(0, 6))));
    history.onchange = () => show(choices[Number(history.value)]);
    card.append(history);
  }
  show(choices[0]);
  card.append(content);
  return card;
}

export class ProfileView {
  constructor(host, options) {
    this.host = host;
    this.options = options;
    window.addEventListener('beforeunload', event => {
      if (this.dirty) { event.preventDefault(); event.returnValue = ''; }
    });
  }

  async refresh(draftId) {
    const token = this.request = Symbol();
    const data = await this.options.api('/profile');
    if (draftId) {
      const version = await this.options.api('/syntheses/' + draftId);
      if (version.mode === 'profile') data.draft = version;
    }
    if (token !== this.request) return;
    if (this.dirty) {
      this.updateSignals(data);
      return;
    }
    const saved = this.options.restored;
    this.options.restored = null;
    this.render(saved ? { ...data, ...saved } : data);
    if (saved) this.mark();
  }

  remember() {
    if (!this.dirty) return this.options.restored;
    this.dirty = false;
    return this.values();
  }

  values() {
    return { fields: Object.fromEntries(fields.map(k => [k, this.inputs[k].value])), mix: this.mix(),
      query: this.query.value, revision: this.data.revision };
  }

  render(data) {
    this.data = data;
    const { date, draft } = this.options;
    const save = el('button', { class: 'button primary', type: 'submit', form: 'profile-editor' }, icon('check'), t('profile.save'));
    this.status = el('p', {}, data.updatedAt ? t('profile.savedAt', { date: date(data.updatedAt, true) }) +
      (data.key ? ' · ' + data.key.slice(0, 6) : '') : t('profile.new'));
    const heading = el('header', { class: 'library-heading' }, el('div', {}, el('h1', {}, t('profile.title')), this.status), save);
    this.inputs = {};
    this.weights = {};
    this.query = el('input', { class: 'control', value: data.query, maxlength: 300, placeholder: t('profile.publicHint') });
    this.meter = el('div', { class: 'mix-meter', 'aria-hidden': true });
    this.total = el('strong', { 'aria-live': 'polite' });
    this.suggest = {};
    const editor = el('section', { class: 'profile-box' },
      el('div', { class: 'profile-subhead' }, icon('edit'), el('h2', {}, t('profile.confirmed'))),
      el('p', { class: 'field-hint' }, t('profile.consent')),
      el('div', { class: 'profile-grid' }, fields.map(key => {
        const input = this.inputs[key] = el('textarea', { class: 'control', maxlength: 800, rows: 3,
          value: data.fields[key], placeholder: t('profile.hint.' + key) });
        const suggest = this.suggest[key] = el('details', { class: 'profile-suggestion', hidden: true });
        return el('div', {}, field(t('profile.' + key), input), suggest);
      })));
    const mix = el('section', { class: 'profile-box' },
      el('div', { class: 'profile-subhead' }, icon('layers'), el('h2', {}, t('profile.mix')), this.total),
      this.meter,
      el('div', { class: 'mix-controls' }, categories.map(key => {
        const input = this.weights[key] = el('input', { type: 'number', class: 'control', min: 0, max: 100, required: true, value: data.mix[key] });
        return field(t('rec.' + key) + ' (%)', input);
      })),
      el('p', { class: 'field-hint' }, t('profile.mixHint')),
      field(t('profile.public'), this.query, t('profile.searchHint')));
    const form = el('form', { id: 'profile-editor', oninput: () => this.mark(), onsubmit: async event => {
      event.preventDefault();
      if (save.disabled) return;
      save.disabled = true;
      try {
        const updated = await this.options.patch('/profile', this.values());
        this.data = { ...this.data, ...updated };
        this.dirty = false;
        this.status.textContent = t('profile.savedAt', { date: date(updated.updatedAt, true) });
        await this.options.saved();
      } catch (error) { this.options.fail(error); }
      finally { save.disabled = false; }
    } }, editor, mix);
    this.counts = el('div', { class: 'signal-counts' });
    this.draftStatus = el('p', { class: 'field-hint', role: 'status' });
    this.source = el('div', { class: 'segmented signal-source' });
    this.local = button(t('profile.local'), null, () => this.showHints(false), { kind: 'segment' });
    this.model = button(t('profile.model'), null, () => this.showHints(true), { kind: 'segment' });
    this.source.append(this.local, this.model);
    this.fill = button(t('profile.fill'), 'plus', () => {
      for (const key of fields) if (this.hints[key] && !this.inputs[key].value.trim()) this.inputs[key].value = this.hints[key];
      this.mark();
    }, { kind: 'accent' });
    this.refine = button(t('profile.refine'), 'sparkle', draft, { kind: 'quiet' });
    const side = el('aside', { class: 'profile-box profile-signals' },
      el('div', { class: 'profile-subhead' }, icon('compass'), el('h2', {}, t('profile.signals'))), this.counts,
      el('p', { class: 'field-hint' }, t('profile.hints')), this.source, this.fill,
      button(t('profile.refresh'), 'refresh', async () => {
        try { this.updateSignals(await this.options.api('/profile')); this.showHints(false); this.options.toast(t('profile.refreshed')); }
        catch (error) { this.options.fail(error); }
      }, { kind: 'quiet' }), this.refine, this.draftStatus,
      el('a', { class: 'profile-link', href: '#cards/like' }, t('profile.reasons'), icon('arrow')));
    this.host.replaceChildren(heading, el('div', { class: 'profile-layout' }, form, side));
    this.mark(false);
    this.updateSignals(data);
  }

  mix() { return Object.fromEntries(categories.map(key => [key, Number(this.weights[key].value)])); }

  mark(changed = true) {
    if (changed) {
      this.dirty = true;
      this.status.textContent = t('profile.dirty');
    }
    const weights = this.mix();
    this.meter.replaceChildren(...categories.map(key => {
      const bar = el('span', { class: key });
      bar.style.flex = String(weights[key]);
      return bar;
    }));
    const total = Object.values(weights).reduce((sum, n) => sum + n, 0);
    this.total.textContent = total + '%';
    this.total.classList.toggle('inline-error', total !== 100);
  }

  updateSignals({ counts, suggestions, draft }) {
    this.counts.replaceChildren(...Object.entries(counts).map(([name, count]) => el('span', {},
      t('profile.count.' + name), el('strong', {}, String(count)))));
    this.suggestions = suggestions;
    this.setDraft(draft);
  }

  setDraft(draft) {
    this.draft = draft;
    this.refine.disabled = busy(draft);
    this.draftStatus.textContent = busy(draft) ? t('profile.working') : draft?.error ||
      (draft?.result ? t('profile.generated', { date: this.options.date(draft.result.createdAt, true) }) : t('profile.optional'));
    this.model.disabled = !draft?.result;
    this.showHints(!!draft?.result);
  }

  async poll() {
    if (!busy(this.draft) || this.polling || this.host.hidden) return;
    this.polling = true;
    const id = this.draft.id;
    try {
      const job = await this.options.api('/syntheses/' + id);
      if (this.draft?.id === id && !busy(job)) this.setDraft(job);
    } finally { this.polling = false; }
  }

  showHints(model) {
    this.hints = model ? this.draft.result.fields : this.suggestions;
    this.local.setAttribute('aria-pressed', String(!model));
    this.model.setAttribute('aria-pressed', String(model));
    this.fill.disabled = !Object.values(this.hints).some(Boolean);
    for (const key of fields) {
      const hint = this.hints[key];
      const box = this.suggest[key];
      box.hidden = !hint;
      box.replaceChildren(el('summary', {}, t('profile.suggestion')), el('p', {}, hint),
        button(t('profile.adopt'), 'check', () => {
          this.inputs[key].value = hint;
          this.mark();
          box.open = false;
        }, { kind: 'quiet' }));
    }
  }
}
