import { FakeImagesApi } from '../../../testing/fake-photos-api';
import { photo } from '../../../testing/fixtures';
import { BackendImagesApi, ImagesApi, versionOf } from './images-api';

describe('image addresses', () => {
  it('a photo that changed but kept its time gets a new address', () => {
    const before = photo('a.jpg');
    expect(versionOf({ ...before })).toBe(versionOf(before));
    expect(versionOf({ ...before, size: before.size + 1 })).not.toBe(versionOf(before));
    expect(versionOf({ ...before, modifiedMs: null })).toBe(`0-${before.size}`);
  });

  it('appends editHash to versionOf and allows explicit overrides including null', () => {
    const base = photo('a.jpg', { modifiedMs: 1234, size: 500 });
    const withHash = photo('a.jpg', { modifiedMs: 1234, size: 500, editHash: 'aaa111bbb222' });

    expect(versionOf(base)).toBe('1234-500');
    expect(versionOf(withHash)).toBe('1234-500-aaa111bbb222');
    expect(versionOf(base, 'ccc333ddd444')).toBe('1234-500-ccc333ddd444');
    expect(versionOf(withHash, 'eee555fff666')).toBe('1234-500-eee555fff666');
    // Passing null or empty string clears a stale PhotoEntry.editHash
    expect(versionOf(withHash, null)).toBe('1234-500');
    expect(versionOf(withHash, '')).toBe('1234-500');
  });

  describe.each<[string, () => ImagesApi]>([
    ['BackendImagesApi', () => new BackendImagesApi()],
    ['FakeImagesApi', () => new FakeImagesApi()],
  ])('%s', (_name, make) => {
    const api = make();
    const unedited = photo('a.jpg', { modifiedMs: 1234, size: 500 });
    const edited = photo('a.jpg', { modifiedMs: 1234, size: 500, editHash: 'aaa111bbb222' });

    it('includes editHash cache-buster on thumbUrl and edited photoUrl steps', () => {
      expect(api.thumbUrl('scan-1', unedited, 256)).toBe('thumb/scan-1.id-a.jpg.256?v=1234-500');
      expect(api.thumbUrl('scan-1', edited, 512)).toBe(
        'thumb/scan-1.id-a.jpg.512?v=1234-500-aaa111bbb222',
      );
      expect(api.thumbUrl('scan-1', unedited, 256, 'deadbeef0001')).toBe(
        'thumb/scan-1.id-a.jpg.256?v=1234-500-deadbeef0001',
      );
      expect(api.thumbUrl('scan-1', edited, 256, null)).toBe(
        'thumb/scan-1.id-a.jpg.256?v=1234-500',
      );

      expect(api.photoUrl('scan-1', edited, 1600)).toBe(
        'photo/scan-1.id-a.jpg.1600?v=1234-500-aaa111bbb222',
      );
      expect(api.photoUrl('scan-1', edited, '2560s')).toBe(
        'photo/scan-1.id-a.jpg.2560s?v=1234-500-aaa111bbb222',
      );
      expect(api.photoUrl('scan-1', unedited, 0, 'deadbeef0001')).toBe(
        'photo/scan-1.id-a.jpg.0?v=1234-500-deadbeef0001',
      );
      expect(api.photoUrl('scan-1', edited, 2560, null)).toBe(
        'photo/scan-1.id-a.jpg.2560?v=1234-500',
      );
    });

    it('always omits editHash for 1600u and 2560u unedited URLs and uneditedUrl()', () => {
      expect(api.photoUrl('scan-1', edited, '1600u')).toBe(
        'photo/scan-1.id-a.jpg.1600u?v=1234-500',
      );
      expect(api.photoUrl('scan-1', edited, '2560u', 'deadbeef0001')).toBe(
        'photo/scan-1.id-a.jpg.2560u?v=1234-500',
      );
      expect(api.uneditedUrl('scan-1', edited, 1600)).toBe(
        'photo/scan-1.id-a.jpg.1600u?v=1234-500',
      );
      expect(api.uneditedUrl('scan-1', edited, 2560)).toBe(
        'photo/scan-1.id-a.jpg.2560u?v=1234-500',
      );
      expect(api.uneditedUrl('scan-1', { ...edited, modifiedMs: null }, 1600)).toBe(
        'photo/scan-1.id-a.jpg.1600u?v=0-500',
      );
    });
  });
});
