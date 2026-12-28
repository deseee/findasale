import { dedupeDigestSales, isInternalTestAddress } from '../utils/digestAudience';

describe('isInternalTestAddress', () => {
  it.each(['someone+qa0101@mail.com', 'a+QAsend@mail.com', 'user@example.com', 'x@sectest.invalid', 'y@host.test'])('leaves out %s', (email) => {
    expect(isInternalTestAddress(email)).toBe(true);
  });
  it.each(['shopper@gmail.com', 'first+sales@yahoo.com', 'qasim@mail.com', 'a@contest.com', 'b@myexample.com'])('keeps %s', (email) => {
    expect(isInternalTestAddress(email)).toBe(false);
  });
});

describe('dedupeDigestSales', () => {
  it('keeps the first of the same title, city and state', () => {
    const sales = [
      { id: '1', title: 'Largest Sale!!!', city: 'Downers Grove', state: 'IL' },
      { id: '2', title: 'LARGEST SALE', city: 'downers grove', state: 'il' },
      { id: '3', title: 'Largest Sale', city: 'Mokena', state: 'IL' },
    ];
    expect(dedupeDigestSales(sales).map((s) => s.id)).toEqual(['1', '3']);
  });
  it('never merges sales without a title', () => {
    expect(dedupeDigestSales([{ title: '' }, { title: null }])).toHaveLength(2);
  });
});
