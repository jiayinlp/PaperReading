import { execFile } from 'node:child_process';
import { access, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';

const run = promisify(execFile);
const script = fileURLToPath(new URL('./pdf-text.swift', import.meta.url));
const options = { maxBuffer: 18 * 1024 ** 2, timeout: 45_000 };
const builds = new Map();

async function pdfKitTool(directory) {
  const binary = join(directory, 'pdf-text-v1');
  if (!builds.has(directory)) {
    builds.set(directory, (async () => {
      try {
        await access(binary);
      } catch {
        const temporary = join(directory, `pdf-text-${randomUUID()}`);
        try {
          await run('/usr/bin/swiftc', ['-module-cache-path', join(directory, 'swift-cache'), script, '-o', temporary], options);
          await rename(temporary, binary);
        } finally {
          await rm(temporary, { force: true });
        }
      }
      return binary;
    })().catch(error => {
      builds.delete(directory);
      throw error;
    }));
  }
  return builds.get(directory);
}

export async function extractPdf(path, directory) {
  if (process.platform === 'darwin') {
    try {
      const tool = await pdfKitTool(directory);
      const { stdout } = await run(tool, [path], options);
      return JSON.parse(stdout);
    } catch {
      // Poppler can also handle extraction when the macOS toolchain is unavailable.
    }
  }
  const [{ stdout: content }, { stdout: info }] = await Promise.all([
    run('pdftotext', ['-enc', 'UTF-8', '-f', '1', '-l', '600', path, '-'], options),
    run('pdfinfo', [path], options).catch(() => ({ stdout: '' })),
  ]);
  const field = name => info.match(new RegExp(`^${name}:\\s*(.*)$`, 'mi'))?.[1]?.trim() || '';
  const pages = content.slice(0, 3_000_000).replace(/\f$/, '').split('\f').map(page => page.slice(0, 25_000));
  return { title: field('Title'), author: field('Author'), pageCount: Number(field('Pages')) || pages.length, pages };
}
