import { tidyCity } from '../tidyCity';

it.each([
  ['Suite 101 Carlsbad', 'CA', 'Carlsbad'],
  ['Suite 10 Williamstown', 'NJ', 'Williamstown'],
  ['Ste B Clearwater', 'FL', 'Clearwater'],
  ['Ste A 3 West Palm Beach', 'FL', 'West Palm Beach'],
  ['Ste. 200, Plano', 'TX', 'Plano'],
  ['PO Box 220517 Great Neck', 'NY', 'Great Neck'],
  ['P.O. Box 12 Suite 4 Great Neck', 'NY', 'Great Neck'],
  ['Unit 4-B Del Mar', 'CA', 'Del Mar'],
  ['# 12 Tampa', 'FL', 'Tampa'],
  ['Seattle WA Seattle', 'WA', 'Seattle'],
  ['Plano, TX 75023', 'TX', 'Plano'],
  ['Kansas City KS', 'KS', 'Kansas City'],
  ['3303 Sturbridge Ln Sugar Land', 'TX', 'Sugar Land'],
  ['  Paw   Paw ', 'MI', 'Paw Paw'],
])('%s, %s is %s', (sent, state, city) => {
  expect(tidyCity(sent, state)).toEqual({ city, maybe: null });
});

it.each([
  ['Ste. Genevieve', 'MO'], ['Ste Marie', 'IL'], ['St. Louis', 'MO'], ['Unity', 'ME'], ['Lott', 'TX'], ['Boxford', 'MA'], ['Spaceville', 'TX'], ['Floral Park', 'NY'],
  ['Washington Court House', 'OH'], ['Washington', 'WA'], ['Texas City', 'TX'], ['Mc Donald', 'TN'], ['Lake In The Hills', 'IL'], ['Suite', 'TX'], ['Laneville', 'TX'],
  ['La', 'LA'], ['Ninety Six', 'SC'], ['Unit B', 'TX'], ['1000 S Warren', 'IN'], ["Coeur d'Alene", 'ID'], ['Winston-Salem', 'NC'], ['Montréal', 'QC'], ['Boulevard', 'CA'],
])('%s, %s stays as it is', (city, state) => {
  expect(tidyCity(city, state)).toEqual({ city, maybe: null });
});

it.each([
  ['Boulevard West Palm Beach', 'West Palm Beach'], ['Apache Boulevard Tempe', 'Tempe'], ['Parkway Fort Worth', 'Fort Worth'], ['Avenue San Francisco', 'San Francisco'],
  ['Boulevard Park', 'Park'], ['Highway City', 'City'],
])('%s may be %s, which only a list of towns can tell', (city, maybe) => {
  expect(tidyCity(city, 'CA')).toEqual({ city, maybe });
});
