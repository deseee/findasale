/** "Couldn't ask" must never reach an organizer as "No addresses found", and the same text is asked once. */
const search = jest.fn();
class NominatimUnavailableError extends Error {}
jest.mock('../../services/nominatimClient', () => ({ searchNominatim: (...a: unknown[]) => search(...a), NominatimUnavailableError }));

const groupBy = jest.fn();
jest.mock('../../lib/prisma', () => ({ prisma: { sale: { groupBy: (...a: unknown[]) => groupBy(...a) } } }));

import { autocompleteAddress } from '../geocodeController';

const ask = async (q: string) => {
  const res: any = { statusCode: 200, status(code: number) { this.statusCode = code; return this; }, json(body: unknown) { this.body = body; return this; } };
  await autocompleteAddress({ query: { q, countrycodes: 'us' } } as any, res);
  return res;
};
beforeEach(() => { search.mockReset(); groupBy.mockReset(); });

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

describe('a village that the geocoder files under its township', () => {
  const inTownship = (town: string, postcode = '49079') => [{ display_name: `219, East Michigan Avenue, ${town}, Michigan`, lat: '1', lon: '2', address: { house_number: '219', road: 'East Michigan Avenue', town, state: 'Michigan', postcode } }];
  const cityOf = async (q: string) => (await ask(q)).body[0].city;
  const onFile = (counts: Record<string, number>) => groupBy.mockResolvedValueOnce(Object.entries(counts).map(([city, n]) => ({ city, _count: { _all: n } })));

  it('is the city when it was typed, without a look at the sales', async () => {
    search.mockResolvedValue(inTownship('Paw Paw Township'));
    expect(await cityOf('219 E Michigan Ave, Paw Paw, MI')).toBe('Paw Paw');
    expect(await cityOf('219 E Michigan Ave, Paw Paw Township, MI')).toBe('Paw Paw Township');
    expect(groupBy).not.toHaveBeenCalled();
  });

  it('is the city when the sales with this ZIP code call it so', async () => {
    search.mockResolvedValue(inTownship('Paw Paw Township'));
    onFile({ 'Paw Paw': 3, 'Paw Paw Township': 1 });
    expect(await cityOf('219 E Michigan Ave')).toBe('Paw Paw');
    expect(groupBy.mock.calls[0][0].where).toMatchObject({ zip: { startsWith: '49079' }, city: { in: ['Paw Paw Township', 'Paw Paw'] }, deletedAt: null });
    onFile({ 'Paw Paw Township': 2 });
    expect(await cityOf('219 E Michigan')).toBe('Paw Paw Township');
  });

  it('is found under another name than the township, and a failed look leaves the township', async () => {
    search.mockResolvedValue(inTownship('Antwerp Township', '49071'));
    onFile({ Mattawan: 1 });
    expect(await cityOf('219 E Michigan Ave, mattawan, MI')).toBe('Mattawan');
    jest.spyOn(console, 'error').mockImplementation(() => {});
    groupBy.mockRejectedValueOnce(new Error('down'));
    expect(await cityOf('219 E Michigan Ave, Mattawan, Mich')).toBe('Antwerp Township');
  });
});
