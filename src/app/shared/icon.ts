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
  develop: 'M4 6h5M13 6h7M9 4v4M4 12h11M19 12h1M15 10v4M4 18h3M11 18h9M7 16v4',
  crop: 'M6 2v14a2 2 0 0 0 2 2h14M18 22V8a2 2 0 0 0-2-2H2',
  compare: 'M12 3v18M4 6h5v12H4zM15 6h5v12h-5z',
  split: 'M12 3v18M4 5h16v14H4zM9 10l-2 2 2 2M15 10l2 2-2 2',
  undo: 'M9 14L4 9l5-5M4 9h10.5a5.5 5.5 0 1 1 0 11H11',
  redo: 'M15 14l5-5-5-5M20 9H9.5a5.5 5.5 0 1 0 0 11H13',
  reset: 'M4 12a8 8 0 1 0 2.3-5.6L4 8.7M4 4v4.7h4.7',
  eye: 'M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z',
  eyeOff:
    'M3 3l18 18M10.6 10.6a3 3 0 0 0 4.2 4.2M6.2 6.2C3.7 8 2 12 2 12s3.5 6 10 6c1.9 0 3.6-.5 5-1.3M9.9 5.2A10.7 10.7 0 0 1 12 5c6.5 0 10 7 10 7a16.8 16.8 0 0 1-3.2 4.1',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  chevronUp: 'M6 15l6-6 6 6',
  chevronDown: 'M6 9l6 6 6-6',
  flipH: 'M12 3v18M8 7l-5 5 5 5zM16 7l5 5-5 5z',
  flipV: 'M3 12h18M7 8l5-5 5 5zM7 16l5 5 5-5z',
  plus: 'M12 5v14M5 12h14',
  mask: 'M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z',
  brush: 'M18.4 4.6a2.1 2.1 0 0 1 3 3L11 18l-4 1 1-4zM14.5 8.5l3 3',
  eraser:
    'M7 20h13M4.8 14.2l8.5-8.5a2 2 0 0 1 2.8 0l4.2 4.2a2 2 0 0 1 0 2.8L13 20H7.5l-2.7-2.7a2 2 0 0 1 0-3.1z',
  radial: 'M12 12m-8 0a8 8 0 1 0 16 0a8 8 0 1 0 -16 0M12 12m-3 0a3 3 0 1 0 6 0a3 3 0 1 0 -6 0',
  gradient: 'M4 5h16v14H4zM4 10h16M4 14h16',
  sparkle:
    'M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8zM19 16l.8 2.2L22 19l-2.2.8L19 22l-.8-2.2L16 19l2.2-.8z',
  heal: 'M14.8 4.2a3.5 3.5 0 0 1 5 5l-10.6 10.6a3.5 3.5 0 0 1-5-5zM9.5 9.5l5 5M12 8.5v.1M8.5 12v.1M15.5 12v.1M12 15.5v.1',
  eyeFocus:
    'M4 8V5h3M17 5h3v3M20 16v3h-3M7 19H4v-3M6 12s2.4-3.5 6-3.5S18 12 18 12s-2.4 3.5-6 3.5S6 12 6 12zM12 10.5a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3z',
  faceFollow:
    'M4 8V5h3M17 5h3v3M20 16v3h-3M7 19H4v-3M9.5 10.5v.1M14.5 10.5v.1M9.5 14.5a3.5 3.5 0 0 0 5 0',
  link: 'M10 13a4 4 0 0 0 5.7 0l2.8-2.8a4 4 0 0 0-5.7-5.7L11.2 6M14 11a4 4 0 0 0-5.7 0l-2.8 2.8a4 4 0 0 0 5.7 5.7L12.8 18',
  heart:
    'M12 20.4l-1.3-1.2C5.4 14.5 2 11.4 2 7.8 2 5 4.2 3 6.9 3c1.6 0 3.1.8 4.1 2 1-1.2 2.5-2 4.1-2C17.8 3 20 5 20 7.8c0 3.6-3.4 6.7-8.7 11.4z',
  sun: 'M12 3v2M12 19v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M3 12h2M19 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z',
  moon: 'M20.2 14.5A8 8 0 0 1 9.5 3.8 8 8 0 1 0 20.2 14.5z',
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
