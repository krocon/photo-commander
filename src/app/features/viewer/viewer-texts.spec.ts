import { catalogProblems } from '../../../testing/catalog-check';
import './viewer-texts';

it('the texts of the large view are complete in German', () => {
  expect(catalogProblems()).toEqual([]);
});
