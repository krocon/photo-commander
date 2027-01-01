import { photo, photoTags } from '../../../testing/fixtures';
import { ColorLabel, EMPTY_TAGS, PhotoTags } from '../../core/sidecar/sidecar.models';
import { EMPTY_TAG_FILTER, filterPhotos, searchWords, TagFilter } from './photo-filter';

const list = [
  photo('DSC_1.NEF', { rel: 'Übungen/DSC_1.NEF' }),
  photo('Strand.jpg'),
  photo('strand 2.heic'),
];
const find = (
  query: string,
  format: Parameters<typeof filterPhotos>[2] = 'all',
  tagFilter?: TagFilter,
  tagsOf?: (id: string) => PhotoTags,
) => filterPhotos(list, searchWords(query), format, tagFilter, tagsOf).map((p) => p.name);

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

  it('filters by rating, colour labels (multi-select) and rejected flag', () => {
    const byId = new Map<string, PhotoTags>([
      [list[0].id, photoTags({ rating: 5, color: 'red', rejected: false })],
      [list[1].id, photoTags({ rating: 3, color: 'green', rejected: true })],
      [list[2].id, photoTags({ rating: 0, color: 'blue', rejected: false })],
    ]);
    const tagsOf = (id: string) => byId.get(id) ?? EMPTY_TAGS;
    const tag = (part: Partial<TagFilter>): TagFilter => ({ ...EMPTY_TAG_FILTER, ...part });

    expect(find('', 'all', tag({ minRating: 0 }), tagsOf)).toEqual(['strand 2.heic']);
    expect(find('', 'all', tag({ minRating: 3 }), tagsOf)).toEqual(['DSC_1.NEF', 'Strand.jpg']);
    expect(find('', 'all', tag({ minRating: 5 }), tagsOf)).toEqual(['DSC_1.NEF']);
    expect(find('', 'all', tag({ colors: new Set<ColorLabel>(['red', 'blue']) }), tagsOf)).toEqual([
      'DSC_1.NEF',
      'strand 2.heic',
    ]);
    expect(find('', 'all', tag({ rejected: 'hide' }), tagsOf)).toEqual([
      'DSC_1.NEF',
      'strand 2.heic',
    ]);
    expect(find('', 'all', tag({ rejected: 'only' }), tagsOf)).toEqual(['Strand.jpg']);
    // combined: format + rating + colour + rejected
    expect(
      find(
        '',
        'raw',
        tag({ minRating: 4, colors: new Set<ColorLabel>(['red']), rejected: 'hide' }),
        tagsOf,
      ),
    ).toEqual(['DSC_1.NEF']);
    expect(find('strand', 'all', tag({ minRating: 1, rejected: 'hide' }), tagsOf)).toEqual([]);
  });

  it('returns the very same list when nothing is asked', () => {
    expect(filterPhotos(list, searchWords('  '), 'all')).toBe(list);
    expect(filterPhotos(list, searchWords('  '), 'all', EMPTY_TAG_FILTER)).toBe(list);
  });
});
