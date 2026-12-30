import { bootstrapApplication } from '@angular/platform-browser';
import { App } from './app/app';
import { appConfig } from './app/app.config';
import { LANGUAGE_HINT_KEY, languageHint, setLanguage } from './app/core/i18n/i18n';
import { applyThemeHint } from './app/core/theme/theme.service';

function deviceStore(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null; // blocked site data
  }
}

function languageOfLastSession(store: Storage | null): string | null {
  try {
    return store?.getItem(LANGUAGE_HINT_KEY) ?? null;
  } catch {
    return null;
  }
}

// colours and language of the last session before the first paint, not after the settings arrive
const device = deviceStore();
applyThemeHint(document, device);
setLanguage(languageHint(languageOfLastSession(device)));

bootstrapApplication(App, appConfig).catch((err) => console.error(err));
