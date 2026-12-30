import { nonUsCaReason } from '../countryGuard';

describe('nonUsCaReason', () => {
  it.each([
    [{ state: 'AR', city: 'Zaragoza', address: 'Calle Princesa, 12, 50005 Zaragoza (Zaragoza), España', lat: 41.6, lng: -0.9 }],
    [{ state: 'BC', city: 'Tijuana', address: 'Calle Puebla, Guillén, 22106 Tijuana, BC, México', lat: 32.5, lng: -117.0 }],
    [{ state: 'CA', city: 'San Francisco', address: 'Market Place, Romford, RM4 1, United Kingdom' }],
    [{ state: 'FL', city: 'Miami', address: 'ถนน ข้าวสาร, กรุงเทพมหานคร, 10200 ประเทศไทย' }],
    [{ state: 'FL', city: 'Miami', address: 'شارع الأمير طلال, 34427 الخبر, السعودية\u2069' }],
    [{ state: 'NCR', city: 'Pasig', address: 'Narra, 1609 Pasig, Philippines' }],
    [{ state: 'BC', city: 'Tijuana', countryCode: 'MEX' }],
    [{ state: 'BC', city: 'Tijuana', countryCode: 'MX' }],
    [{ state: 'AR', city: 'Somewhere', lat: 41.6, lng: -0.9 }],
    [{ state: 'BC', city: 'Guadalupe', address: 'Calle 5, Tijuana, Mexico', lat: 32.52, lng: -117.02 }],
    [{ state: 'AR', city: 'Centro', address: 'Calle Mayor 3, Zaragoza, Spain', lat: 41.65, lng: -0.88 }],
    [{ state: 'CA', city: 'San Francisco', address: 'Market Place, Romford, United Kingdom', lat: 37.77, lng: -122.42 }],
  ])('rejects %o', (listing) => {
    expect(nonUsCaReason(listing)).not.toBeNull();
  });

  it.each([
    [{ state: 'NM', city: 'Santa Fe', address: '1 Plaza, Santa Fe, New Mexico' }],
    [{ state: 'New Mexico', city: 'Santa Fe', address: '1 Plaza' }],
    [{ state: 'MO', city: 'Mexico', address: '100 W Jackson St, Mexico, MO 65265' }],
    [{ state: 'MO', city: 'Mexico', address: '100 W Jackson St, Mexico' }],
    [{ state: 'TX', city: 'Austin', address: '123 Calle España' }],
    [{ state: 'CA', city: 'San Diego', address: '500 Camino, España' , countryCode: 'USA' }],
    [{ state: 'CA', city: 'Los Angeles', address: 'Bazaar of Mexico, 19 Olvera St, Los Angeles, CA 90012, United States' }],
    [{ state: 'NY', city: 'Jamaica', address: '168-01 Jamaica Ave, Jamaica' }],
    [{ state: 'GA', city: 'Atlanta', address: '5 Peachtree St, Atlanta, Georgia' }],
    [{ state: 'D.C.', city: 'Washington', address: '' }],
    [{ state: 'ON', city: 'Toronto', address: '1444 Queen Street East, Toronto, ON M4L 1E1, Canada', countryCode: 'CAN', lat: 43.7, lng: -79.3 }],
    [{ state: 'AK', city: 'Anchorage', lat: 61.2, lng: -149.9 }],
    [{ state: 'HI', city: 'Honolulu', lat: 21.3, lng: -157.8 }],
    [{ state: 'PR', city: 'San Juan', lat: 18.4, lng: -66.1, countryCode: 'PRI' }],
    [{ state: 'TX', city: 'El Paso', lat: 31.76, lng: -106.49 }],
    [{ state: 'NY', city: 'Queens', address: '168-01 Jamaica Ave, Jamaica', lat: 40.71, lng: -73.79 }],
    [{ state: 'MO', city: 'Audrain County', address: '100 W Jackson St, Mexico', lat: 39.17, lng: -91.88 }],
    [{ state: 'IN', city: 'Miami County', address: '12 N Broadway, Peru', lat: 40.75, lng: -86.07 }],
    [{ state: 'Québec', city: 'Montréal', address: '1 rue Sherbrooke, Montréal' }],
    [{ state: 'Newfoundland & Labrador', city: "St. John's" }],
    [{ state: 'U.S. Virgin Islands', city: 'Christiansted', lat: 17.75, lng: -64.7 }],
  ])('accepts %o', (listing) => {
    expect(nonUsCaReason(listing)).toBeNull();
  });
});

describe('Western Australia', () => {
  it.each([
    [{ state: 'WA', placeText: 'Perth, WA, Australia' }], [{ state: 'WA', placeText: 'Mount Helena WA 6082' }],
    [{ state: 'WA', address: '12 Elliott Rd, Mount Helena, WA 6082' }], [{ state: 'WA', title: 'Garage sale Mount Helena, Western Australia' }],
    [{ state: 'WA', address: '3 King St, Newtown NSW 2042' }],
  ])('turns away %j', (input) => expect(nonUsCaReason(input)).toBeTruthy());

  it.each([
    [{ state: 'WA', placeText: 'Seattle, WA' }], [{ state: 'WA', placeText: 'Seattle, WA 98101' }], [{ state: 'WA', title: 'Seattle, WA 2026 yard sale' }],
    [{ state: 'WA', title: 'Yard sale Tacoma, WA 6100 Main St' }], [{ state: 'WA', address: 'Tacoma, WA 98406-6100' }], [{ state: 'IN', placeText: 'Peru, IN' }],
    [{ state: 'ME', placeText: 'Mexico' }], [{ state: 'TX', title: 'Act 2 resale, SA 2026 tour' }],
  ])('keeps %j', (input) => expect(nonUsCaReason(input)).toBeNull());
});
