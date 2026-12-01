import assert from 'node:assert/strict';
import test from 'node:test';
import { dateLabel } from '../public/calendar.js';
import { chooseLocale, requestLocale, translate } from '../public/localization.js';
import en from '../public/locales/en.js';
import zhCN from '../public/locales/zh-CN.js';

test('both interface languages provide the same messages and substitution fields', () => {
  assert.deepEqual(Object.keys(en).sort(), Object.keys(zhCN).sort());
  const placeholders = message => [...new Set(message.match(/\{\w+\}/g))].sort();
  for (const [key, entry] of Object.entries(en)) {
    for (const variant of typeof entry === 'string' ? [entry] : Object.values(entry)) {
      assert.deepEqual(placeholders(variant), placeholders(zhCN[key]), key);
    }
  }
});

test('language preferences select the interface locale and localize counts and date labels', () => {
  assert.equal(chooseLocale(['fr-FR', 'en-GB']), 'en');
  assert.equal(chooseLocale(['zh-Hant', 'en-US']), 'zh-CN');
  assert.equal(chooseLocale(['es']), 'en');
  assert.equal(requestLocale('en;q=0.3, zh-CN;q=0.9'), 'zh-CN');
  assert.equal(requestLocale('en-US, zh-CN;q=0.3'), 'en');
  assert.equal(translate('en', 'library.count', { count: 1 }), '1 paper');
  assert.equal(translate('en', 'library.count', { count: 0 }), '0 papers');
  assert.equal(translate('zh-CN', 'library.count', { count: 2 }), '共 2 篇论文');
  assert.equal(dateLabel('month', '2026-12-01', 'en'), 'December 2026');
  assert.equal(dateLabel('month', '2026-12-01', 'zh-CN'), '2026年12月');
});
