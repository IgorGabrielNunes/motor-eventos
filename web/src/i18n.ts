import { createI18n } from 'vue-i18n';
import en from './locales/en.json';
import ptBR from './locales/pt-BR.json';

export const LOCALES = { 'pt-BR': 'Português', en: 'English' } as const;
export type Locale = keyof typeof LOCALES;

export const i18n = createI18n({
  legacy: false,
  locale: (navigator.language.startsWith('en') ? 'en' : 'pt-BR') as Locale,
  fallbackLocale: 'pt-BR',
  messages: { 'pt-BR': ptBR, en },
});

/** Hoje mostra so a hora; antes disso, dia e hora. Sempre no fuso do navegador. */
export function formatMoment(value: string | null, locale: string): string {
  if (!value) return '–';
  const date = new Date(value);
  const today = date.toDateString() === new Date().toDateString();
  return new Intl.DateTimeFormat(locale, today ? { timeStyle: 'medium' } : { dateStyle: 'short', timeStyle: 'short' }).format(date);
}
