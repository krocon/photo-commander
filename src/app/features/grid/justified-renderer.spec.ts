import { AreaModelIf } from '@guiexpert/table';
import { folder, photo, photoTags } from '../../../testing/fixtures';
import { tick } from '../../../testing/setup';
import { EMPTY_TAGS, PhotoTags } from '../../core/sidecar/sidecar.models';
import { GridItem } from '../photos/photos.store';
import { JustifiedPhotoRowRenderer } from './justified-renderer';

function setup() {
  const look = {
    names: true,
    size: 256,
    tagBadges: true,
    tags: new Map<string, PhotoTags>(),
    selected: new Set<string>(),
  };
  const renderer = new JustifiedPhotoRowRenderer({
    src: (p) => `/img/${p.id}.${look.size}`,
    failed: () => undefined,
    names: () => look.names,
    badges: () => true,
    tagBadges: () => look.tagBadges,
    tags: (p) => look.tags.get(p.id) ?? EMPTY_TAGS,
    selected: (p) => look.selected.has(p.id),
    count: () => '3 photos',
  });
  const draw = (items: readonly GridItem[], first = 0, width = 200) => {
    const cell = document.createElement('div');
    const row = { height: 150, items: items.map((item, i) => ({ item, index: first + i, width })) };
    const cleanup = renderer.render(cell, 0, 0, 'body', {} as AreaModelIf, row)!;
    return { cell, cleanup, imgs: [...cell.querySelectorAll('img')] };
  };
  return { renderer, draw, look };
}

const a = photo('a.jpg');
const b = photo('<img src=x>.jpg');
const c = photo('c.nef');

describe('JustifiedPhotoRowRenderer', () => {
  it('puts the photos of a row side by side, each with its width', () => {
    const { draw } = setup();
    const { cell } = draw([a, b, folder('/photos/2025', 3)], 7);
    const tiles = [...cell.querySelectorAll<HTMLElement>('.pc-row > .pc-tile')];
    expect(tiles.map((t) => t.style.width)).toEqual(['200px', '200px', '200px']);
    expect(tiles.map((t) => t.dataset['itemIndex'])).toEqual(['7', '8', '9']);
    // the path of a folder does not go into the document
    expect(tiles.map((t) => t.dataset['photoId'])).toEqual([a.id, b.id, undefined]);
    expect(cell.innerHTML).not.toContain('/photos/2025');
  });

  it('shows a file name as text', () => {
    const { cell } = setup().draw([b]);
    expect(cell.querySelectorAll('img')).toHaveLength(1);
    expect(cell.querySelector('.pc-name')!.textContent).toBe(b.name);
  });

  it('takes the images along when the rows change', async () => {
    const { draw } = setup();
    const old = draw([a, b]);
    old.cleanup();
    const now = draw([b, c], 1, 300);
    expect(now.imgs[0]).toBe(old.imgs[1]);
    expect(now.cell.querySelector<HTMLElement>('.pc-tile')!.style.width).toBe('300px');
    await tick();
    // the photo that no row shows any more loads no longer
    expect(old.imgs[0].hasAttribute('src')).toBe(false);
    expect(now.imgs[0].hasAttribute('src')).toBe(true);
  });

  it('draws a tile anew when it has to look different', () => {
    const { draw, look } = setup();
    const old = draw([a]);
    old.cleanup();
    look.names = false;
    const now = draw([a]);
    expect(now.imgs[0]).not.toBe(old.imgs[0]);
    expect(now.cell.querySelector('.pc-name')).toBeNull();
  });

  it('changes the address of an image, not the image, for another size', () => {
    const { draw, look } = setup();
    const old = draw([a]);
    old.imgs[0].dispatchEvent(new Event('load'));
    old.cleanup();
    look.size = 512;
    const now = draw([a]);
    expect(now.imgs[0]).toBe(old.imgs[0]);
    expect(now.imgs[0].getAttribute('src')).toBe(`/img/${a.id}.512`);
    expect(now.cell.querySelector('.pc-loaded')).not.toBeNull();
  });

  it('marks the photo with the cursor without drawing the row again', () => {
    const { renderer, draw } = setup();
    renderer.setCurrent(a.id);
    const { cell, imgs } = draw([a, b]);
    const marked = () => [...cell.querySelectorAll('.pc-current img')];
    expect(marked()).toEqual([imgs[0]]);
    renderer.setCurrent(b.id);
    expect(marked()).toEqual([imgs[1]]);
    renderer.setCurrent(null);
    expect(marked()).toEqual([]);
  });

  it('knows which photo was hit', () => {
    const { renderer, draw } = setup();
    const { cell, imgs } = draw([a, b], 4);
    expect(renderer.indexAt(imgs[1])).toBe(5);
    expect(renderer.indexAt(cell.querySelector('.pc-row'))).toBe(-1);
    expect(renderer.indexAt(null)).toBe(-1);
  });

  it('refreshes tag overlays in place without recreating images', () => {
    const { renderer, draw, look } = setup();
    const { cell, imgs } = draw([a, b]);
    expect(cell.querySelector('.pc-stars')).toBeNull();
    look.tags.set(a.id, photoTags({ rating: 4, color: 'blue', rejected: true }));
    renderer.refreshTags();
    expect([...cell.querySelectorAll('img')]).toEqual(imgs);
    expect(cell.querySelector('.pc-stars')?.textContent).toBe('★★★★');
    expect(cell.querySelector('.pc-color-strip.pc-color-blue')).not.toBeNull();
    expect(cell.querySelector('.pc-rejected')?.textContent).toBe('✕');
  });

  it('refreshes selection state in place without recreating images', () => {
    const { renderer, draw, look } = setup();
    const { cell, imgs } = draw([a, b]);
    expect(cell.querySelector('.pc-check')).toBeNull();
    look.selected.add(b.id);
    renderer.refreshSelection();
    expect([...cell.querySelectorAll('img')]).toEqual(imgs);
    expect(cell.querySelectorAll('.pc-tile.is-selected')).toHaveLength(1);
    expect(cell.querySelector('.pc-check')?.textContent).toBe('✓');
  });
});
