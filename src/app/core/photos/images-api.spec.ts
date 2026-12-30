import { photo } from '../../../testing/fixtures';
import { versionOf } from './images-api';

describe('image addresses', () => {
  it('a photo that changed but kept its time gets a new address', () => {
    const before = photo('a.jpg');
    expect(versionOf({ ...before })).toBe(versionOf(before));
    expect(versionOf({ ...before, size: before.size + 1 })).not.toBe(versionOf(before));
    expect(versionOf({ ...before, modifiedMs: null })).toBe(`0-${before.size}`);
  });
});
