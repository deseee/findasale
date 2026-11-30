/**
 * isEmailDomainBlocked junk-address guards added Nov 2026 after outreach hard bounces:
 * a page label glued to the mailbox name, misspelled template placeholders, and
 * template addresses on catch-all demo domains (tu@email.com). Pure function, no DB.
 */
jest.mock('../lib/prisma', () => ({ prisma: {} }));
import { isEmailDomainBlocked } from '../services/suppressionService';

describe('outreach junk-address guard', () => {
  it.each([
    'addressmainstreetcloset@verizon.net',
    'mailtojohn@gmail.com',
    'placehoder@mail.com',
    'exmaple@gmail.com',
    'tu@email.com',
    'you@domain.com',
    'tucorreo@gmail.com',
    'example@youremail.com',
  ])('blocks %s', (addr) => {
    expect(isEmailDomainBlocked(addr)).toBe(true);
  });

  it.each([
    'contactus@estatesalesco.com',
    'emailus@thriftshop.org',
    'webstercountryfair@gmail.com',
    'jane.doe@mail.com',
    'tu@gmail.com',
    'info@careyauctions.com',
    'rachaelbuggs@gmail.com',
  ])('lets %s through', (addr) => {
    expect(isEmailDomainBlocked(addr)).toBe(false);
  });
});
