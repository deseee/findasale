/** "Couldn't ask" must never reach an organizer as "No addresses found", and the same text is asked once. */
const search = jest.fn();
class NominatimUnavailableError extends Error {}
jest.mock('../../services/nominatimClient', () => ({ searchNominatim: (...a: unknown[]) => search(...a), NominatimUnavailableError }));

import { autocompleteAddress } from '../geocodeController';

const ask = async (q: string) => {
  const res: any = { statusCode: 200, status(code: number) { this.statusCode = code; return this; }, json(body: unknown) { this.body = body; return this; } };
  await autocompleteAddress({ query: { q, countrycodes: 'us' } } as any, res);
  return res;
};
beforeEach(() => search.mockReset());

it('answers 503 with a code when the lookup could not be made, and asks again next time', async () => {
  jest.spyOn(console, 'error').mockImplementation(() => {});
  for (const err of [new NominatimUnavailableError('paused'), new Error('timeout')]) {
    search.mockRejectedValueOnce(err);
    expect(await ask('123 Main St')).toMatchObject({ statusCode: 503, body: { code: 'ADDRESS_SUGGESTIONS_BUSY', message: expect.stringContaining('type the address yourself') } });
  }
  search.mockResolvedValueOnce([]);
  expect(await ask('123 Main St')).toMatchObject({ statusCode: 200, body: [] });
});

it('asks once for the same text, also while the first answer is on its way', async () => {
  search.mockResolvedValue([{ display_name: 'x', lat: '1', lon: '2', address: { house_number: '9', road: 'Elm St', town: 'Troy', state: 'Michigan', postcode: '48083' } }]);
  const answers = await Promise.all([ask('9 Elm St'), ask(' 9  elm st ')]);
  answers.push(await ask('9 Elm St'));
  for (const { body } of answers) expect(body).toEqual([{ display_name: 'x', lat: '1', lon: '2', address: '9 Elm St', city: 'Troy', state: 'MI', postcode: '48083' }]);
  expect(search).toHaveBeenCalledTimes(1);
});

it('asks nothing for a few letters', async () => {
  expect((await ask('123 M')).body).toEqual([]);
  expect(search).not.toHaveBeenCalled();
});
