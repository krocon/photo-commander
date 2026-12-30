import { photo, photoInfo } from '../../../testing/fixtures';
import { setLanguage } from '../../core/i18n/i18n';
import { exposureLine, infoRows } from './info-rows';

const FULL = photoInfo({
  location: 'photos/2025/IMG_0002.NEF',
  takenMs: Date.UTC(2025, 4, 23, 11, 33),
  make: 'NIKON CORPORATION',
  model: 'NIKON Z 6_2',
  lens: 'NIKKOR Z 24-70mm f/4 S',
  focalMm: 24,
  focal35Mm: 36,
  aperture: 2.8,
  exposure: '1/250',
  iso: 100,
  bias: -1 / 3,
  whiteBalance: 'auto',
  flash: false,
  colorSpace: 'sRGB',
});
const values = (...args: Parameters<typeof infoRows>) =>
  Object.fromEntries(infoRows(...args).map((r) => [r.key, r.value]));

describe('infoRows', () => {
  it('lists everything in a fixed order', () => {
    const rows = infoRows(photo('IMG_0002.NEF', { size: 5_033_165 }), FULL);
    expect(rows.map((r) => r.key)).toEqual([
      'name',
      'location',
      'size',
      'preview',
      'taken',
      'modified',
      'camera',
      'lens',
      'focal',
      'bias',
      'whiteBalance',
      'flash',
      'colorSpace',
    ]);
    const v = values(photo('IMG_0002.NEF', { size: 5_033_165 }), FULL);
    expect(v['size']).toBe('4.8 MB');
    // of the picture in the raw, not of the sensor
    expect(v['preview']).toBe('3840 × 2533 (9.7 MP)');
    expect(values(photo('a.jpg'), FULL)['dimensions']).toBe('3840 × 2533 (9.7 MP)');
    // developed from the sensor data: both are worth knowing
    const developed = photoInfo({
      width: 9504,
      height: 6336,
      preview: { width: 1616, height: 1080 },
    });
    const raw = values(photo('a.arw'), developed);
    expect(raw['dimensions']).toBe('9504 × 6336 (60.2 MP)');
    expect(raw['preview']).toBe('1616 × 1080 (1.7 MP)');
    // the clock of the camera, whatever the time zone of this computer
    expect(v['taken']).toMatch(/May 23, 2025.*11:33/);
    expect(v['camera']).toBe('NIKON Z 6_2');
    expect(v['focal']).toBe('24 mm (36 mm equivalent)');
    expect(v['bias']).toBe('−0.3 EV');
    expect(v['flash']).toBe('Did not fire');
  });

  it('leaves out what the photo does not tell', () => {
    const entry = photo('a.png', { modifiedMs: null });
    expect(infoRows(entry, null).map((r) => r.key)).toEqual(['name', 'size']);
    const bare = photoInfo({ width: null, height: null });
    expect(infoRows(entry, bare).map((r) => r.key)).toEqual(['name', 'location', 'size']);
  });

  it('names maker and model without saying the maker twice', () => {
    const camera = (make?: string, model?: string, short?: string) =>
      values(photo('a.jpg'), photoInfo({ make, model, camera: short }))['camera'];
    expect(camera('Apple', 'iPhone 15 Pro')).toBe('Apple iPhone 15 Pro');
    expect(camera('Canon', 'Canon EOS R6')).toBe('Canon EOS R6');
    expect(camera(undefined, 'X100V')).toBe('X100V');
    expect(camera(undefined, undefined, 'Leica Q3')).toBe('Leica Q3');
  });

  it('shows a correction of nothing and a full-frame lens plainly', () => {
    const v = values(photo('a.jpg'), photoInfo({ bias: 0, focalMm: 35, focal35Mm: 35 }));
    expect([v['bias'], v['focal']]).toEqual(['0 EV', '35 mm']);
    expect(values(photo('a.jpg'), photoInfo({ bias: 0.67 }))['bias']).toBe('+0.7 EV');
  });

  it('sums up the exposure', () => {
    expect(exposureLine(FULL)).toBe('ISO 100 · 24 mm · f/2.8 · 1/250 s');
    expect(exposureLine(photoInfo({ iso: 800 }))).toBe('ISO 800');
    expect(exposureLine(null)).toBe('');
    setLanguage('de');
    expect(exposureLine(FULL)).toBe('ISO 100 · 24 mm · f/2,8 · 1/250 s');
  });
});
