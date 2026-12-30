import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  Injectable,
  signal,
} from '@angular/core';
import { ACTION_LABELS_DE } from '../../core/actions/action-catalog.de';
import { ACTION_LABELS_EN } from '../../core/actions/action-catalog';
import { ActionService } from '../../core/actions/action.service';
import { locale } from '../../core/i18n/i18n';
import { DialogService } from '../../shared/dialog/dialog.service';
import { Modal } from '../../shared/dialog/modal';
import { Icon } from '../../shared/icon';
import { HELP_TEXTS } from '../help/help-texts';
import { hasWords, searchable, searchWords } from '../photos/photo-filter';
import { MENUS_TEXTS } from './menus-texts';

interface Entry {
  readonly id: string;
  readonly label: string;
  readonly group: string;
  readonly shortcut: string;
  readonly checked: boolean | undefined;
  /** What the search looks at: both languages, whatever the UI speaks. */
  readonly text: string;
}

/** What was run from the palette, the latest first; until the app is closed. */
@Injectable({ providedIn: 'root' })
export class RecentCommands {
  readonly ids: string[] = [];

  add(id: string): void {
    const i = this.ids.indexOf(id);
    if (i >= 0) this.ids.splice(i, 1);
    this.ids.unshift(id);
  }

  /** Place in the list, those never used behind all others. */
  rank(id: string): number {
    const i = this.ids.indexOf(id);
    return i < 0 ? Infinity : i;
  }
}

/**
 * Command palette: every action the app offers right now, with its shortcut; type to narrow, ↑/↓,
 * Enter runs (APG combobox with a listbox). The dialog closes first – the action runs where the
 * focus was. From comic-commander-tauri `features/menus/command-palette.ts`.
 */
@Component({
  selector: 'app-command-palette',
  imports: [Icon, Modal],
  templateUrl: './command-palette.html',
  styleUrl: './command-palette.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CommandPalette {
  protected readonly dialogs = inject(DialogService);
  private readonly actions = inject(ActionService);
  private readonly recent = inject(RecentCommands);
  protected readonly t = MENUS_TEXTS;
  protected readonly query = signal('');
  protected readonly active = signal(0);

  /** Taken when the palette opens: nothing changes behind a dialog that would matter here. */
  private readonly all = this.collect();
  protected readonly entries = computed(() => {
    const words = searchWords(this.query());
    const hits = this.all.filter((e) => hasWords(e.text, words));
    // found by what is on the screen first, then by the group or the other language
    const seen = hits.filter((e) => hasWords(searchable(e.label), words));
    return [...seen, ...hits.filter((e) => !seen.includes(e))];
  });

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    afterRenderEffect(() => {
      const option = host.querySelector(`#pc-command-${this.active()}`);
      option?.scrollIntoView?.({ block: 'nearest' });
    });
  }

  protected onInput(e: Event): void {
    this.query.set((e.target as HTMLInputElement).value);
    this.active.set(0);
  }

  protected onKey(e: KeyboardEvent): void {
    const n = this.entries().length;
    switch (e.key) {
      case 'ArrowDown':
        if (n) this.active.update((i) => (i + 1) % n);
        break;
      case 'ArrowUp':
        if (n) this.active.update((i) => (i - 1 + n) % n);
        break;
      case 'Enter': {
        // the Enter that ends the composition of a character chooses nothing
        if (e.isComposing) return;
        const entry = this.entries()[this.active()];
        if (entry) this.run(entry.id);
        break;
      }
      default:
        return;
    }
    e.preventDefault();
  }

  protected run(id: string): void {
    this.recent.add(id);
    this.dialogs.close();
    // the dialog service gives the focus back in a task of its own
    setTimeout(() => this.actions.run(id));
  }

  private collect(): Entry[] {
    const { actions, recent } = this;
    const entries = actions.registered().flatMap((id): Entry[] => {
      const def = actions.def(id);
      if (!def || def.palette === false || !actions.enabled(id)) return [];
      const group = HELP_TEXTS.groups[def.group];
      return [
        {
          id,
          label: def.label,
          group,
          shortcut: actions.shortcut(id),
          checked: actions.checked(id),
          text: searchable(`${group} ${ACTION_LABELS_EN[id]} ${ACTION_LABELS_DE[id]}`),
        },
      ];
    });
    const byLabel = new Intl.Collator(locale()).compare;
    return entries.sort((x, y) => {
      const [i, j] = [recent.rank(x.id), recent.rank(y.id)];
      return i === j ? byLabel(x.label, y.label) : i - j;
    });
  }
}
