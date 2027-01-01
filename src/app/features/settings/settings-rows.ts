import { SCHEMA, SettingKey, SettingScope } from '../../core/settings/settings.models';

/** The sections of the settings dialog, in this order. */
export const SECTIONS = [
  'general',
  'library',
  'grid',
  'tagging',
  'viewer',
  'export',
  'cache',
] as const;
export type Section = (typeof SECTIONS)[number];

export const SECTION_KEYS = {
  general: ['general.language', 'appearance.theme'],
  library: ['library.recursive'],
  grid: [
    'grid.tileWidth',
    'grid.justified',
    'grid.fit',
    'grid.names',
    'grid.badges',
    'grid.tagBadges',
    'grid.stackVariants',
    'grid.folders',
  ],
  tagging: ['tagging.autoAdvance'],
  viewer: ['viewer.filmstrip', 'viewer.pinToolbar', 'viewer.space', 'viewer.interval'],
  export: [
    'editor.defaultExportFormat',
    'editor.defaultExportQuality',
    'editor.defaultExportSubfolder',
  ],
  cache: ['cache.thumbsGiB', 'cache.previewsGiB'],
} as const satisfies Record<Section, readonly SettingKey[]>;

export type ShownKey = (typeof SECTION_KEYS)[Section][number];

/** States of the view that are only remembered; a spec wants every key here or above. */
export const NOT_SHOWN: readonly SettingKey[] = [
  'library.lastFolder',
  'library.sort',
  'library.sortDesc',
  'layout.sidebar',
  'layout.inspector',
  'layout.sidebarWidth',
  'layout.inspectorWidth',
  'layout.inspectorHistogram',
  'editor.soloSections',
];

/** Where the settings of a section are kept: a spec checks that no section mixes both. */
export function scopeOf(section: Section): SettingScope {
  return SCHEMA[SECTION_KEYS[section][0]].scope;
}
