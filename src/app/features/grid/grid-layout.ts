import { Signal } from '@angular/core';
import { TableApi } from '@guiexpert/table';

/** What stays in view when the layout changes. */
export interface GridPlace {
  /** The first item in view. */
  readonly key: string;
  /** The cursor was in view: it has to be afterwards. */
  readonly withCursor: boolean;
}

/** The even tiles or the justified rows: what the grid around them needs to know. */
export interface GridLayout {
  readonly tableApi: Signal<TableApi | undefined>;
  /** `null` = nothing is shown. */
  place(): GridPlace | null;
}
