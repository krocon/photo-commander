/**
 * Pure maths of the large view: fit, zoom, moving, turning (A32). No Angular, no DOM.
 *
 * A zoom counts device pixels per image pixel: 1 = 100 %, whatever the display. Sizes of the stage
 * and `pan` are CSS pixels; `pan` is where the middle of the photo lies, seen from the middle of
 * the stage. After comic-commander-tauri `features/reader/reader-logic.ts`, which counts CSS
 * pixels and scrolls.
 */
export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** Degrees clockwise. */
export type Rotation = 0 | 90 | 180 | 270;

export const CENTRE: Point = { x: 0, y: 0 };
export const MAX_ZOOM = 4;
const STEPS = [0.05, 0.1, 0.17, 0.25, 0.33, 0.5, 0.67, 0.75, 1, 1.5, 2, 3, MAX_ZOOM];

/** A quarter turn on (`1`, clockwise) or back (`-1`). */
export function turn(rotation: Rotation, direction: 1 | -1): Rotation {
  return ((rotation + direction * 90 + 360) % 360) as Rotation;
}

/** The room a photo takes once it is turned: lying on its side the sides swap. */
export function turned(size: Size, rotation: Rotation): Size {
  return rotation % 180 === 0 ? size : { width: size.height, height: size.width };
}

/** The zoom at which the whole photo is in view, never above 100 %. */
export function fitZoom(size: Size, rotation: Rotation, stage: Size, dpr: number): number {
  const { width, height } = turned(size, rotation);
  const zoom = Math.min((stage.width * dpr) / width, (stage.height * dpr) / height, 1);
  return zoom > 0 ? zoom : 1;
}

/** Between fit and 400 %. */
export function clampZoom(zoom: number, fit: number): number {
  return Math.min(MAX_ZOOM, Math.max(fit, zoom));
}

/** The next step above (`1`) or below (`-1`); below the last one lies `fit`. */
export function zoomStep(zoom: number, fit: number, direction: 1 | -1): number {
  // 2 %: a step nobody could see is none
  const next =
    direction > 0
      ? STEPS.find((s) => s > zoom * 1.02)
      : [...STEPS].reverse().find((s) => s < zoom / 1.02);
  return clampZoom(next ?? (direction > 0 ? MAX_ZOOM : fit), fit);
}

/**
 * What one event of the wheel multiplies the zoom by. A pinch on a trackpad arrives as a wheel
 * with `ctrlKey` and small steps.
 */
export function wheelFactor(deltaY: number, deltaMode: number, pinch: boolean): number {
  // lines and pages → pixels
  const px = deltaY * ([1, 16, 400][deltaMode] ?? 1);
  const most = pinch ? 50 : 200;
  return Math.exp(-Math.min(most, Math.max(-most, px)) * (pinch ? 0.01 : 0.002));
}

/** The size on the stage in CSS pixels, turned. */
export function shownSize(size: Size, rotation: Rotation, zoom: number, dpr: number): Size {
  const { width, height } = turned(size, rotation);
  return { width: (width * zoom) / dpr, height: (height * zoom) / dpr };
}

/** The photo covers the stage as far as it can: no gap on one side while the other is cut off. */
export function clampPan(pan: Point, shown: Size, stage: Size): Point {
  const clamp = (at: number, over: number) => {
    const most = Math.max(0, over / 2);
    return Math.min(most, Math.max(-most, at)) || 0;
  };
  return {
    x: clamp(pan.x, shown.width - stage.width),
    y: clamp(pan.y, shown.height - stage.height),
  };
}

/** The pan after zooming by `factor` so that what is at `at` (from the middle) stays there. */
export function zoomAround(pan: Point, at: Point, factor: number): Point {
  return { x: at.x - (at.x - pan.x) * factor, y: at.y - (at.y - pan.y) * factor };
}

/** The pan after a quarter turn: what is in the middle stays there. */
export function turnPan(pan: Point, direction: 1 | -1): Point {
  return { x: -pan.y * direction || 0, y: pan.x * direction || 0 };
}

export interface Placement extends Size {
  readonly transform: string;
}

/**
 * The box of the photo – as large as it is at "fit" – and the one transform that moves, turns and
 * zooms it. Edges lie on device pixels: at 100 % every image pixel gets exactly one.
 */
export function place(
  size: Size,
  rotation: Rotation,
  zoom: number,
  fit: number,
  pan: Point,
  stage: Size,
  dpr: number,
): Placement {
  const px = (side: number, z: number) => Math.max(1, Math.round(side * z));
  const width = px(size.width, fit) / dpr;
  const height = px(size.height, fit) / dpr;
  const large = { width: px(size.width, zoom) / dpr, height: px(size.height, zoom) / dpr };
  const shown = turned(large, rotation);
  const centre = (middle: number, side: number) =>
    Math.round((middle - side / 2) * dpr) / dpr + side / 2;
  const x = centre(stage.width / 2 + pan.x, shown.width) - width / 2;
  const y = centre(stage.height / 2 + pan.y, shown.height) - height / 2;
  const scale = `${large.width / width}, ${large.height / height}`;
  return {
    width,
    height,
    transform: `translate(${x}px, ${y}px) rotate(${rotation}deg) scale(${scale})`,
  };
}
