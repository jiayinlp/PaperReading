import { chooseLocale, translate } from './localization.js';

const key = 'paperreading.language';

function savedLocale() {
  try { return localStorage.getItem(key); } catch { return null; }
}

const urlLocale = new URLSearchParams(location.search).get('lang');
export const locale = chooseLocale([urlLocale, savedLocale(), ...(navigator.languages || [navigator.language])].filter(Boolean));
export const t = (name, values) => translate(locale, name, values);

export function localizeDocument() {
  document.documentElement.lang = locale;
  const attributes = [['data-i18n-label', 'aria-label'], ['data-i18n-title', 'title'],
    ['data-i18n-placeholder', 'placeholder']];
  for (const element of document.querySelectorAll('[data-i18n]')) element.textContent = t(element.dataset.i18n);
  for (const [marker, attribute] of attributes) {
    for (const element of document.querySelectorAll('[' + marker + ']')) {
      element.setAttribute(attribute, t(element.getAttribute(marker)));
    }
  }
}

export function changeLocale(next) {
  const url = new URL(location.href);
  try {
    localStorage.setItem(key, next);
    url.searchParams.delete('lang');
  } catch {
    url.searchParams.set('lang', next);
  }
  if (url.href !== location.href) history.replaceState(history.state, '', url);
  location.reload();
}
