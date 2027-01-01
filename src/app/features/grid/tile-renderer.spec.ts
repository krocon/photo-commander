import { AreaModelIf } from '@guiexpert/table';
import { folder, photo, photoTags } from '../../../testing/fixtures';
import { EMPTY_TAGS, PhotoTags } from '../../core/sidecar/sidecar.models';
import { GridItem } from '../photos/photos.store';
import { TileContext, TileRenderer } from './tile-renderer';

function setup(extra: Partial<TileContext> = {}) {
  const ctx: TileContext = {
    src: (p) => `thumb/${p.id}`,
    failed: vi.fn(),
    names: () => true,
    badges: () => true,
    count: () => '42 photos',
    ...extra,
  };
  const renderer = new TileRenderer(ctx);
  const draw = (item: GridItem | undefined) => {
    const cell = document.createElement('div');
    const cleanup = renderer.render(cell, 0, 0, 'body', {} as AreaModelIf, item);
    return { cell, cleanup, img: cell.querySelector('img') };
  };
  return { ctx, renderer, draw };
}

describe('TileRenderer', () => {
  it('draws image, name and a badge for everything but JPEG', () => {
    const { draw } = setup();
    const raw = draw(photo('DSC1.NEF'));
    expect(raw.img?.getAttribute('src')).toBe('thumb/id-DSC1.NEF');
    expect(raw.cell.querySelector('.pc-name')?.textContent).toBe('DSC1.NEF');
    expect(raw.cell.querySelector('.pc-badge')?.textContent).toBe('NEF');
    expect(draw(photo('a.jpg')).cell.querySelector('.pc-badge')).toBeNull();
    // the empty places after the last photo
    expect(draw(undefined).cell.childElementCount).toBe(0);
  });

  it('shows foreign names as text', () => {
    const { draw } = setup();
    const evil = '<img src=x onerror=alert(1)>.jpg';
    const { cell } = draw(photo(evil));
    expect(cell.querySelectorAll('img')).toHaveLength(1);
    expect(cell.querySelector('.pc-name')?.textContent).toBe(evil);
    expect(cell.querySelector<HTMLElement>('.pc-tile')?.title).toBe(evil);
  });

  it('shows the format until the image is there and tries a failed one again', () => {
    const { ctx, draw } = setup();
    const { cell, img } = draw(photo('a.jpg'));
    const frame = cell.querySelector('.pc-frame')!;
    expect(frame.querySelector('.pc-format')?.textContent).toBe('JPG');
    img!.dispatchEvent(new Event('error'));
    expect(cell.querySelector('img')).toBeNull();
    const again = vi.mocked(ctx.failed).mock.calls[0][1];
    again();
    cell.querySelector('img')!.dispatchEvent(new Event('load'));
    expect(frame.classList).toContain('pc-loaded');
  });

  it('a tile that is gone neither loads nor reports', () => {
    const { ctx, draw } = setup();
    const { cell, cleanup, img } = draw(photo('a.jpg'));
    cleanup!();
    expect(img!.hasAttribute('src')).toBe(false);
    img!.dispatchEvent(new Event('error'));
    expect(ctx.failed).not.toHaveBeenCalled();
    expect(cell.querySelector('.pc-loaded')).toBeNull();
  });

  it('folders show name and number, whatever the setting for names says', () => {
    const { draw } = setup({ names: () => false });
    const { cell, img } = draw(folder('/photos/2024', 42));
    expect(img).toBeNull();
    expect(cell.querySelector('.pc-name')?.textContent).toBe('2024');
    expect(cell.querySelector('.pc-count')?.textContent).toBe('42 photos');
    expect(draw(photo('a.jpg')).cell.querySelector('.pc-name')).toBeNull();
  });

  it('draws tag overlays and updates them in place without recreating <img>', () => {
    let tags: PhotoTags = photoTags({ rating: 3, color: 'green', rejected: false });
    let showBadges = true;
    const { renderer, draw } = setup({
      tagBadges: () => showBadges,
      tags: () => tags,
    });
    const { cell, img } = draw(photo('a.jpg'));
    expect(cell.querySelector('.pc-stars')?.textContent).toBe('★★★');
    expect(cell.querySelector('.pc-color-strip.pc-color-green')).not.toBeNull();
    expect(cell.querySelector('.pc-rejected')).toBeNull();

    tags = photoTags({ rating: 5, color: 'red', rejected: true });
    renderer.refreshTags();
    // Same <img> element kept in place
    expect(cell.querySelector('img')).toBe(img);
    expect(cell.querySelector('.pc-stars')?.textContent).toBe('★★★★★');
    expect(cell.querySelector('.pc-color-strip.pc-color-red')).not.toBeNull();
    expect(cell.querySelector('.pc-rejected')?.textContent).toBe('✕');
    expect(cell.querySelector('.pc-tile')?.classList.contains('is-rejected')).toBe(true);

    showBadges = false;
    renderer.refreshTags();
    expect(cell.querySelector('img')).toBe(img);
    expect(cell.querySelector('.pc-tag-bar')).toBeNull();
    expect(cell.querySelector('.pc-color-strip')).toBeNull();
    expect(cell.querySelector('.pc-rejected')).toBeNull();
    expect(cell.querySelector('.pc-tile')?.classList.contains('is-rejected')).toBe(false);

    tags = EMPTY_TAGS;
    showBadges = true;
    renderer.refreshTags();
    expect(cell.querySelector('.pc-tag-bar')).toBeNull();
  });
});
