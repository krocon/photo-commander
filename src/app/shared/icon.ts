import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';

/**
 * The icons of the app: line drawings on a 24 × 24 grid, made for this app, in the colour of the
 * text around them. Always decoration – the button around an icon carries the name.
 */
const PATHS = {
  sidebar: 'M4 5h16v14H4zM9.5 5v14',
  back: 'M15 5l-7 7 7 7',
  forward: 'M9 5l7 7-7 7',
  up: 'M12 19V6M6 12l6-6 6 6',
  folder: 'M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l4.5 4.5',
  close: 'M6 6l12 12M18 6L6 18',
  recursive: 'M12 4l9 5-9 5-9-5zM3.5 13.5L12 18l8.5-4.5',
  filter: 'M4 5h16l-6.2 7.5V18l-3.6 2v-7.5z',
  sort: 'M7 5v14M4 16l3 3 3-3M13 7h7M13 12h5M13 17h3',
  ascending: 'M12 19V5M6 11l6-6 6 6',
  descending: 'M12 5v14M6 13l6 6 6-6',
  grid: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  loupe: 'M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15.5 9.2v.1',
  fullscreen: 'M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5',
  windowed: 'M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5',
  info: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v6M12 7.4v.1',
  help: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.5 9.5a2.5 2.5 0 1 1 3.5 2.3c-.6.3-1 .8-1 1.7M12 16.6v.1',
  settings:
    'M4 7h9M17 7h3M15 4.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5zM4 17h3M11 17h9M9 14.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
  rotateLeft: 'M5 5v5h5M5.6 9.5A8 8 0 1 1 4 14',
  rotateRight: 'M19 5v5h-5M18.4 9.5A8 8 0 1 0 20 14',
  download: 'M12 4v11M7 11l5 5 5-5M4 20h16',
  external: 'M14 4h6v6M20 4l-9 9M18 14v6H4V6h6',
  reveal:
    'M3 7a1 1 0 0 1 1-1h5l2 2h9a1 1 0 0 1 1 1v3M3 7v11a1 1 0 0 0 1 1h7M16 13a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM18.2 18.2L21 21',
  copy: 'M9 9h11v11H9zM5 15H4V4h11v1',
  play: 'M8 5l11 7-11 7z',
  pause: 'M8 5v14M16 5v14',
  collapsed: 'M10 7l5 5-5 5',
  expanded: 'M7 10l5 5 5-5',
  pin: 'M9 4h6l-1 6 3 3H7l3-3zM12 13v7',
  filmstrip: 'M3 6h18v12H3zM8.5 6v12M15.5 6v12',
  fit: 'M4 5h16v14H4zM8 9h8v6H8z',
  fill: 'M4 5h16v14H4zM4 9h16M4 15h16',
  actual: 'M5 8.5L7.5 7v10M16 8.5L18.5 7v10M12 10v.1M12 14.5v.1',
  refresh: 'M20 5v5h-5M19.4 9.5A8 8 0 1 0 20 13',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  warning: 'M12 4l9 16H3zM12 10v4.5M12 17.3v.1',
  zoomIn: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l4.5 4.5M11 8v6M8 11h6',
  zoomOut: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM16 16l4.5 4.5M8 11h6',
  star: 'M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.9L12 17l-5.2 2.7 1-5.9-4.3-4.1 5.9-.9z',
  reject: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9 9l6 6M15 9l-6 6',
  stack: 'M6 7h12v11H6zM9 4h11v11M3 10v10h11',
  more: 'M5 12h.1M12 12h.1M19 12h.1',
  dots: 'M5 11.4a.6.6 0 1 0 0 1.2.6.6 0 0 0 0-1.2zM12 11.4a.6.6 0 1 0 0 1.2.6.6 0 0 0 0-1.2zM19 11.4a.6.6 0 1 0 0 1.2.6.6 0 0 0 0-1.2z',
} as const;

export type IconName = keyof typeof PATHS;

@Component({
  selector: 'app-icon',
  template: `
    <svg viewBox="0 0 24 24" [attr.width]="size()" [attr.height]="size()" aria-hidden="true">
      <path [attr.d]="path()" />
    </svg>
  `,
  styles: `
    :host {
      display: inline-flex;
    }
    svg {
      fill: none;
      stroke: currentcolor;
      stroke-width: 1.7;
      stroke-linecap: round;
      stroke-linejoin: round;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Icon {
  readonly name = input.required<IconName>();
  readonly size = input(18);
  protected readonly path = computed(() => PATHS[this.name()]);
}

const SVG = 'http://www.w3.org/2000/svg';

/** The same icon for places without Angular (tiles); global styles draw `.pc-icon`. */
export function iconElement(doc: Document, name: IconName, size: number): SVGSVGElement {
  const svg = doc.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('class', 'pc-icon');
  svg.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS(SVG, 'path');
  path.setAttribute('d', PATHS[name]);
  svg.append(path);
  return svg;
}
