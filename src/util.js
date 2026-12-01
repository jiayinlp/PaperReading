import { createHash } from 'node:crypto';

export class AppError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function requireValue(condition, message, status) {
  if (!condition) throw new AppError(message, status);
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function excerpt(text, limit) {
  return text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '');
}

export function json(value, fallback) {
  try {
    return JSON.parse(value) ?? fallback;
  } catch {
    return fallback;
  }
}

export function cleanError(error) {
  return String(error?.message || error || '操作失败').replace(/\s+/g, ' ').trim().slice(0, 600);
}

export function label(value, max = 120) {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ').slice(0, max) : '';
}

export function paperTitleKey(title) {
  if (typeof title !== 'string') return '';
  const key = title.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}\p{M}+#±]+/gu, '');
  return /^(?:untitled|untitledpaper|article|paper|fulltext|document|未知标题|未命名论文)$/.test(key) ? '' : key;
}
