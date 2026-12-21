import { randomUUID } from 'node:crypto';
import { mkdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { translate } from '../public/localization.js';
import { checkCitationPages } from './citations.js';
import { abstractSnapshot } from './reading.js';
import { insightKey, savedProfile, snapshot } from './profile.js';
import { publicationDate, publicationFallback } from './publication.js';
import { parseSynthesis } from './synthesis.js';
import { AppError, json, label, paperTitleKey, requireValue } from './util.js';

const now = () => new Date().toISOString();
const active = state => state === 'running' || state === 'queued';
const latestPaperJob = `LEFT JOIN summary_jobs j ON j.id = (
  SELECT id FROM summary_jobs WHERE paper_id = p.id ORDER BY created_at DESC, rowid DESC LIMIT 1
)`;
const latestSynthesisJob = `LEFT JOIN summary_jobs j ON j.id = (
  SELECT id FROM summary_jobs WHERE synthesis_id = g.id ORDER BY created_at DESC, rowid DESC LIMIT 1
)`;
const taskRows = `
  SELECT j.*, COALESCE(p.title, NULLIF(g.focus, '')) AS title,
    CASE WHEN j.paper_id IS NULL THEN g.result_id ELSE p.summary_id END AS current_result_id,
    json_array_length(g.paper_ids) AS paper_count, g.mode AS synthesis_mode, g.insight_paper_id,
    json_extract(g.research_profile,'$.key') AS profile_key,
    EXISTS (SELECT 1 FROM summary_jobs a WHERE a.status IN ('queued', 'running')
      AND (a.paper_id = j.paper_id OR a.synthesis_id = j.synthesis_id)) AS busy
  FROM summary_jobs j LEFT JOIN papers p ON p.id = j.paper_id LEFT JOIN synthesis_groups g ON g.id = j.synthesis_id
`;

function mapPaper(row) {
  return {
    id: row.id,
    title: row.title,
    authors: json(row.authors, []),
    sourceUrl: row.source_url,
    pdfUrl: row.pdf_url,
    doi: row.doi,
    addedAt: row.added_at,
    publishedAt: row.published_at,
    pageCount: row.page_count,
    reaction: row.reaction ?? null,
    preferenceNote: row.preference_note || '',
    summaryId: row.summary_id,
    summaryStatus: row.job_status || (row.summary_id ? 'completed' : 'none'),
    summaryTier: row.job_tier ?? null,
    folders: json(row.folders, []),
  };
}

// Keep long replies and citation anchors out of the cross-paper history.
function chatPreview(turn, query, title) {
  const parts = [turn.question, ...json(turn.citations, []).flatMap(c => [c.note, c.quote]), turn.answer].filter(Boolean);
  const needle = query.toLowerCase();
  const duplicate = turn.question && label(turn.question, 34) === title;
  const text = (needle && parts.find(part => part.toLowerCase().includes(needle))) ||
    (duplicate && turn.answer) || parts[0] || '';
  const index = Math.max(0, text.toLowerCase().indexOf(needle));
  const start = Math.max(0, index - 40);
  const end = start + Math.max(160, needle.length + 65);
  return (start ? '…' : '') + text.slice(start, end).replace(/\s+/g, ' ').trim() + (text.length > end ? '…' : '');
}

function mapSession(row) {
  return row && {
    id: row.id,
    paperId: row.paper_id,
    parentId: row.parent_id,
    title: row.title,
    threadId: row.thread_id,
    contextKey: row.context_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTurn(row) {
  return row && {
    id: row.id,
    sessionId: row.session_id,
    position: row.position,
    question: row.question,
    citations: json(row.citations, []),
    answer: row.answer,
    status: row.status,
    model: row.model,
    tier: row.tier,
    effort: row.effort,
    contextKey: row.context_key,
    threadId: row.thread_id,
    turnId: row.turn_id,
    includedContext: !!row.included_context,
    error: row.error,
    createdAt: row.created_at,
  };
}

function mapJob(row) {
  return row && {
    id: row.id,
    paperId: row.paper_id,
    synthesisId: row.synthesis_id,
    readingPaperId: row.reading_paper_id,
    model: row.model,
    tier: row.tier,
    effort: row.effort,
    language: row.language,
    status: row.status,
    threadId: row.thread_id,
    turnId: row.turn_id,
    error: row.error,
    comment: row.comment,
    baseResultId: row.base_result_id,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}

function mapTask(row, language) {
  const { threadId, turnId, baseResultId, ...job } = mapJob(row);
  return { ...job, mode: row.synthesis_mode, insightPaperId: row.insight_paper_id, profileKey: row.profile_key,
    title: row.synthesis_mode === 'profile' ? translate(language, 'profile.draft') : row.title ?? translate(language, 'synthesis.titleCount', { count: row.paper_count }),
    paperCount: row.paper_count ?? 1, resultId: row.current_result_id,
    canRetry: row.status === 'failed' && !row.busy && baseResultId === row.current_result_id,
    canRerun: row.synthesis_mode !== 'profile' && row.status === 'completed' && !row.busy && !!row.current_result_id };
}

function mapAnnotation(row) {
  return { id: row.id, quote: row.quote, note: row.note, anchors: json(row.anchors, []),
    createdAt: row.created_at, updatedAt: row.updated_at };
}

export class Library {
  constructor(directory) {
    this.directory = directory;
    this.pdfDirectory = join(directory, 'pdfs');
    mkdirSync(this.pdfDirectory, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(directory, 'library.sqlite3'));
    this.db.exec(`
      PRAGMA foreign_keys = ON;
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 6000;
      CREATE TABLE IF NOT EXISTS papers (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE, title TEXT NOT NULL,
        authors TEXT NOT NULL, affiliations TEXT NOT NULL, abstract TEXT NOT NULL,
        source_url TEXT NOT NULL, pdf_url TEXT NOT NULL, doi TEXT NOT NULL,
        page_count INTEGER NOT NULL, pages TEXT NOT NULL, added_at TEXT NOT NULL,
        summary_id TEXT
      );
      CREATE TABLE IF NOT EXISTS paper_aliases (
        alias TEXT PRIMARY KEY, paper_id TEXT NOT NULL REFERENCES papers(id)
      );
      CREATE TABLE IF NOT EXISTS folders (
        id TEXT PRIMARY KEY, parent_id TEXT REFERENCES folders(id), name TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS folders_by_parent ON folders(COALESCE(parent_id, ''), name COLLATE NOCASE);
      CREATE TABLE IF NOT EXISTS paper_folders (
        paper_id TEXT NOT NULL REFERENCES papers(id), folder_id TEXT NOT NULL REFERENCES folders(id),
        PRIMARY KEY (paper_id, folder_id)
      );
      CREATE INDEX IF NOT EXISTS paper_folders_by_folder ON paper_folders(folder_id);
      CREATE TABLE IF NOT EXISTS summaries (
        id TEXT PRIMARY KEY, paper_id TEXT NOT NULL REFERENCES papers(id),
        scientific_question TEXT NOT NULL, approach TEXT NOT NULL,
        model TEXT NOT NULL, tier TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS summary_jobs (
        id TEXT PRIMARY KEY, paper_id TEXT NOT NULL UNIQUE REFERENCES papers(id),
        model TEXT NOT NULL, tier TEXT NOT NULL, status TEXT NOT NULL,
        thread_id TEXT, turn_id TEXT, error TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY, paper_id TEXT NOT NULL REFERENCES papers(id),
        parent_id TEXT REFERENCES sessions(id), title TEXT NOT NULL, thread_id TEXT,
        context_key TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_by_paper ON sessions(paper_id, updated_at);
      CREATE TABLE IF NOT EXISTS chat_turns (
        id TEXT NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id),
        position INTEGER NOT NULL, question TEXT NOT NULL, answer TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL, tier TEXT NOT NULL, status TEXT NOT NULL, context_key TEXT NOT NULL,
        thread_id TEXT, turn_id TEXT, included_context INTEGER NOT NULL DEFAULT 0,
        error TEXT, created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, id), UNIQUE (session_id, position)
      );
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS paper_annotations (
        id TEXT PRIMARY KEY, paper_id TEXT NOT NULL REFERENCES papers(id),
        quote TEXT NOT NULL, note TEXT NOT NULL, anchors TEXT NOT NULL,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS annotations_by_paper ON paper_annotations(paper_id, created_at);
    `);
    this.transaction(() => {
      const { user_version: version } = this.get('PRAGMA user_version');
      if (version < 1) {
        this.db.exec(`
          ALTER TABLE summaries ADD COLUMN effort TEXT;
          ALTER TABLE summary_jobs ADD COLUMN effort TEXT;
          ALTER TABLE chat_turns ADD COLUMN effort TEXT;
          PRAGMA user_version = 1;
        `);
      }
      if (version < 2) {
        this.db.exec("ALTER TABLE papers ADD COLUMN title_key TEXT NOT NULL DEFAULT ''");
        const update = this.db.prepare('UPDATE papers SET title_key = ? WHERE id = ?');
        for (const { id, title } of this.all('SELECT id, title FROM papers')) update.run(paperTitleKey(title), id);
        this.db.exec('CREATE INDEX papers_by_title_key ON papers(title_key); PRAGMA user_version = 2;');
      }
      if (version < 3) {
        this.db.exec("ALTER TABLE chat_turns ADD COLUMN citations TEXT NOT NULL DEFAULT '[]'; PRAGMA user_version = 3;");
      }
      if (version < 4) {
        this.db.exec("ALTER TABLE papers ADD COLUMN reaction TEXT CHECK (reaction IN ('like', 'dislike')); PRAGMA user_version = 4;");
      }
      if (version < 5) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS synthesis_groups (
            id TEXT PRIMARY KEY, cache_key TEXT NOT NULL UNIQUE, paper_ids TEXT NOT NULL,
            focus TEXT NOT NULL, result_id TEXT
          );
          CREATE TABLE IF NOT EXISTS synthesis_results (
            id TEXT PRIMARY KEY, synthesis_id TEXT NOT NULL REFERENCES synthesis_groups(id),
            body TEXT NOT NULL, created_at TEXT NOT NULL
          );
          CREATE TABLE summary_jobs_v5 (
            id TEXT PRIMARY KEY, paper_id TEXT REFERENCES papers(id), synthesis_id TEXT REFERENCES synthesis_groups(id),
            model TEXT NOT NULL, tier TEXT NOT NULL, effort TEXT,
            status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'completed', 'failed')),
            thread_id TEXT, turn_id TEXT, error TEXT, created_at TEXT NOT NULL, finished_at TEXT,
            comment TEXT NOT NULL DEFAULT '', base_result_id TEXT,
            CHECK ((paper_id IS NULL) <> (synthesis_id IS NULL))
          );
          INSERT INTO summary_jobs_v5 (id, paper_id, model, tier, effort, status, created_at, finished_at)
            SELECT s.id, s.paper_id, s.model, s.tier, s.effort, 'completed', s.created_at, s.created_at
            FROM summaries s WHERE NOT EXISTS (SELECT 1 FROM summary_jobs j WHERE j.id = s.id);
          INSERT INTO summary_jobs_v5 (id, paper_id, model, tier, effort, status, thread_id, turn_id, error,
             created_at, finished_at, base_result_id)
            SELECT j.id, j.paper_id, j.model, j.tier, j.effort, j.status, j.thread_id, j.turn_id, j.error,
              j.created_at, s.created_at, CASE WHEN j.status <> 'completed' THEN p.summary_id END
            FROM summary_jobs j JOIN papers p ON p.id = j.paper_id LEFT JOIN summaries s ON s.id = j.id;
          DROP TABLE summary_jobs;
          ALTER TABLE summary_jobs_v5 RENAME TO summary_jobs;
          CREATE INDEX summary_jobs_by_paper ON summary_jobs(paper_id, created_at DESC);
          CREATE INDEX summary_jobs_by_synthesis ON summary_jobs(synthesis_id, created_at DESC);
          CREATE UNIQUE INDEX active_job_per_paper ON summary_jobs(paper_id)
            WHERE paper_id IS NOT NULL AND status IN ('queued', 'running');
          CREATE UNIQUE INDEX active_job_per_synthesis ON summary_jobs(synthesis_id)
            WHERE synthesis_id IS NOT NULL AND status IN ('queued', 'running');
          PRAGMA user_version = 5;
        `);
      }
      if (version < 6) {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS discovery_runs (
            id TEXT PRIMARY KEY, day TEXT NOT NULL UNIQUE,
            status TEXT NOT NULL CHECK (status IN ('searching', 'collecting', 'completed', 'paused', 'failed')),
            topic TEXT NOT NULL, target INTEGER NOT NULL, profile TEXT NOT NULL,
            model TEXT NOT NULL, effort TEXT, tier TEXT NOT NULL, created_at TEXT NOT NULL,
            finished_at TEXT, error TEXT, warnings TEXT NOT NULL DEFAULT '[]',
            folder_id TEXT REFERENCES folders(id)
          );
          CREATE UNIQUE INDEX IF NOT EXISTS one_active_discovery ON discovery_runs((1))
            WHERE status IN ('searching', 'collecting');
          CREATE TABLE IF NOT EXISTS discovery_candidates (
            run_id TEXT NOT NULL REFERENCES discovery_runs(id), position INTEGER NOT NULL,
            record TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending'
              CHECK (status IN ('pending', 'imported', 'duplicate', 'failed')),
            paper_id TEXT REFERENCES papers(id), job_id TEXT REFERENCES summary_jobs(id), error TEXT,
            PRIMARY KEY (run_id, position)
          );
          PRAGMA user_version = 6;
        `);
      }
      if (version < 7) {
        if (!this.all('PRAGMA table_info(discovery_runs)').some(column => column.name === 'scheduled')) {
          this.db.exec('ALTER TABLE discovery_runs ADD COLUMN scheduled INTEGER NOT NULL DEFAULT 0 CHECK (scheduled IN (0, 1));');
        }
        this.db.exec('PRAGMA user_version = 7;');
      }
      if (version < 8) {
        for (const table of ['summary_jobs', 'discovery_runs']) {
          if (!this.all('PRAGMA table_info(' + table + ')').some(column => column.name === 'language')) {
            this.db.exec("ALTER TABLE " + table + " ADD COLUMN language TEXT NOT NULL DEFAULT 'zh-CN' CHECK (language IN ('en', 'zh-CN'));");
          }
        }
        this.db.exec('PRAGMA user_version = 8;');
      }
      if (version < 9) {
        if (!this.all('PRAGMA table_info(synthesis_groups)').some(column => column.name === 'mode')) {
          this.db.exec(`
            ALTER TABLE synthesis_groups ADD COLUMN mode TEXT NOT NULL DEFAULT 'overview';
            ALTER TABLE synthesis_groups ADD COLUMN screen_id TEXT REFERENCES synthesis_groups(id);
            ALTER TABLE synthesis_groups ADD COLUMN abstracts TEXT;
          `);
        }
        if (!this.all('PRAGMA table_info(summary_jobs)').some(column => column.name === 'reading_paper_id')) {
          this.db.exec('ALTER TABLE summary_jobs ADD COLUMN reading_paper_id TEXT REFERENCES papers(id)');
        }
        if (!this.all('PRAGMA table_info(papers)').some(column => column.name === 'has_text')) {
          this.db.exec(`ALTER TABLE papers ADD COLUMN has_text INTEGER NOT NULL DEFAULT 0;
            UPDATE papers SET has_text = EXISTS (SELECT 1 FROM json_each(pages) WHERE length(trim(value, char(9,10,12,13,32))) > 0);`);
        }
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS synthesis_readings (
            paper_id TEXT NOT NULL REFERENCES papers(id), focus TEXT NOT NULL, language TEXT NOT NULL,
            body TEXT NOT NULL, model TEXT NOT NULL, created_at TEXT NOT NULL,
            PRIMARY KEY (paper_id, focus, language)
          );
          PRAGMA user_version = 9;
        `);
      }
      if (version < 10) {
        for (const [table, name, type] of [
          ['papers', 'preference_note', "TEXT NOT NULL DEFAULT ''"],
          ['summaries', 'experiments', 'TEXT'], ['summaries', 'limitations', 'TEXT'],
          ['synthesis_groups', 'research_profile', 'TEXT'],
          ['synthesis_groups', 'insight_paper_id', 'TEXT REFERENCES papers(id)'],
        ]) {
          if (!this.all('PRAGMA table_info(' + table + ')').some(c => c.name === name)) {
            this.db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + type);
          }
        }
        this.db.exec(`CREATE INDEX IF NOT EXISTS insights_by_paper ON synthesis_groups(insight_paper_id)
          WHERE insight_paper_id IS NOT NULL;
          PRAGMA user_version = 10;`);
      }
      if (version < 11) {
        if (!this.all('PRAGMA table_info(papers)').some(column => column.name === 'published_at')) {
          this.db.exec('ALTER TABLE papers ADD COLUMN published_at TEXT');
        }
        // Use only local evidence during migration. Never substitute the library import date.
        const imported = new Map(this.all(`SELECT paper_id, json_extract(record, '$.provider') AS provider,
          json_extract(record, '$.publishedAt') AS publishedAt FROM discovery_candidates
          WHERE status = 'imported' AND json_valid(record)`).map(row => [row.paper_id, row]));
        const missing = this.db.prepare(`SELECT id, source_url,
          CASE WHEN json_valid(pages) THEN json_extract(pages, '$[0]') END AS front
          FROM papers WHERE published_at IS NULL`);
        const update = this.db.prepare('UPDATE papers SET published_at = ? WHERE id = ?');
        for (const row of missing.iterate()) {
          const date = publicationFallback(row.source_url, row.front, imported.get(row.id));
          if (date) update.run(date, row.id);
        }
        this.db.exec('PRAGMA user_version = 11');
      }
    });
  }

  close() { this.db.close(); }
  get(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  run(sql, ...args) { return this.db.prepare(sql).run(...args); }

  transaction(callback) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = callback();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  setting(key) { return json(this.get('SELECT value FROM settings WHERE key = ?', key)?.value, null); }
  saveSetting(key, value) {
    this.run('INSERT INTO settings VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(value));
  }

  list() {
    const papers = this.all(`
      SELECT p.id, p.title, p.authors, p.source_url, p.pdf_url, p.doi, p.added_at, p.published_at, p.page_count, p.reaction, p.preference_note, p.summary_id,
        j.status AS job_status, j.tier AS job_tier,
        (SELECT json_group_array(folder_id) FROM paper_folders WHERE paper_id = p.id) AS folders
      FROM papers p ${latestPaperJob} ORDER BY p.added_at DESC, p.id DESC
    `).map(mapPaper);
    const folders = this.all(`
      SELECT f.id, f.name, f.parent_id AS parentId, COUNT(pf.paper_id) AS count FROM folders f
      LEFT JOIN paper_folders pf ON pf.folder_id = f.id GROUP BY f.id ORDER BY f.name COLLATE NOCASE
    `);
    const insights = this.insightStatuses();
    const chats = new Map(this.all(`
      SELECT paper_id AS paperId, COUNT(*) AS sessionCount,
        CASE WHEN COUNT(*) = 1 THEN MIN(id) END AS onlySessionId
      FROM sessions s WHERE EXISTS (SELECT 1 FROM chat_turns WHERE session_id = s.id)
      GROUP BY paper_id
    `).map(row => [row.paperId, row]));
    for (const paper of papers) {
      const chat = chats.get(paper.id);
      paper.sessionCount = chat?.sessionCount || 0;
      paper.onlySessionId = chat?.onlySessionId || null;
      Object.assign(paper, insights.get(paper.id));
    }
    const profile = savedProfile(this);
    return { papers, folders, profileKey: snapshot(profile)?.key ?? null };
  }

  paper(id) {
    const row = this.get(`
      SELECT p.id, p.title, p.authors, p.affiliations, p.abstract, p.source_url, p.pdf_url, p.doi,
        p.added_at, p.published_at, p.page_count, p.reaction, p.preference_note, p.has_text, p.summary_id,
        j.status AS job_status, j.tier AS job_tier, j.error AS job_error,
        s.scientific_question, s.approach, s.experiments, s.limitations, s.model, s.tier, s.effort, s.created_at AS summarized_at,
        (SELECT json_group_array(folder_id) FROM paper_folders WHERE paper_id = p.id) AS folders
      FROM papers p
      ${latestPaperJob} LEFT JOIN summaries s ON s.id = p.summary_id WHERE p.id = ?
    `, id);
    requireValue(row, '找不到这篇论文。', 404);
    return {
      ...mapPaper(row),
      affiliations: json(row.affiliations, []),
      abstract: row.abstract,
      hasText: !!row.has_text,
      ...this.insightStatuses([id]).get(id),
      insights: this.insights(id),
      summaryError: row.job_error,
      summary: row.summary_id ? {
        id: row.summary_id, scientificQuestion: row.scientific_question, approach: row.approach,
        experiments: row.experiments, limitations: row.limitations,
        model: row.model, tier: row.tier, effort: row.effort, createdAt: row.summarized_at,
      } : null,
    };
  }

  content(id) {
    const row = this.get('SELECT digest, pages FROM papers WHERE id = ?', id);
    requireValue(row, '找不到这篇论文。', 404);
    return { path: join(this.pdfDirectory, row.digest + '.pdf'), pages: json(row.pages, []) };
  }

  setReaction(id, reaction, note) {
    requireValue(reaction === null || reaction === 'like' || reaction === 'dislike', '请选择 Like、Dislike 或取消选择。');
    requireValue(note === undefined || (typeof note === 'string' && note.length <= 600), '偏好原因最多 600 字。');
    const saved = this.get(`UPDATE papers SET reaction = ?, preference_note = CASE
      WHEN ? IS NULL THEN '' WHEN ? IS NOT NULL THEN ? WHEN reaction = ? THEN preference_note ELSE '' END
      WHERE id = ? RETURNING id, reaction`, reaction, reaction, note ?? null, note?.trim() ?? null, reaction, id);
    requireValue(saved, '找不到这篇论文。', 404);
    return saved;
  }

  pdf(id) {
    const row = this.get('SELECT digest, title FROM papers WHERE id = ?', id);
    requireValue(row, '找不到这篇论文。', 404);
    return { path: join(this.pdfDirectory, row.digest + '.pdf'), title: row.title };
  }

  annotations(paperId) {
    requireValue(this.get('SELECT 1 AS present FROM papers WHERE id = ?', paperId), '找不到这篇论文。', 404);
    return this.all('SELECT * FROM paper_annotations WHERE paper_id = ? ORDER BY created_at, id', paperId).map(mapAnnotation);
  }

  saveAnnotation(paperId, citation) {
    const paper = this.get('SELECT page_count FROM papers WHERE id = ?', paperId);
    requireValue(paper, '找不到这篇论文。', 404);
    checkCitationPages([citation], paper.page_count);
    const id = randomUUID();
    const date = now();
    this.run('INSERT INTO paper_annotations VALUES (?, ?, ?, ?, ?, ?, ?)',
      id, paperId, citation.quote, citation.note, JSON.stringify(citation.anchors), date, date);
    return { id, ...citation, createdAt: date, updatedAt: date };
  }

  editAnnotation(paperId, id, note) {
    const row = this.get('UPDATE paper_annotations SET note = ?, updated_at = ? WHERE paper_id = ? AND id = ? RETURNING *',
      note, now(), paperId, id);
    requireValue(row, '找不到这条批注。', 404);
    return mapAnnotation(row);
  }

  removeAnnotation(paperId, id) {
    requireValue(this.run('DELETE FROM paper_annotations WHERE paper_id = ? AND id = ?', paperId, id).changes, '找不到这条批注。', 404);
  }

  aliased(aliases) {
    for (const alias of aliases) {
      const row = this.get('SELECT paper_id FROM paper_aliases WHERE alias = ?', alias);
      if (row) return row.paper_id;
    }
    return null;
  }

  titled(title) {
    const key = paperTitleKey(title);
    if (!key) return null;
    return this.get('SELECT id FROM papers WHERE title_key = ? ORDER BY added_at, id LIMIT 1', key)?.id ?? null;
  }

  matchPaper({ digest, aliases = [] }) {
    // A publisher can reuse a landing page, DOI or PDF URL across versions.
    // Once we have the bytes, only identical bytes prove file identity.
    return digest ? this.get('SELECT id FROM papers WHERE digest = ?', digest)?.id : this.aliased(aliases);
  }

  registerPaper(download, digest, metadata, extracted, temporaryPdf, onNew) {
    return this.transaction(() => {
      const oldId = this.matchPaper({ digest });
      const similarId = oldId ? null : this.titled(metadata.title);
      const id = oldId || randomUUID();
      if (!oldId) {
        this.run(`
          INSERT INTO papers (id, digest, title, authors, affiliations, abstract, source_url,
            pdf_url, doi, page_count, pages, added_at, title_key, has_text, published_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, id, digest, metadata.title, JSON.stringify(metadata.authors), JSON.stringify(metadata.affiliations),
        metadata.abstract, download.canonical, download.pdfUrl, download.doi,
        extracted?.pageCount || 0, JSON.stringify(extracted?.pages || []), now(), paperTitleKey(metadata.title),
        extracted?.pages?.some(page => page.trim()) ? 1 : 0, publicationDate(metadata.publishedAt));
      }
      for (const alias of new Set(download.aliases)) {
        this.run('INSERT OR IGNORE INTO paper_aliases VALUES (?, ?)', alias, id);
      }
      if (!oldId) {
        onNew?.(id, metadata, extracted);
        renameSync(temporaryPdf, join(this.pdfDirectory, digest + '.pdf'));
      }
      return { id, existing: !!oldId, similarId };
    });
  }

  editPaper(id, { title, authors, abstract, affiliations, publishedAt }) {
    const date = publicationDate(publishedAt);
    requireValue(publishedAt == null || publishedAt === '' || (typeof publishedAt === 'string' && date),
      '请填写有效的发表时间，例如 2025、2025-06 或 2025-06-18。');
    requireValue(label(title, 600), '请输入论文标题。');
    requireValue(Array.isArray(authors) && Array.isArray(affiliations) && typeof abstract === 'string', '论文卡片格式有误。');
    const cleaned = authors.slice(0, 500).flatMap(author => {
      const name = label(author?.name);
      if (!name) return [];
      const units = Array.isArray(author.affiliations) ? author.affiliations : [];
      return [{ name, affiliations: [...new Set(units.map(value => label(value, 300)).filter(Boolean))] }];
    });
    const units = [...new Set(affiliations.map(value => label(value, 300)).filter(Boolean))];
    const cleanTitle = label(title, 600);
    const result = this.run(`UPDATE papers SET title = ?, authors = ?, abstract = ?, affiliations = ?, title_key = ?,
      published_at = CASE WHEN ? THEN ? ELSE published_at END WHERE id = ?`,
      cleanTitle, JSON.stringify(cleaned), abstract.trim().slice(0, 25_000), JSON.stringify(units), paperTitleKey(cleanTitle),
      Number(publishedAt !== undefined), date, id);
    requireValue(result.changes, '找不到这篇论文。', 404);
    return this.paper(id);
  }

  folder(id) {
    const folder = this.get('SELECT id, name, parent_id AS parentId FROM folders WHERE id = ?', id);
    requireValue(folder, '找不到这个目录。', 404);
    return folder;
  }

  saveFolder({ name, parentId = null }, id) {
    name = label(name, 100);
    requireValue(name, '请输入目录名称。');
    return this.transaction(() => {
      const parent = id ? this.folder(id).parentId : parentId;
      if (parent !== null) this.folder(parent);
      const existing = this.get('SELECT id FROM folders WHERE parent_id IS ? AND name = ? COLLATE NOCASE', parent, name);
      requireValue(!existing || existing.id === id, '同一级已有同名目录。', 409);
      if (id) this.run('UPDATE folders SET name = ? WHERE id = ?', name, id);
      else {
        id = randomUUID();
        this.run('INSERT INTO folders VALUES (?, ?, ?)', id, parent, name);
      }
      return this.folder(id);
    });
  }

  place(ids, mode, targetId, source = 'all') {
    requireValue(mode === 'copy' || mode === 'move', '请选择复制或移动。');
    requireValue(targetId || mode === 'move', '请选择目标目录。');
    return this.transaction(() => {
      if (targetId) this.folder(targetId);
      if (source !== 'all' && source !== 'unfiled') this.folder(source);
      for (const id of ids) {
        requireValue(this.get('SELECT 1 AS present FROM papers WHERE id = ?', id), '找不到选中的论文。', 404);
        if (mode === 'move') {
          if (source === 'all') this.run('DELETE FROM paper_folders WHERE paper_id = ?', id);
          else if (source !== 'unfiled' && source !== targetId) {
            this.run('DELETE FROM paper_folders WHERE paper_id = ? AND folder_id = ?', id, source);
          }
        }
        if (targetId) this.run('INSERT OR IGNORE INTO paper_folders VALUES (?, ?)', id, targetId);
      }
      return { count: ids.length };
    });
  }

  summaryPlan(ids, expected) {
    return ids.map(id => {
      const row = this.get(`
        SELECT p.summary_id, j.status FROM papers p ${latestPaperJob} WHERE p.id = ?
      `, id);
      requireValue(row, '找不到选中的论文。', 404);
      if (active(row.status)) return { id, state: 'pending' };
      if (row.summary_id && expected[id] !== row.summary_id) return { id, state: 'cached' };
      return { id, state: 'ready' };
    });
  }

  // Personal readings use one private group per paper and confirmed profile.
  // They share the job queue, but can never change papers.summary_id.
  insightStatuses(ids = null) {
    const rows = this.all(`SELECT g.insight_paper_id AS id, j.status AS insightStatus, j.id AS insightJobId
      FROM synthesis_groups g ${latestSynthesisJob}
      WHERE g.insight_paper_id IS NOT NULL ${ids ? 'AND g.insight_paper_id IN (SELECT value FROM json_each(?))' : ''}
      ORDER BY j.status IN ('running','queued'), j.created_at, j.rowid`, ...(ids ? [JSON.stringify(ids)] : []));
    return new Map(rows.map(({ id, ...value }) => [id, value]));
  }

  insights(id) {
    const key = snapshot(savedProfile(this))?.key;
    return this.all(`SELECT g.id, g.research_profile, j.status, j.error, r.id AS result_id, r.body,
      r.created_at, done.model, done.tier, done.effort
      FROM synthesis_groups g ${latestSynthesisJob}
      LEFT JOIN synthesis_results r ON r.id=g.result_id LEFT JOIN summary_jobs done ON done.id=g.result_id
      WHERE g.insight_paper_id=? ORDER BY j.created_at DESC, j.rowid DESC`, id).map(row => {
      const profile = json(row.research_profile, {});
      return { id: row.id, profileKey: profile.key, topics: profile.fields?.topics, current: key === profile.key, status: row.status, error: row.error,
        result: row.result_id ? { ...json(row.body, {}), id: row.result_id, createdAt: row.created_at,
          model: row.model, effort: row.effort, tier: row.tier } : null };
    });
  }

  latestDraft() {
    const row = this.get(`SELECT g.id FROM synthesis_groups g ${latestSynthesisJob}
      WHERE g.mode = 'profile' ORDER BY j.created_at DESC, j.rowid DESC LIMIT 1`);
    return row ? this.synthesis(row.id) : null;
  }

  summaryStatuses(ids) {
    const insights = this.insightStatuses(ids);
    return this.all(`
      SELECT p.id, p.summary_id AS summaryId, j.status AS summaryStatus, j.tier AS summaryTier
      FROM json_each(?) ids JOIN papers p ON p.id = ids.value ${latestPaperJob}
    `, JSON.stringify(ids)).map(row => Object.assign(row, insights.get(row.id)));
  }

  insertSummaryJob({ paperId = null, synthesisId = null }, choice, baseResultId = null, comment = '') {
    const jobId = randomUUID();
    this.run(`
      INSERT INTO summary_jobs (id, paper_id, synthesis_id, model, tier, effort, language, status, created_at, base_result_id, comment)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
    `, jobId, paperId, synthesisId, choice.model, choice.tier, choice.effort ?? null, choice.language ?? 'zh-CN', now(), baseResultId, comment);
    return jobId;
  }

  queueSummaries(ids, choice, expected, comment = '', profile = null) {
    return this.transaction(() => this.summaryPlan(ids, expected).map(item => {
      if (item.state === 'ready') {
        requireValue(choice, '请先选择可用的 Codex 模型。', 409);
        item.jobId = this.insertSummaryJob({ paperId: item.id }, choice, expected[item.id] ?? null, comment);
        item.state = 'queued';
      }
      if (profile) item.insight = this.insertInsight(item.id, profile, choice);
      return item;
    }));
  }

  summaryBoard({ status = 'all', kind = 'all', page = 1, language = 'zh-CN' } = {}) {
    const counts = this.get(`
      SELECT COUNT(*) AS total,
        COUNT(CASE WHEN status = 'running' THEN 1 END) AS running,
        COUNT(CASE WHEN status = 'queued' THEN 1 END) AS queued,
        COUNT(CASE WHEN status = 'completed' THEN 1 END) AS completed,
        COUNT(CASE WHEN status = 'failed' THEN 1 END) AS failed
      FROM summary_jobs
    `);
    const pageSize = 40;
    const rows = this.all(`${taskRows}
      WHERE (? = 'all' OR j.status = ? OR (? = 'active' AND j.status IN ('queued', 'running')))
        AND (? = 'all' OR (? = 'paper' AND j.paper_id IS NOT NULL) OR (? = 'synthesis' AND g.mode IN ('overview','screen','deep'))
          OR (? = 'personal' AND g.mode IN ('profile','insight')))
      ORDER BY j.created_at DESC, j.rowid DESC LIMIT ? OFFSET ?
    `, status, status, status, kind, kind, kind, kind, pageSize + 1, (page - 1) * pageSize);
    return { counts, tasks: rows.slice(0, pageSize).map(row => mapTask(row, language)), hasMore: rows.length > pageSize };
  }

  repeatSummary(id, action, { expected = null, choice, comment = '', language } = {}) {
    return this.transaction(() => {
      const row = this.get(`${taskRows} WHERE j.id = ?`, id);
      requireValue(row, '找不到这个总结任务。', 404);
      const job = mapJob(row);
      const retry = action === 'retry';
      requireValue(row.synthesis_mode !== 'profile' || retry, '请从研究画像页面重新整理。', 409);
      requireValue(retry ? job.status === 'failed' : job.status === 'completed', '任务当前状态不支持此操作。', 409);
      if (row.busy) return { state: 'pending' };
      requireValue(retry ? job.baseResultId === row.current_result_id : expected && expected === row.current_result_id,
        '已有更新的总结，请刷新后再操作。', 409);
      const settings = { ...(choice || job), language: retry ? job.language : language ?? job.language };
      const jobId = this.insertSummaryJob(job, settings, row.current_result_id, retry ? job.comment : comment);
      return { state: 'queued', jobId };
    });
  }

  synthesisPlan(cacheKey) {
    const group = this.get(`
      SELECT g.id, g.result_id, j.id AS job_id, j.status FROM synthesis_groups g ${latestSynthesisJob} WHERE g.cache_key = ?
    `, cacheKey);
    if (!group) return { state: 'ready' };
    return { id: group.id, jobId: group.job_id, state: active(group.status) ? 'pending' : group.result_id ? 'cached' : 'ready' };
  }

  screeningMaterials(ids) {
    const read = this.db.prepare('SELECT title, abstract FROM papers WHERE id = ?');
    return abstractSnapshot(ids.map(id => {
      const paper = read.get(id);
      requireValue(paper, '找不到选中的论文。', 404);
      return paper;
    }));
  }

  insertInsight(paperId, profile, choice) {
    const row = this.get('SELECT title FROM papers WHERE id = ?', paperId);
    requireValue(row, '找不到选中的论文。', 404);
    return this.insertGroup([paperId], row.title, insightKey(paperId, profile), choice, { mode: 'insight', profile });
  }

  queueSynthesis(paperIds, focus, cacheKey, choice, options = {}) {
    return this.transaction(() => this.insertGroup(paperIds, focus, cacheKey, choice, options));
  }

  insertGroup(paperIds, focus, cacheKey, choice, { mode = 'overview', screenId, abstracts, profile = null } = {}) {
    const plan = this.synthesisPlan(cacheKey);
    if (plan.state !== 'ready') return plan;
    requireValue(choice, '请先选择可用的 Codex 模型。', 409);
    const exists = this.db.prepare('SELECT 1 FROM papers WHERE id = ?');
    requireValue(paperIds.every(id => exists.get(id)), '找不到选中的论文。', 404);
    const id = plan.id || randomUUID();
    if (!plan.id) this.run(`INSERT INTO synthesis_groups (id, cache_key, paper_ids, focus, mode, screen_id, abstracts, research_profile, insight_paper_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, id, cacheKey, JSON.stringify(paperIds), focus, mode, screenId ?? null,
      abstracts ? JSON.stringify(abstracts) : null, profile ? JSON.stringify(profile) : null, mode === 'insight' ? paperIds[0] : null);
    const jobId = this.insertSummaryJob({ synthesisId: id }, choice);
    return { id, state: 'queued', jobId };
  }

  synthesis(id) {
    const group = this.get(`
      SELECT g.*, j.status, j.error, j.language, j.reading_paper_id, r.body, r.created_at AS saved_at, done.model, done.tier, done.effort
      FROM synthesis_groups g ${latestSynthesisJob}
      LEFT JOIN synthesis_results r ON r.id = g.result_id LEFT JOIN summary_jobs done ON done.id = g.result_id
      WHERE g.id = ?
    `, id);
    requireValue(group, '找不到这份论文归纳。', 404);
    const abstracts = json(group.abstracts, null);
    const profile = json(group.research_profile, null);
    const readingKey = profile?.key ? JSON.stringify(['profile', profile.key, group.focus]) : group.focus;
    const papers = this.all(`SELECT p.id, p.title, p.has_text, r.paper_id AS cached
      FROM json_each(?) ids JOIN papers p ON p.id = ids.value
      LEFT JOIN synthesis_readings r ON r.paper_id = p.id AND r.focus = ? AND r.language = ?
      ORDER BY ids.key`, group.paper_ids, readingKey, group.language)
      .map((paper, i) => ({ id: paper.id, title: paper.title, hasText: !!paper.has_text,
        ...(group.mode === 'deep' && { hasReading: !!paper.cached }), ...abstracts?.[i] }));
    const result = group.result_id ? { id: group.result_id, ...json(group.body, {}),
      createdAt: group.saved_at, model: group.model, tier: group.tier, effort: group.effort } : null;
    if (result && ['overview', 'deep'].includes(group.mode)) {
      // Protect pre-validation caches without rewriting the user's saved text.
      try { Object.assign(result, parseSynthesis(group.body, papers.length)); }
      catch { result.invalidCitations = true; }
    }
    let progress;
    if (group.mode === 'deep' && group.status !== 'completed') {
      progress = { count: papers.filter(paper => paper.hasReading).length, current: group.reading_paper_id };
    }
    return { id, mode: group.mode, screenId: group.screen_id, focus: group.focus, profile, readingKey, papers, result, progress,
      status: group.status, error: group.error };
  }

  reading(paperId, focus, language) {
    const row = this.get('SELECT * FROM synthesis_readings WHERE paper_id = ? AND focus = ? AND language = ?',
      paperId, focus, language);
    return row ? { ...json(row.body, {}), model: row.model, createdAt: row.created_at } : null;
  }

  trackReading(jobId, paperId) {
    this.run('UPDATE summary_jobs SET reading_paper_id = ? WHERE id = ?', paperId, jobId);
  }

  finishReading(job, focus, note) {
    // Commit the evidence and release the worker together. Chats can run
    // between papers, and retries can resume from the last saved paper.
    this.transaction(() => {
      this.run(`INSERT OR IGNORE INTO synthesis_readings VALUES (?, ?, ?, ?, ?, ?)`,
        job.readingPaperId, focus, job.language, JSON.stringify(note), job.model, now());
      this.run(`UPDATE summary_jobs SET status = 'queued', thread_id = NULL, turn_id = NULL, reading_paper_id = NULL
        WHERE id = ? AND status = 'running'`, job.id);
    });
  }

  synthesisEvidence(id) {
    const paper = this.get(`
      SELECT p.title, p.abstract, s.scientific_question, s.approach, s.experiments, s.limitations,
        CASE WHEN length(trim(p.abstract)) = 0 AND s.id IS NULL THEN
          (SELECT group_concat(text, char(10)) FROM
            (SELECT substr(value, 1, 2000) AS text FROM json_each(p.pages) WHERE length(trim(value)) > 0 LIMIT 2))
        END AS page_excerpt
      FROM papers p LEFT JOIN summaries s ON s.id = p.summary_id WHERE p.id = ?
    `, id);
    requireValue(paper, '找不到归纳所需的论文。', 404);
    return paper;
  }

  summaryJobs(status) {
    return this.all('SELECT * FROM summary_jobs WHERE status = ? ORDER BY created_at', status).map(mapJob);
  }

  claimNextSummary() {
    return mapJob(this.get(`
      UPDATE summary_jobs SET status = 'running'
      WHERE id = (SELECT id FROM summary_jobs WHERE status = 'queued' ORDER BY created_at, rowid LIMIT 1)
      RETURNING *
    `));
  }

  setQueuedSummarySpeed(ids, fastTiers) {
    return this.transaction(() => {
      const result = { changed: 0, already: 0, skipped: 0, unsupported: 0 };
      const read = this.db.prepare("SELECT id, model, tier FROM summary_jobs WHERE paper_id = ? AND status = 'queued'");
      const update = this.db.prepare('UPDATE summary_jobs SET tier = ? WHERE id = ?');
      for (const id of ids) {
        const job = read.get(id);
        if (!job) {
          result.skipped++;
          continue;
        }
        const tier = fastTiers ? fastTiers.get(job.model) : 'default';
        if (!tier) result.unsupported++;
        else if (tier === job.tier) result.already++;
        else {
          update.run(tier, job.id);
          result.changed++;
        }
      }
      return result;
    });
  }

  trackSummary(id, threadId, turnId = null) {
    this.run('UPDATE summary_jobs SET thread_id = ?, turn_id = ? WHERE id = ?', threadId, turnId, id);
  }

  storeSummary(job, answer) {
    this.transaction(() => {
      const current = this.get("SELECT id FROM summary_jobs WHERE id = ? AND status = 'running'", job.id);
      if (!current) return;
      const date = now();
      if (job.synthesisId) {
        this.run('INSERT INTO synthesis_results (id, synthesis_id, body, created_at) VALUES (?, ?, ?, ?)',
          job.id, job.synthesisId, JSON.stringify(answer), date);
        this.run('UPDATE synthesis_groups SET result_id = ? WHERE id = ?', job.id, job.synthesisId);
      } else {
        this.run(`
          INSERT INTO summaries (id, paper_id, scientific_question, approach, model, tier, effort, created_at, experiments, limitations)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, job.id, job.paperId, answer.scientificQuestion, answer.approach, job.model, job.tier, job.effort, date, answer.experiments ?? null, answer.limitations ?? null);
        this.run('UPDATE papers SET summary_id = ? WHERE id = ?', job.id, job.paperId);
      }
      this.run("UPDATE summary_jobs SET status = 'completed', error = NULL, finished_at = ? WHERE id = ?", date, job.id);
    });
  }

  failSummary(id, error) {
    this.run("UPDATE summary_jobs SET status = 'failed', error = ?, finished_at = ? WHERE id = ? AND status = 'running'", error, now(), id);
  }

  chatHistory({ paperId = null, query = '', page = 1 } = {}) {
    const size = 25;
    const paper = paperId && this.get('SELECT title FROM papers WHERE id = ?', paperId);
    requireValue(!paperId || paper, '找不到这篇论文。', 404);
    // Search literal text, including quotes and notes but never coordinates or internal IDs.
    // An empty query only needs the (session_id, position) index for the turn counts.
    const match = query ? `MAX(CASE WHEN instr(lower(t.question), lower($q))
      OR instr(lower(t.answer), lower($q))
      OR EXISTS (SELECT 1 FROM json_each(t.citations) c WHERE
        instr(lower(c.value ->> 'quote'), lower($q)) OR instr(lower(c.value ->> 'note'), lower($q)))
      THEN t.position END)` : 'NULL';
    const rows = this.all(`
      WITH turns AS (
        SELECT t.session_id, COUNT(*) AS turnCount, MAX(t.position) AS latest, ${match} AS hit
        FROM chat_turns t
        ${paperId ? 'WHERE t.session_id IN (SELECT id FROM sessions WHERE paper_id = $paper)' : ''}
        GROUP BY t.session_id
      )
      SELECT s.id, s.title, s.parent_id AS parentId, s.paper_id AS paperId, p.title AS paperTitle,
        s.updated_at AS updatedAt, turns.turnCount, turns.hit, turns.latest
      FROM turns JOIN sessions s ON s.id = turns.session_id JOIN papers p ON p.id = s.paper_id
      ${query ? 'WHERE turns.hit IS NOT NULL OR instr(lower(s.title), lower($q)) OR instr(lower(p.title), lower($q))' : ''}
      ORDER BY s.updated_at DESC, s.rowid DESC
    `, { ...(query && { $q: query }), ...(paperId && { $paper: paperId }) });
    const pages = Math.max(1, Math.ceil(rows.length / size));
    page = Math.min(page, pages);
    const detail = this.db.prepare(`
      SELECT t.id, t.question, t.answer, t.citations, last.model, last.status
      FROM chat_turns t JOIN chat_turns last ON last.session_id = t.session_id
      WHERE t.session_id = ? AND t.position = ? AND last.position = ?`);
    const items = rows.slice((page - 1) * size, page * size).map(({ hit, latest, ...session }) => {
      const turn = detail.get(session.id, hit ?? latest, latest);
      return { ...session, model: turn.model, status: turn.status, preview: chatPreview(turn, query, session.title),
        matchTurnId: hit == null ? null : turn.id };
    });
    return { items, total: rows.length, paperCount: new Set(rows.map(row => row.paperId)).size,
      page, pages, paperTitle: paper?.title ?? null };
  }

  sessions(paperId) {
    return this.all(`SELECT s.*, EXISTS (SELECT 1 FROM chat_turns WHERE session_id = s.id) AS has_messages
      FROM sessions s WHERE paper_id = ? ORDER BY updated_at DESC, s.rowid DESC`, paperId)
      .map(row => ({ ...mapSession(row), hasMessages: !!row.has_messages }));
  }

  session(id) {
    const session = mapSession(this.get('SELECT * FROM sessions WHERE id = ?', id));
    requireValue(session, '找不到这个会话。', 404);
    return session;
  }

  turns(sessionId) {
    return this.all('SELECT * FROM chat_turns WHERE session_id = ? ORDER BY position', sessionId).map(mapTurn);
  }

  activeChat(sessionId) {
    return mapTurn(this.get("SELECT * FROM chat_turns WHERE session_id = ? AND status IN ('queued', 'running')", sessionId));
  }

  saveSession(paperId, title, parentId = null, threadId = null, contextKey = '') {
    const id = randomUUID();
    const date = now();
    this.run(`
      INSERT INTO sessions (id, paper_id, parent_id, title, thread_id, context_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `, id, paperId, parentId, title, threadId, contextKey, date, date);
    return this.session(id);
  }

  renameSession(id, title) {
    const name = label(title, 100);
    requireValue(name, '请输入会话名称。');
    this.session(id);
    this.run('UPDATE sessions SET title = ? WHERE id = ?', name, id);
    return this.session(id);
  }

  saveBranch(parent, turns, threadId, language) {
    return this.transaction(() => {
      const title = translate(language, 'chat.branchTitle', { title: label(parent.title, 92) });
      const branch = this.saveSession(parent.paperId, title, parent.id, threadId, turns.at(-1)?.contextKey);
      for (const turn of turns) {
        this.run(`
          INSERT INTO chat_turns (id, session_id, position, question, answer, model, tier, effort, status,
            context_key, thread_id, turn_id, included_context, error, created_at, citations)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `, turn.id, branch.id, turn.position, turn.question, turn.answer, turn.model, turn.tier, turn.effort, turn.status,
        turn.contextKey, threadId, turn.turnId, Number(turn.includedContext), turn.error, turn.createdAt, JSON.stringify(turn.citations));
      }
      return branch;
    });
  }

  chatTurn(sessionId, id) {
    return mapTurn(this.get('SELECT * FROM chat_turns WHERE session_id = ? AND id = ?', sessionId, id));
  }

  queueChat(session, { id, question, model, tier, effort = null, contextKey, citations = [] }) {
    return this.transaction(() => {
      const existing = this.chatTurn(session.id, id);
      if (existing) return existing;
      requireValue(!this.activeChat(session.id), '当前会话有一条消息正在处理。', 409);
      const position = this.get('SELECT COALESCE(MAX(position), 0) + 1 AS next FROM chat_turns WHERE session_id = ?', session.id).next;
      const date = now();
      this.run(`
        INSERT INTO chat_turns (id, session_id, position, question, model, tier, effort, status, context_key, created_at, citations)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?)
      `, id, session.id, position, question, model, tier, effort, contextKey, date, JSON.stringify(citations));
      const defaultTitle = ['en', 'zh-CN'].some(language => session.title === translate(language, 'chat.newSession'));
      const title = position === 1 && defaultTitle ? label(question, 34) : session.title;
      this.run('UPDATE sessions SET updated_at = ?, title = ? WHERE id = ?', date, title, session.id);
      return this.chatTurn(session.id, id);
    });
  }

  chatJobs(status) {
    return this.all('SELECT * FROM chat_turns WHERE status = ? ORDER BY created_at', status).map(mapTurn);
  }

  claimNextChat() {
    return mapTurn(this.get(`
      UPDATE chat_turns SET status = 'running'
      WHERE rowid = (SELECT rowid FROM chat_turns WHERE status = 'queued' ORDER BY created_at, rowid LIMIT 1)
      RETURNING *
    `));
  }

  trackChat(turn, threadId, includedContext, turnId = null, contextKey = turn.contextKey) {
    this.transaction(() => {
      this.run('UPDATE sessions SET thread_id = ? WHERE id = ?', threadId, turn.sessionId);
      this.run('UPDATE chat_turns SET thread_id = ?, turn_id = ?, included_context = ?, context_key = ? WHERE session_id = ? AND id = ?',
        threadId, turnId, Number(includedContext), contextKey, turn.sessionId, turn.id);
    });
  }

  storeChat(turn, answer) {
    this.transaction(() => {
      const result = this.run("UPDATE chat_turns SET answer = ?, status = 'completed', error = NULL WHERE session_id = ? AND id = ? AND status = 'running'",
        answer, turn.sessionId, turn.id);
      if (result.changes) this.run('UPDATE sessions SET context_key = ?, updated_at = ? WHERE id = ?', turn.contextKey, now(), turn.sessionId);
    });
  }

  failChat(turn, error, status = 'failed') {
    if (status !== 'failed' && status !== 'interrupted') throw new AppError('会话状态有误。', 500);
    this.run("UPDATE chat_turns SET status = ?, error = ? WHERE session_id = ? AND id = ? AND status IN ('queued', 'running')",
      status, error, turn.sessionId, turn.id);
  }
}
