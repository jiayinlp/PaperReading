import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { downloadPaper, fetchResource, identifySource, makeMetadata } from './source.js';
import { extractPdf } from './pdf.js';
import { paperTitleKey, requireValue, sha256 } from './util.js';

function checkTitle(actual, expected) {
  requireValue(!expected || paperTitleKey(actual) === paperTitleKey(expected),
    '来源提供的标题是《' + actual + '》，请核对是否为目标论文。', 409);
}

export class Importer {
  constructor(library, { get, extract = extractPdf } = {}) {
    this.library = library;
    this.get = get;
    this.extract = extract;
    this.pending = new Map();
  }

  async add(input, folderId, expectedTitle, options = {}) {
    options.signal?.throwIfAborted();
    if (folderId) this.library.folder(folderId);
    const source = identifySource(input);
    const existing = this.library.titled(expectedTitle) || this.library.aliased(source.aliases);
    if (existing && expectedTitle) checkTitle(this.library.paper(existing).title, expectedTitle);
    let result = { id: existing, existing: true };
    if (!existing) {
      const key = JSON.stringify([source.key, paperTitleKey(expectedTitle)]);
      const running = this.pending.get(key);
      if (running) result = { ...await running, existing: true };
      else {
        const task = this.collect(source, expectedTitle, options);
        this.pending.set(key, task);
        try { result = await task; } finally { this.pending.delete(key); }
      }
    }
    if (folderId) this.library.place([result.id], 'copy', folderId);
    return { paper: this.library.paper(result.id), existing: result.existing };
  }

  async collect(source, expectedTitle, { signal, allowFallback = true, onNew } = {}) {
    const get = signal ? (url, options) => (this.get || fetchResource)(url, { ...options, signal }) : this.get;
    const download = await downloadPaper(source, get, allowFallback);
    signal?.throwIfAborted();
    const digest = sha256(download.bytes);
    const existing = this.library.matchPaper({ aliases: download.aliases, digest });
    if (existing) {
      if (expectedTitle) checkTitle(this.library.paper(existing).title, expectedTitle);
      return this.library.registerPaper(download, digest, null, null);
    }
    const temporary = join(this.library.pdfDirectory, '.' + randomUUID() + '.pdf');
    try {
      await writeFile(temporary, download.bytes, { mode: 0o600, flag: 'wx' });
      const extracted = await this.extract(temporary, this.library.directory).catch(() => null);
      signal?.throwIfAborted();
      const metadata = makeMetadata(download, extracted);
      checkTitle(metadata.title, expectedTitle);
      return this.library.registerPaper(download, digest, metadata, extracted, temporary, onNew);
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
