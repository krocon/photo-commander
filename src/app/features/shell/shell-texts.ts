import { translatable } from '../../core/i18n/i18n';
import { SHELL_TEXTS_DE } from './shell-texts.de';

const EN = {
  copied: 'Path copied.',
  notCopied: 'The path could not be copied.',
  restarted: 'The server was started again.',
  reload: 'Load page again',
} as const;

export type ShellTextsEn = typeof EN;
export const SHELL_TEXTS = translatable('shell', EN, { de: SHELL_TEXTS_DE });
