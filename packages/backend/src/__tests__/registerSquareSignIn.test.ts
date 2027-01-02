/** The register offers card entry only when a card payment can go through (controllers/posController.ts getPosContext). */
import { prisma } from '../lib/prisma';
import { getPosContext } from '../controllers/posController';

const word = `pos-square-${Date.now()}`;
let userId = '';
let organizerId = '';

const context = async () => {
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json(b: any) { this.body = b; return this; } };
  await getPosContext({ user: { id: userId, roles: ['ORGANIZER'], role: 'ORGANIZER' }, query: {} } as any, res);
  expect(res.statusCode).toBe(200);
  expect(JSON.stringify(res.body)).not.toContain('sealed-');
  return { squareOnboarded: res.body.squareOnboarded, squareLocationId: res.body.squareLocationId };
};
const signIn = (data: Record<string, unknown>) => prisma.organizer.update({ where: { id: organizerId }, data });

beforeAll(async () => {
  const user = await prisma.user.create({ data: { email: `${word}@example.com`, name: 'Register test', roles: ['ORGANIZER'], role: 'ORGANIZER' } });
  userId = user.id;
  const organizer = await prisma.organizer.create({
    data: { userId, businessName: word, phone: '', address: '', squareMerchantId: word, squareLocationId: 'LOC', squareOnboarded: true },
  });
  organizerId = organizer.id;
});
afterAll(async () => {
  await prisma.organizer.deleteMany({ where: { id: organizerId } });
  await prisma.user.deleteMany({ where: { id: userId } });
  await prisma.$disconnect();
});

it('offers cards while the Square sign-in works', async () => {
  await signIn({ squareAccessTokenEncrypted: 'sealed-access', squareRefreshTokenEncrypted: 'sealed-refresh' });
  expect(await context()).toEqual({ squareOnboarded: true, squareLocationId: 'LOC' });
});

it.each([
  ['was taken away', { squareAccessTokenEncrypted: null, squareRefreshTokenEncrypted: null }],
  ['ran out and cannot be renewed', { squareAccessTokenEncrypted: 'sealed-access', squareRefreshTokenEncrypted: null, squareTokenExpiresAt: new Date(0) }],
])('does not offer cards when the sign-in %s, though Square was connected once', async (_why, data) => {
  await signIn(data);
  expect(await context()).toEqual({ squareOnboarded: false, squareLocationId: null });
});
