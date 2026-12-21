import { randomUUID } from 'node:crypto';
import { dayKey, periodBounds } from '../public/calendar.js';
import { savedProfile, snapshot } from './profile.js';
import { DiscoveryStore } from './discovery-store.js';
import { discoveryProfile, searchDiscoveries } from './discovery-sources.js';
import { AppError, cleanError, json, requireValue } from './util.js';

const scheduleKey = 'daily-discovery-schedule';
const nextDay = day => periodBounds('day', day)[1];

export class Discovery {
  constructor(library, importer, research, timezone, { search = searchDiscoveries, clock = Date.now, scheduleInterval = 15_000 } = {}) {
    this.library = library;
    this.importer = importer;
    this.research = research;
    this.timezone = timezone;
    this.search = search;
    this.clock = clock;
    this.localTime = new Intl.DateTimeFormat('en-GB', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    this.store = new DiscoveryStore(library);
    this.store.interrupted();
    this.timer = setInterval(() => this.checkSchedule().catch(error =>
      console.error('Unable to check the discovery schedule.', cleanError(error))), scheduleInterval).unref();
  }

  dashboard() {
    const snapshot = this.store.dashboard(dayKey(this.clock(), this.timezone));
    const preferences = savedProfile(this.library);
    return { ...snapshot, profileReady: Object.values(preferences.fields).some(Boolean), query: preferences.query,
      mix: preferences.mix, timezone: this.timezone, schedule: this.schedule(snapshot.day, snapshot.today) };
  }

  run(id) { return this.store.contents(id); }

  async settings({ topic, model, effort, fast, language, insights = false }) {
    requireValue(typeof model === 'string' && !!model.trim(), '请选择总结模型。');
    requireValue(effort === null || typeof effort === 'string', '请选择思考强度。');
    requireValue(typeof fast === 'boolean', '请选择标准或 Fast。');
    const saved = savedProfile(this.library);
    const profile = discoveryProfile(this.store.papers(), topic, saved);
    if (insights) {
      profile.interpret = snapshot(saved);
      requireValue(profile.interpret, '请先填写并保存研究画像。', 409);
    }
    const choice = await this.research.choice({ model, effort, fast, language, explicitEffort: true });
    return { profile, choice };
  }

  async start(options, scheduled = null) {
    requireValue(!this.closed, 'PaperReading 正在退出，请稍后再试。', 503);
    const started = this.clock();
    const day = dayKey(started, this.timezone);
    this.store.checkStart(day);
    const { profile, choice } = await this.settings(options);
    requireValue(!this.closed, 'PaperReading 正在退出，请稍后再试。', 503);
    if (scheduled) {
      const current = this.library.setting(scheduleKey);
      requireValue(current?.enabled && current.revision === scheduled.revision &&
        day === scheduled.day && day === dayKey(this.clock(), this.timezone), '定时配置或日期已变化。', 409);
    }
    const id = this.store.start(day, options.topic, options.target, profile, choice, new Date(started).toISOString(), !!scheduled);
    this.launch(id);
    return this.run(id);
  }

  schedule(day = dayKey(this.clock(), this.timezone), today = this.store.forDay(day)) {
    const saved = this.library.setting(scheduleKey);
    if (!saved) return { enabled: false };
    const { revision, firstDay, failure, ...settings } = saved;
    const firstAvailable = today || failure?.day === day ? nextDay(day) : day;
    return { ...settings, nextDay: saved.enabled ? (firstDay > firstAvailable ? firstDay : firstAvailable) : null,
      error: saved.enabled && failure?.day === day ? failure.message : null };
  }

  async saveSchedule({ enabled, time, ...options }) {
    requireValue(!this.closed, 'PaperReading 正在退出，请稍后再试。', 503);
    if (enabled) {
      requireValue(typeof time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time), '请选择有效的每日启动时间。');
      await this.settings(options);
      requireValue(!this.closed, 'PaperReading 正在退出，请稍后再试。', 503);
      const timestamp = this.clock();
      const day = dayKey(timestamp, this.timezone);
      const firstDay = time > this.localTime.format(timestamp) ? day : nextDay(day);
      this.library.saveSetting(scheduleKey, { enabled, time, ...options, firstDay, revision: randomUUID() });
    } else {
      const saved = this.library.setting(scheduleKey);
      if (saved) this.library.saveSetting(scheduleKey, { ...saved, enabled: false, failure: null });
    }
    return this.schedule();
  }

  async checkSchedule() {
    if (this.closed || this.scheduling) return;
    const saved = this.library.setting(scheduleKey);
    if (!saved?.enabled) return;
    const timestamp = this.clock();
    const day = dayKey(timestamp, this.timezone);
    if (day < saved.firstDay || saved.failure?.day === day || this.localTime.format(timestamp) < saved.time ||
      this.store.forDay(day) || this.store.active()) return;
    this.scheduling = this.start(saved, { day, revision: saved.revision });
    try { await this.scheduling; }
    catch (error) {
      if (this.closed || this.store.forDay(day) || this.store.active() || day !== dayKey(this.clock(), this.timezone)) return;
      const current = this.library.setting(scheduleKey);
      if (current?.enabled && current.revision === saved.revision) {
        this.library.saveSetting(scheduleKey, { ...current, failure: { day, message: cleanError(error) } });
      }
    } finally { this.scheduling = null; }
  }

  resume(id) {
    requireValue(!this.closed, 'PaperReading 正在退出，请稍后再试。', 503);
    this.store.resume(id);
    this.launch(id);
    return this.run(id);
  }

  launch(id) {
    const controller = new AbortController();
    this.controller = controller;
    this.worker = this.collect(id, controller.signal).finally(() => {
      this.controller = null;
      this.worker = null;
    });
    this.worker.catch(error => console.error('Discovery could not save its progress.', cleanError(error)));
  }

  async collect(id, signal) {
    try {
      let run = this.store.details(id);
      if (run.status === 'searching') {
        const result = await this.search({
          profile: json(run.profile, {}), papers: this.store.papers(), topic: run.topic, day: run.day,
          target: run.target, signal,
        });
        signal.throwIfAborted();
        this.store.saveCandidates(id, result.candidates, result.warnings, result.screened, result.missing);
      }
      run = this.store.details(id);
      while (run.imported < run.target) {
        signal.throwIfAborted();
        const candidate = this.store.next(id);
        if (!candidate) break;
        try {
          const imported = await this.importCandidate(run, candidate, signal);
          if (imported.existing) this.store.mark(id, candidate.position, 'duplicate');
        } catch (error) {
          signal.throwIfAborted();
          this.store.mark(id, candidate.position, 'failed', cleanError(error));
        }
        this.research.pumpGenerations();
        run = this.store.details(id);
      }
      signal.throwIfAborted();
      if (!run.imported && run.failed) throw new AppError('候选论文的公开 PDF 尚未收录成功。你可以恢复这次调研。', 502);
      this.store.finish(id, 'completed', new Date(this.clock()).toISOString());
    } catch (error) {
      if (signal.aborted) this.store.finish(id, 'paused', null, '调研已暂停，可以继续。');
      else this.store.finish(id, 'failed', new Date(this.clock()).toISOString(), cleanError(error));
    }
  }

  async importCandidate(run, candidate, signal) {
    if (this.library.titled(candidate.title)) return { existing: true };
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(50_000)]);
    let error;
    for (const link of candidate.links) {
      if (deadline.aborted) break;
      try {
        return await this.importer.add(link, null, candidate.title, { allowFallback: false, signal: deadline, candidate,
          onNew: (paperId, metadata, extracted) => this.store.imported(run, candidate.position, paperId, metadata, extracted) });
      } catch (failure) { error = failure; }
    }
    signal.throwIfAborted();
    if (deadline.aborted) throw new AppError('公开 PDF 下载或提取超时。', 504);
    throw error || new AppError('没有可下载的公开 PDF 来源。', 422);
  }

  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.controller?.abort();
    await Promise.allSettled([this.worker, this.scheduling]);
  }
}
