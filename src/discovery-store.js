import { randomUUID } from 'node:crypto';
import { translate } from '../public/localization.js';
import { json, requireValue } from './util.js';

const runQuery = `
  SELECT d.*, (SELECT COUNT(*) FROM discovery_candidates c WHERE c.run_id = d.id) AS candidates,
    (SELECT COUNT(*) FROM discovery_candidates c WHERE c.run_id = d.id AND c.status = 'imported') AS imported,
    (SELECT COUNT(*) FROM discovery_candidates c WHERE c.run_id = d.id AND c.status = 'failed') AS failed,
    (SELECT COUNT(*) FROM discovery_candidates c WHERE c.run_id = d.id AND c.status = 'duplicate') AS duplicates
  FROM discovery_runs d
`;

function mapRun(row) {
  if (!row) return null;
  const profile = json(row.profile, {});
  return { id: row.id, day: row.day, status: row.status, topic: row.topic, target: row.target, scheduled: Boolean(row.scheduled),
    model: row.model, effort: row.effort, tier: row.tier, language: row.language, createdAt: row.created_at, finishedAt: row.finished_at,
    error: row.error, warnings: json(row.warnings, []), folderId: row.folder_id,
    imported: row.imported, failed: row.failed, duplicates: row.duplicates, candidates: row.candidates,
    insights: !!profile.interpret, screened: profile.screened, missing: profile.missing, mix: profile.mix,
    liked: profile.liked, disliked: profile.disliked, queries: profile.queries || [] };
}

export class DiscoveryStore {
  constructor(library) { this.library = library; }

  papers() {
    return this.library.all(`SELECT p.title, p.reaction, p.preference_note AS preferenceNote, p.doi, p.source_url AS sourceUrl,
      p.pdf_url AS pdfUrl, substr(s.approach,1,320) AS approach FROM papers p LEFT JOIN summaries s ON p.summary_id=s.id
      ORDER BY p.added_at DESC, p.rowid DESC`);
  }

  interrupted() {
    this.library.run(`UPDATE discovery_runs SET status = 'paused', error = '上次调研已暂停，可以继续。'
      WHERE status IN ('searching', 'collecting')`);
  }

  active() {
    return this.library.get("SELECT id FROM discovery_runs WHERE status IN ('searching', 'collecting')") || null;
  }

  forDay(day) {
    return mapRun(this.library.get(runQuery + ' WHERE d.day = ?', day));
  }

  dashboard(day) {
    const ratings = this.library.get(`
      SELECT COUNT(*) AS total, COUNT(CASE WHEN reaction = 'like' THEN 1 END) AS liked,
        COUNT(CASE WHEN reaction = 'dislike' THEN 1 END) AS disliked FROM papers
    `);
    const history = this.library.all(runQuery + ' ORDER BY d.day DESC LIMIT 60').map(mapRun);
    return { day, ratings, today: this.forDay(day), activeId: this.active()?.id || null, history };
  }

  contents(id) {
    const run = this.details(id);
    const items = this.library.all(`
      SELECT c.record, c.status, c.paper_id, c.error, j.status AS summary_status
      FROM discovery_candidates c LEFT JOIN summary_jobs j ON j.id = (
        SELECT id FROM summary_jobs WHERE paper_id = c.paper_id ORDER BY created_at DESC, rowid DESC LIMIT 1
      ) WHERE c.run_id = ? AND c.status <> 'pending' ORDER BY c.position
    `, id).map(row => {
      const record = json(row.record, {});
      return { title: record.title, reason: record.reason, source: record.links?.[0], provider: record.provider, publishedAt: record.publishedAt,
        status: row.status, paperId: row.paper_id, summaryStatus: row.summary_status, error: row.error };
    });
    return { ...mapRun(run), items };
  }

  details(id) {
    const row = this.library.get(runQuery + ' WHERE d.id = ?', id);
    requireValue(row, '找不到这次调研。', 404);
    return row;
  }

  checkStart(day) {
    requireValue(!this.forDay(day), '今天已提交调研，可以查看进度或恢复本次调研。', 409);
    requireValue(!this.active(), '已有一次调研正在运行。', 409);
  }

  start(day, topic, target, profile, choice, timestamp, scheduled) {
    return this.library.transaction(() => {
      this.checkStart(day);
      const id = randomUUID();
      this.library.run(`
        INSERT INTO discovery_runs (id, day, status, topic, target, profile, model, effort, tier, language, created_at, scheduled)
        VALUES (?, ?, 'searching', ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `, id, day, topic, target, JSON.stringify(profile), choice.model, choice.effort, choice.tier, choice.language, timestamp, Number(scheduled));
      return id;
    });
  }

  resume(id) {
    return this.library.transaction(() => {
      const run = this.details(id);
      requireValue(['paused', 'failed'].includes(run.status), '这次调研当前无法恢复。', 409);
      requireValue(!this.active(), '已有一次调研正在运行。', 409);
      if (run.status === 'failed') this.library.run("UPDATE discovery_candidates SET status = 'pending', error = NULL WHERE run_id = ? AND status = 'failed'", id);
      this.library.run('UPDATE discovery_runs SET status = ?, error = NULL, finished_at = NULL WHERE id = ?',
        run.candidates ? 'collecting' : 'searching', id);
    });
  }

  saveCandidates(id, candidates, warnings, screened, missing) {
    this.library.transaction(() => {
      const insert = this.library.db.prepare('INSERT INTO discovery_candidates (run_id, position, record) VALUES (?, ?, ?)');
      candidates.forEach((record, position) => insert.run(id, position, JSON.stringify(record)));
      const profile = json(this.details(id).profile, {});
      this.library.run("UPDATE discovery_runs SET status = 'collecting', warnings = ?, profile = ? WHERE id = ?",
        JSON.stringify(warnings), JSON.stringify({ ...profile, screened, missing }), id);
    });
  }

  next(id) {
    const row = this.library.get("SELECT position, record FROM discovery_candidates WHERE run_id = ? AND status = 'pending' ORDER BY position LIMIT 1", id);
    return row ? { ...json(row.record, {}), position: row.position } : null;
  }

  mark(id, position, status, error = null) {
    this.library.run("UPDATE discovery_candidates SET status = ?, error = ? WHERE run_id = ? AND position = ? AND status = 'pending'",
      status, error, id, position);
  }

  imported(run, position, paperId, metadata, extracted) {
    requireValue(metadata.abstract.trim() || extracted?.pages?.some(page => page.trim()), '这篇论文缺少可用于总结的正文或摘要。', 422);
    let folderId = this.library.get('SELECT folder_id FROM discovery_runs WHERE id = ?', run.id).folder_id;
    if (!folderId) {
      const name = translate(run.language, 'discovery.name');
      const folder = this.library.get('SELECT folder_id AS id FROM discovery_runs WHERE folder_id IS NOT NULL ORDER BY created_at DESC LIMIT 1') ||
        this.library.get('SELECT id FROM folders WHERE parent_id IS NULL AND name = ? COLLATE NOCASE', name);
      folderId = folder?.id || randomUUID();
      if (!folder) this.library.run('INSERT INTO folders VALUES (?, NULL, ?)', folderId, name);
      this.library.run('UPDATE discovery_runs SET folder_id = ? WHERE id = ?', folderId, run.id);
    }
    this.library.run('INSERT OR IGNORE INTO paper_folders VALUES (?, ?)', paperId, folderId);
    const jobId = this.library.insertSummaryJob({ paperId }, run);
    const { interpret } = json(run.profile, {});
    if (interpret) this.library.insertInsight(paperId, interpret, run);
    const written = this.library.run(`
      UPDATE discovery_candidates SET status = 'imported', paper_id = ?, job_id = ?, error = NULL
      WHERE run_id = ? AND position = ? AND status = 'pending'
    `, paperId, jobId, run.id, position);
    requireValue(written.changes === 1, '候选论文已处理。', 409);
  }

  finish(id, status, timestamp, error = null) {
    this.library.run('UPDATE discovery_runs SET status = ?, finished_at = ?, error = ? WHERE id = ?', status, timestamp, error, id);
  }
}
