import { reasonLine } from './personal.js';
import { dateLabel } from './calendar.js';
import { locale, t } from './i18n.js';
import { button, el, field, icon, safeURL } from './ui.js';

const discoveryStatus = {
  searching: [t('discovery.searching'), 'pending'],
  collecting: [t('discovery.collecting'), 'pending'],
  completed: [t('discovery.completed'), 'ready'],
  paused: [t('discovery.paused'), 'muted'],
  failed: [t('discovery.failed'), 'failed'],
};
const summaryStatus = {
  queued: [t('discovery.summaryQueued'), 'pending'],
  running: [t('discovery.summaryGenerating'), 'pending'],
  completed: [t('summary.generated'), 'ready'],
  failed: [t('discovery.summaryFailed'), 'failed'],
};

function badge([label, style]) {
  return el('span', { class: 'badge ' + style }, label);
}

const placeholder = text => el('option', { value: '', disabled: true, selected: true }, text);
const displayDay = day => dateLabel('day', day, locale);

class DiscoveryFields {
  constructor(options) {
    this.options = options;
    this.topic = el('textarea', { class: 'control', rows: 2, maxlength: 300, placeholder: t('discovery.topicExample') });
    const topicField = field(t('discovery.optionalTopic'), this.topic);
    this.topicLabel = topicField.firstElementChild;
    this.target = el('input', { class: 'control', type: 'number', required: true, min: 1, max: 10, value: 5 });
    this.model = el('select', { class: 'control', required: true, disabled: true, 'aria-label': t('model.summary'),
      onchange: () => this.updateModelSettings() }, placeholder(t('model.syncing')));
    this.effort = el('select', { class: 'control', required: true, disabled: true, 'aria-label': t('model.reasoning') }, placeholder(t('model.chooseFirst')));
    this.standard = el('input', { type: 'radio', name: 'discovery-speed', value: 'standard', required: true });
    this.fast = el('input', { type: 'radio', name: 'discovery-speed', value: 'fast' });
    this.speed = el('fieldset', { class: 'discovery-speed', disabled: true },
      el('legend', {}, t('common.speed')), el('div', { class: 'discovery-speed-options' },
        el('label', {}, this.standard, el('span', {}, t('common.standard'))),
        el('label', {}, this.fast, el('span', {}, icon('bolt'), 'Fast'))));
    this.catalogMessage = el('span');
    this.sync = button(t('model.sync'), 'refresh', async () => {
      this.sync.disabled = true;
      try { await this.options.syncModels(); } finally { this.sync.disabled = false; }
    }, { kind: 'quiet' });
    this.catalogNotice = el('div', { class: 'discovery-catalog-notice', role: 'status', hidden: true }, this.catalogMessage, this.sync);
    this.insights = el('input', { type: 'checkbox' });
    this.node = el('fieldset', { class: 'discovery-form-fields' },
      el('div', { class: 'discovery-scope-fields' }, topicField, field(t('discovery.limit'), this.target)),
      el('div', { class: 'discovery-model-fields' }, field(t('model.summary'), this.model), field(t('model.reasoning'), this.effort), this.speed),
      el('label', { class: 'confirm-line' }, this.insights, el('span', {}, t('personal.discovery'))), this.catalogNotice);
  }

  requireTopic(required) {
    this.topic.required = required;
    this.topicLabel.textContent = required ? t('discovery.topic') : t('discovery.optionalTopic');
  }

  setCatalog(catalog) {
    const previous = this.model.value;
    this.models = new Map(catalog.models.map(model => [model.id, model]));
    this.catalogReady = !!catalog.models.length && !catalog.error && !['signed-out', 'loading'].includes(catalog.auth);
    this.model.replaceChildren(placeholder(catalog.auth === 'loading' ? t('model.syncing') : t('model.select')),
      ...catalog.models.map(model => el('option', { value: model.id }, model.name)));
    this.model.value = this.models.has(previous) ? previous : '';
    this.model.disabled = !this.catalogReady;
    this.catalogNotice.hidden = this.catalogReady;
    this.catalogMessage.textContent = this.catalogReady ? '' : this.options.catalogProblem();
    this.sync.hidden = catalog.auth === 'loading';
    this.updateModelSettings(!!previous && previous === this.model.value);
  }

  updateModelSettings(preserve = false) {
    const model = this.models?.get(this.model.value);
    const previousEffort = this.effort.value;
    const efforts = model?.supportedReasoningEfforts?.map(item => item.reasoningEffort) || [];
    const values = efforts.length ? efforts : ['default'];
    this.effort.replaceChildren(placeholder(model ? t('model.selectEffort') : t('model.chooseFirst')),
      ...(model ? values.map(value => el('option', { value }, value === 'default' ? t('model.default') : this.options.effortName(value))) : []));
    this.effort.value = preserve && values.includes(previousEffort) ? previousEffort : '';
    this.effort.disabled = this.speed.disabled = !model || !this.catalogReady;
    this.fast.disabled = !model?.fastTier;
    this.fast.parentElement.title = model && !model.fastTier ? t('model.noFast') : '';
    if (!preserve) this.standard.checked = false;
    if (!preserve || this.fast.disabled) this.fast.checked = false;
  }

  values() {
    return { topic: this.topic.value, insights: this.insights.checked, target: Number(this.target.value), model: this.model.value,
      effort: this.effort.value === 'default' ? null : this.effort.value,
      fast: this.fast.checked ? true : this.standard.checked ? false : undefined };
  }

  fill({ topic = '', target = 5, model, effort, fast, insights = false } = {}) {
    this.insights.checked = insights;
    this.topic.value = topic;
    this.target.value = target >= 1 && target <= Number(this.target.max) ? target : 5;
    this.model.value = this.models?.has(model) ? model : '';
    this.updateModelSettings();
    if (!this.model.value) return;
    const value = effort === null ? 'default' : effort;
    this.effort.value = [...this.effort.options].some(item => item.value === value) ? value : '';
    this.standard.checked = fast === false;
    this.fast.checked = fast === true && !this.fast.disabled;
  }
}

export class DailyDiscoveryView {
  constructor(host, options) {
    this.host = host;
    this.options = options;
    this.date = el('time');
    this.selectedId = options.restored?.selectedId;
    this.restoredFields = options.restored?.fields;
    this.today = button(t('discovery.backToSetup'), 'back', () => this.select(null), { kind: 'quiet' });
    this.today.hidden = true;
    this.fields = new DiscoveryFields(options);
    if (this.restoredFields) this.fields.fill(this.restoredFields);
    this.problem = el('p', { class: 'form-error', role: 'alert', hidden: true });
    this.fields.node.append(this.problem);
    this.start = el('button', { type: 'submit', class: 'button primary', disabled: true }, t('discovery.start'), icon('arrow'));
    this.setup = el('form', { class: 'discovery-setup', 'aria-labelledby': 'discovery-setup-title', hidden: true,
      onsubmit: event => this.submit(event), oninput: () => { this.problem.hidden = true; } },
    el('div', { class: 'discovery-setup-header' }, el('span', { class: 'discovery-setup-icon' }, icon('search')),
      el('h2', { id: 'discovery-setup-title' }, t('discovery.todaySetup'))),
    this.fields.node, el('footer', { class: 'discovery-setup-footer' },
      el('p', {}, t('discovery.autoSummarize')), this.start));
    this.results = el('div', {}, el('div', { class: 'empty compact' }, t('discovery.loading')));
    this.likes = el('strong');
    this.dislikes = el('strong');
    this.basis = el('p', { class: 'discovery-basis' });
    this.preferences = el('section', { class: 'discovery-preferences', 'aria-labelledby': 'discovery-preferences-title', hidden: true },
      el('h2', { id: 'discovery-preferences-title' }, t('discovery.basis')),
      el('div', { class: 'discovery-ratings' },
        el('span', {}, icon('heart'), t('reaction.like'), this.likes), el('span', {}, icon('close'), t('reaction.dislike'), this.dislikes)),
      this.basis, el('a', { class: 'profile-link', href: '#profile' }, t('profile.title'), icon('arrow')));
    this.schedulePanel = el('section', { class: 'discovery-schedule', 'aria-labelledby': 'discovery-schedule-title', hidden: true });
    this.history = el('div', { class: 'discovery-history' });
    host.append(el('header', { class: 'library-heading' },
      el('div', {}, el('h1', {}, t('discovery.name')), el('p', { class: 'discovery-date' }, icon('calendar'), this.date)), this.today),
    el('div', { class: 'discovery-layout' }, el('div', { class: 'discovery-main' }, this.setup, this.results),
      el('aside', { class: 'discovery-side' }, this.schedulePanel, this.preferences,
        el('section', { class: 'discovery-history-panel', 'aria-labelledby': 'discovery-history-title' },
          el('h2', { id: 'discovery-history-title' }, t('discovery.history')), this.history))));
  }

  setCatalog(catalog) {
    this.catalog = catalog;
    this.fields.setCatalog(catalog);
    if (this.fields.catalogReady && this.restoredFields) {
      const { topic, target } = this.fields.values();
      this.fields.fill({ ...this.restoredFields, topic, target });
      this.restoredFields = null;
    }
    this.scheduleFields?.setCatalog(catalog);
    if (this.snapshot) this.renderSchedule(this.snapshot);
    this.updateSubmit();
  }

  viewState() { return { selectedId: this.selectedId, fields: this.restoredFields || this.fields.values() }; }

  updateSubmit() {
    this.start.disabled = !!(this.submitting || !this.fields.catalogReady || !this.snapshot || this.snapshot.today || this.snapshot.activeId);
  }

  async submit(event) {
    event.preventDefault();
    if (this.start.disabled || this.setup.hidden || !this.setup.reportValidity()) return;
    this.submitting = this.fields.node.disabled = true;
    this.updateSubmit();
    this.problem.hidden = true;
    this.start.firstChild.textContent = t('discovery.starting');
    try {
      const run = await this.options.api('/discoveries', { method: 'POST', data: this.fields.values() });
      this.snapshot.today = run;
      this.fields.fill();
      this.options.onStarted();
      await this.select(run.id);
    } catch (error) {
      this.problem.textContent = error.message;
      this.problem.hidden = false;
    } finally {
      this.submitting = this.fields.node.disabled = false;
      this.start.firstChild.textContent = t('discovery.start');
      this.updateSubmit();
    }
  }

  editSchedule() {
    const { schedule = {}, timezone, ratings } = this.snapshot;
    const startTime = el('input', { class: 'control', type: 'time', required: true, value: schedule.time || '09:00', autofocus: true });
    const fields = new DiscoveryFields(this.options);
    fields.requireTopic(ratings.total === ratings.disliked && !this.snapshot.query);
    fields.insights.disabled = !this.snapshot.profileReady;
    fields.setCatalog(this.catalog);
    fields.fill(schedule.time ? schedule : this.fields.values());
    this.scheduleFields = fields;
    this.options.openForm({
      title: t('discovery.scheduleDialog'),
      description: t('discovery.scheduleDescription', { timezone }),
      content: el('div', { class: 'discovery-schedule-form' }, field(t('discovery.scheduleTime'), startTime), fields.node),
      submitLabel: t('discovery.saveSchedule'),
      wide: true,
      submit: async () => {
        if (!fields.catalogReady) throw new Error(this.options.catalogProblem());
        await this.options.api('/discoveries/schedule', { method: 'PATCH',
          data: { enabled: true, time: startTime.value, ...fields.values() } });
        await this.refresh(true);
        this.options.notify(t('discovery.scheduleEnabled'));
      },
    });
  }

  async pauseSchedule(control) {
    control.disabled = true;
    try {
      await this.options.api('/discoveries/schedule', { method: 'PATCH', data: { enabled: false } });
      await this.refresh(true);
      this.options.notify(t('discovery.schedulePaused'));
    } catch (error) { this.options.onError(error); }
    finally { control.disabled = false; }
  }

  renderSchedule({ schedule = { enabled: false }, timezone }) {
    this.schedulePanel.hidden = false;
    this.schedulePanel.replaceChildren(...[
      el('div', { class: 'discovery-schedule-head' },
        el('h2', { id: 'discovery-schedule-title' }, icon('clock'), t('discovery.schedule')),
        badge(schedule.enabled ? [t('discovery.enabled'), 'ready'] : [schedule.time ? t('discovery.paused') : t('discovery.notSet'), 'muted'])),
      schedule.enabled ? el('p', { class: 'discovery-schedule-time' }, schedule.time, el('small', {}, timezone)) : null,
      el('p', { class: 'discovery-basis' }, schedule.enabled ? t('discovery.nextRun', { date: displayDay(schedule.nextDay) }) :
        t('discovery.scheduleHint')),
      schedule.enabled ? el('p', { class: 'discovery-basis discovery-schedule-settings' },
        [this.options.modelName(schedule.model), schedule.effort ? t('model.effortDisplay', { level: this.options.effortName(schedule.effort) }) : '',
          schedule.fast ? 'Fast' : t('common.standard'), t('discovery.scheduleLimit', { count: schedule.target }), schedule.insights ? t('personal.title') : ''].filter(Boolean).join(' · ')) : null,
      schedule.error ? el('p', { class: 'form-error' }, schedule.error) : null,
      el('div', { class: 'discovery-schedule-actions' },
        button(schedule.time ? t('discovery.editSchedule') : t('discovery.configureSchedule'), 'edit', () => this.editSchedule(), { kind: 'quiet' }),
        schedule.enabled ? button(t('discovery.pauseSchedule'), null, event => this.pauseSchedule(event.currentTarget), { kind: 'quiet' }) : null),
    ].filter(Boolean));
  }

  select(id) {
    this.selectedId = id;
    return this.refresh(true);
  }

  refresh(force = false) {
    if (!force && this.request) return this.request.promise;
    this.request?.controller.abort();
    const controller = new AbortController();
    const task = { controller };
    this.request = task;
    task.promise = this.options.api('/discoveries', { signal: controller.signal }).then(async snapshot => {
      if (controller.signal.aborted) return;
      this.snapshot = snapshot;
      this.active = !!snapshot.activeId;
      this.options.onSnapshot(snapshot);
      if (this.host.hidden) return;
      const current = this.selectedId || snapshot.today?.id || snapshot.activeId;
      const run = current ? await this.options.api('/discoveries/' + current, { signal: controller.signal }) : null;
      if (!controller.signal.aborted && !this.host.hidden) this.render(snapshot, run);
    }).catch(error => {
      if (controller.signal.aborted || this.host.hidden || this.signature && !force) return;
      this.results.hidden = false;
      this.setup.hidden = true;
      this.results.replaceChildren(el('div', { class: 'empty compact' }, el('h2', {}, t('discovery.loadFailed')),
        el('p', {}, error.message), button(t('common.retry'), 'refresh', () => this.refresh(true), { kind: 'quiet' })));
      this.signature = null;
    }).finally(() => { if (this.request === task) this.request = null; });
    return task.promise;
  }

  render(snapshot, run) {
    const signature = JSON.stringify({ snapshot, run });
    if (signature === this.signature) return;
    this.signature = signature;
    this.date.dateTime = snapshot.day;
    this.date.textContent = displayDay(snapshot.day);
    this.today.hidden = !run || run.id === (snapshot.today?.id || snapshot.activeId);
    this.today.lastChild.textContent = snapshot.today ? t('discovery.viewToday') : snapshot.activeId ? t('discovery.viewActive') : t('discovery.backToSetup');
    const { liked, disliked, total } = snapshot.ratings;
    this.preferences.hidden = false;
    this.likes.textContent = liked;
    this.dislikes.textContent = disliked;
    const requiresTopic = total === disliked && !snapshot.query;
    this.fields.insights.disabled = !snapshot.profileReady;
    if (!snapshot.profileReady) this.fields.insights.checked = false;
    this.basis.textContent = liked ? t('discovery.reactionHint') :
      requiresTopic ? t('discovery.topicRequired') : t('discovery.libraryHints');
    if (snapshot.profileReady || snapshot.query) this.basis.textContent = t('rec.mix', snapshot.mix) +
      (snapshot.query ? ' · ' + snapshot.query : '');
    this.fields.requireTopic(requiresTopic);
    this.renderSchedule(snapshot);
    this.updateSubmit();
    const entries = snapshot.history.map(item => el('button', {
      type: 'button', class: 'discovery-history-row', 'aria-pressed': String(run?.id === item.id),
      onclick: () => this.select(item.id),
    }, el('span', {}, el('time', { datetime: item.day }, displayDay(item.day)), el('small', {},
      [item.scheduled ? t('discovery.scheduled') : '', t('common.paperCount', { count: item.imported }),
        discoveryStatus[item.status][0]].filter(Boolean).join(' · '))), icon('chevron')));
    this.history.replaceChildren(...(entries.length ? entries : [el('p', { class: 'discovery-quiet' }, t('discovery.noHistory'))]));
    this.setup.hidden = !!run;
    this.results.hidden = !run;
    if (!run) return;
    const imported = run.items.filter(item => item.status === 'imported');
    const failures = run.items.filter(item => item.status === 'failed');
    const summaries = imported.filter(item => item.summaryStatus === 'completed').length;
    const resume = ['paused', 'failed'].includes(run.status) && !snapshot.activeId ?
      button(t('discovery.resume'), 'refresh', event => this.resume(run, event.currentTarget), { kind: 'quiet' }) : null;
    const settings = [run.scheduled ? t('discovery.scheduledRun') : '', this.options.modelName(run.model),
      run.effort ? t('model.effortDisplay', { level: this.options.effortName(run.effort) }) : t('model.defaultEffort'),
      run.tier !== 'default' ? 'Fast' : t('common.standardSpeed'), run.insights ? t('personal.title') : ''].filter(Boolean).join(' · ');
    const counters = [[t('discovery.candidates'), run.candidates], [t('discovery.added'), run.imported + ' / ' + run.target], [t('summary.generated'), summaries]];
    const alerts = [...run.warnings, run.error].filter(Boolean);
    this.results.replaceChildren(...[
      el('section', { class: 'discovery-run' },
        el('div', { class: 'discovery-run-header' }, el('div', {},
          el('h2', {}, run.topic || t('discovery.runTitle', { date: displayDay(run.day) })), el('p', {}, settings)),
        el('div', { class: 'discovery-run-actions' }, badge(discoveryStatus[run.status]), resume)),
        el('div', { class: 'discovery-counters' }, counters.map(([name, value]) => el('div', {},
          el('span', {}, name), el('strong', {}, value)))),
        Number.isInteger(run.screened) ? el('p', { class: 'screen-stats' }, t('rec.screened', run)) : null,
        alerts.length ? el('ul', { class: 'discovery-alerts' }, alerts.map(line => el('li', {}, line))) : null,
        run.status === 'completed' && !imported.length ? el('p', { class: 'discovery-empty-result' },
          t('discovery.noResults')) : null),
      imported.length ? el('section', { class: 'discovery-results' },
        el('div', { class: 'discovery-results-head' }, el('h2', {}, t('discovery.results')),
          run.folderId ? el('a', { class: 'button quiet', href: '#folder/' + run.folderId }, icon('folder'), t('discovery.openFolder')) : null),
        el('ul', {}, imported.map(item => this.paper(item)))) : null,
      failures.length ? el('details', { class: 'discovery-failures' }, el('summary', {}, t('discovery.failedCount', { count: failures.length })),
        el('ul', {}, failures.map(item => this.paper(item)))) : null,
      run.duplicates ? el('p', { class: 'metadata-empty' }, t('discovery.duplicates', { count: run.duplicates })) : null,
    ].filter(Boolean));
  }

  paper(item) {
    const href = item.paperId ? '#paper/' + item.paperId : safeURL(item.source);
    const info = [item.provider, item.publishedAt].filter(Boolean).join(' · ');
    return el('li', { class: 'discovery-paper' },
      el('span', { class: 'summary-task-icon' }, icon('file')),
      el('div', { class: 'discovery-paper-main' },
        href ? el('a', { class: 'summary-task-title', href, target: item.paperId ? null : '_blank', rel: 'noreferrer' }, item.title) :
          el('strong', {}, item.title),
        reasonLine(item.reason),
        el('p', { class: item.error ? 'task-error' : 'metadata-empty' }, item.error || info)),
      item.summaryStatus ? badge(summaryStatus[item.summaryStatus] || summaryStatus.queued) : null);
  }

  async resume(run, control) {
    control.disabled = true;
    try {
      await this.options.api('/discoveries/' + run.id + '/resume', { method: 'POST', data: {} });
      await this.select(run.id);
    } catch (error) { this.options.onError(error); }
    finally { control.disabled = false; }
  }
}
