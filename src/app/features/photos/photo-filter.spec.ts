import { photo } from '../../../testing/fixtures';
import { filterPhotos, searchWords } from './photo-filter';

const list = [
  photo('DSC_1.NEF', { rel: 'Übungen/DSC_1.NEF' }),
  photo('Strand.jpg'),
  photo('strand 2.heic'),
];
const find = (query: string, format: Parameters<typeof filterPhotos>[2] = 'all') =>
  filterPhotos(list, searchWords(query), format).map((p) => p.name);

describe('filterPhotos', () => {
  it('finds all words in name or folder, in any case and spelling of umlauts', () => {
    expect(find('STRAND')).toEqual(['Strand.jpg', 'strand 2.heic']);
    expect(find('2 strand')).toEqual(['strand 2.heic']);
    expect(find('u\u0308bung dsc')).toEqual(['DSC_1.NEF']);
    expect(find('strand x')).toEqual([]);
  });

  it('filters by kind of file', () => {
    expect(find('', 'raw')).toEqual(['DSC_1.NEF']);
    expect(find('', 'jpeg')).toEqual(['Strand.jpg']);
    expect(find('strand', 'other')).toEqual(['strand 2.heic']);
  });

  it('returns the very same list when nothing is asked', () => {
    expect(filterPhotos(list, searchWords('  '), 'all')).toBe(list);
  });
});
