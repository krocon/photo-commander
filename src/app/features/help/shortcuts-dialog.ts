import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import {
  ACTION_GROUPS,
  ACTION_LABELS_EN,
  ACTIONS,
  ActionGroup,
} from '../../core/actions/action-catalog';
import { ACTION_LABELS_DE } from '../../core/actions/action-catalog.de';
import { ActionService } from '../../core/actions/action.service';
import { formatChord } from '../../core/actions/shortcut';
import { DialogService } from '../../shared/dialog/dialog.service';
import { Modal } from '../../shared/dialog/modal';
import { existsIn } from '../menus/menu-model';
import { hasWords, searchable, searchWords } from '../photos/photo-filter';
import { HELP_TEXTS } from './help-texts';

interface Row {
  readonly id: string;
  readonly label: string;
  readonly keys: readonly string[];
}

/** The format of the file, see Rust `keymap_file.rs`. */
const EXAMPLE = `{
  "version": 1,
  "bindings": {
    "photos.sort.taken": ["Shift+d", "Mod+Shift+d"]
  }
}`;

/**
 * All shortcuts in force, from the catalog and the keymap – also those of the folder tree and the
 * large view, which are not on the screen now.
 */
@Component({
  selector: 'app-shortcuts-dialog',
  imports: [Modal],
  templateUrl: './shortcuts-dialog.html',
  styleUrl: './shortcuts-dialog.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ShortcutsDialog {
  protected readonly dialogs = inject(DialogService);
  private readonly actions = inject(ActionService);
  protected readonly t = HELP_TEXTS;
  protected readonly example = EXAMPLE;
  /** Somebody with a browser has no config folder. */
  protected readonly ownKeys = this.actions.host === 'desktop';

  protected readonly query = signal('');
  /** For `keymap.json`: the ids, and the actions that have no shortcut yet. */
  protected readonly withIds = signal(false);

  protected readonly groups = computed(() => {
    const words = searchWords(this.query());
    return ACTION_GROUPS.map((group) => ({ group, rows: this.rows(group, words) })).filter(
      (g) => g.rows.length > 0,
    );
  });
  protected readonly count = computed(() => this.groups().reduce((n, g) => n + g.rows.length, 0));

  protected onSearch(e: Event): void {
    this.query.set((e.target as HTMLInputElement).value);
  }

  protected onToggle(e: Event): void {
    this.withIds.set((e.target as HTMLDetailsElement).open);
  }

  private rows(group: ActionGroup, words: readonly string[]): Row[] {
    const { host, os } = this.actions;
    return ACTIONS.filter((def) => def.group === group && existsIn(def.id, host, os))
      .map((def) => ({
        id: def.id,
        label: def.label,
        keys: this.actions.chords(def.id).map((c) => formatChord(c, os)),
      }))
      .filter((row) => row.keys.length > 0 || this.withIds())
      .filter((row) => hasWords(this.text(row, group), words));
  }

  private text(row: Row, group: ActionGroup): string {
    return searchable(
      [
        this.t.groups[group],
        ACTION_LABELS_EN[row.id],
        ACTION_LABELS_DE[row.id],
        ...row.keys,
        this.withIds() ? row.id : '',
      ].join(' '),
    );
  }
}
