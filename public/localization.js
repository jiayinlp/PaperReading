import en from './locales/en.js';
import zhCN from './locales/zh-CN.js';

const messages = { en, 'zh-CN': zhCN };
const plurals = new Intl.PluralRules('en');

export function chooseLocale(preferences, fallback = 'en') {
  for (const language of preferences) {
    if (/^zh(?:-|$)/i.test(language)) return 'zh-CN';
    if (/^en(?:-|$)/i.test(language)) return 'en';
  }
  return fallback;
}

export function requestLocale(header = '') {
  const preferences = header.split(',').map(part => {
    const [language, quality] = part.trim().split(/\s*;\s*/);
    return { language, weight: quality?.startsWith('q=') ? Number(quality.slice(2)) : 1 };
  }).filter(item => item.weight > 0).sort((a, b) => b.weight - a.weight);
  return chooseLocale(preferences.map(item => item.language), 'zh-CN');
}

export function interpolate(template, values) {
  return template.replace(/\{(\w+)\}/g, (placeholder, key) =>
    Object.hasOwn(values, key) ? String(values[key]) : placeholder);
}

export function translate(locale, key, values = {}) {
  const catalog = Object.hasOwn(messages, locale) ? messages[locale] : en;
  const entry = catalog[key] ?? en[key] ?? key;
  const template = typeof entry === 'string' ? entry : entry[plurals.select(values.count)] ?? entry.other;
  return interpolate(template, values);
}
