import { TestBed } from '@angular/core/testing';
import { folder } from '../../../testing/fixtures';
import { fakes } from '../../../testing/setup';
import { FolderCache } from './folder-cache';

describe('FolderCache', () => {
  it('asks once per folder, also when two ask at the same time', async () => {
    const api = fakes();
    const spy = vi.spyOn(api.library, 'listFolders');
    const cache = TestBed.inject(FolderCache);
    const [a, b] = await Promise.all([cache.load('/photos'), cache.load('/photos')]);
    expect(a).toBe(b);
    await cache.load('/photos');
    expect(spy).toHaveBeenCalledTimes(1);
    expect(cache.listing('/photos')).toBe(a);
    await cache.load('/photos', true);
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it('remembers why a folder cannot be read until it can', async () => {
    const api = fakes();
    const cache = TestBed.inject(FolderCache);
    const spy = vi
      .spyOn(api.library, 'listFolders')
      .mockRejectedValueOnce({ code: 'permission_denied', message: '' });
    expect(await cache.load('/secret')).toBeNull();
    expect(cache.error('/secret')?.code).toBe('permission_denied');
    spy.mockResolvedValueOnce({
      path: '/secret',
      location: '',
      parent: null,
      folders: [],
      truncated: false,
    });
    await cache.load('/secret');
    expect(cache.error('/secret')).toBeUndefined();
  });

  it('numbers of a finished scan count more than those of the listing; unknown stays unknown', () => {
    fakes();
    const cache = TestBed.inject(FolderCache);
    expect(cache.count(folder('/a'))).toBeNull();
    expect(cache.count(folder('/a', 3))).toBe(3);
    cache.setCounts([{ path: '/a', photos: 0 }]);
    expect(cache.count(folder('/a', 3))).toBe(0);
  });

  it('drops an answer that belongs to the start folder before', async () => {
    fakes();
    const cache = TestBed.inject(FolderCache);
    const late = cache.load('/photos');
    cache.clear();
    expect(await late).toBeNull();
    expect(cache.listing('/photos')).toBeUndefined();
  });
});
