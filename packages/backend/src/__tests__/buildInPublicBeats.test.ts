jest.mock('../lib/prisma', () => ({ prisma: {} }));

import { splitIntoBeats } from '../services/video/buildInPublicVideo';

const body =
  "Running a sale over several days? Adding it to your calendar now gives you a separate entry for each day, with that day's opening and closing time, instead of one long block that runs overnight from the first morning to the last afternoon. Shoppers can see at a glance when to show up.";

describe('splitIntoBeats', () => {
  it('keeps every word and never exceeds one card', () => {
    const beats = splitIntoBeats(body);
    expect(beats.join(' ')).toBe(body);
    expect(Math.max(...beats.map((b) => b.length))).toBeLessThanOrEqual(90);
  });
});
