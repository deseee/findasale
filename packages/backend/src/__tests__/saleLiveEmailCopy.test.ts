/** The "sale is live" email said that sharing in the first hour gives "2x more views". Nobody measured that. */
const send = jest.fn(async (_mail: { html: string }) => ({}));
jest.mock('../lib/subscriberEmailService', () => ({ subscriberEmailService: { emails: { send } } }));
jest.mock('../services/suppressionService', () => ({ suppressionService: { isSuppressed: async () => false } }));
jest.mock('../controllers/unsubscribeController', () => ({ buildUnsubscribeLinks: async () => ({ webUrl: 'https://finda.sale/u', listUnsubscribeHeader: '<x>' }) }));

import { sendSaleLiveEmail } from '../services/saleLiveEmailService';

it('still says why to share early, in the preview line, the heading and the box, without a figure', async () => {
  await sendSaleLiveEmail({ email: 'a@example.com', userId: 'u' }, { title: 'Yard sale', id: 's1' });
  const { html } = send.mock.calls[0][0];
  expect(html).not.toMatch(/more views|first hour|2(?:&times;|×|x )/i);
  expect(html).toContain('Share your sale early, so shoppers have time to plan a visit.');
  expect(html).toContain('Share it now: the sooner people hear about it, the more time they have to plan a visit.');
  expect(html).toMatch(/Share it early<\/strong> so friends and neighbors have time to plan a visit/);
});
