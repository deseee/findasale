/** Website address job selects directory rows only; the mail server check always ends. */

const mockQueryRaw = jest.fn();
jest.mock('../../lib/prisma', () => ({ prisma: { $queryRaw: (...a: any[]) => mockQueryRaw(...a) } }));
jest.mock('@prisma/client', () => ({ Prisma: { sql: (parts: string[]) => parts.join('?') } }));
jest.mock('../../services/scraper/sources/organizerWebsite', () => ({ scrapeOrganizerWebsiteAddress: jest.fn() }));

import { EventEmitter } from 'events';
import net from 'net';
import { runOrganizerWebsiteAddressEnrichment } from '../organizerWebsiteAddressCron';
import { smtpCheck } from '../smtpPermutationVerifyJob';

it('only unclaimed directory organizers get an address from their website', async () => {
  mockQueryRaw.mockResolvedValue([]);
  await runOrganizerWebsiteAddressEnrichment();
  const sql = mockQueryRaw.mock.calls[0][0];
  expect(sql).toContain('"isClaimed" = false');
  expect(sql).toContain('"isUnmanagedListing" = true');
});

describe('smtpCheck', () => {
  class FakeSocket extends EventEmitter {
    destroyed = false;
    setTimeout() { return this; }
    connect() { return this; }
    write() { return true; }
    destroy() { this.destroyed = true; }
  }
  let socket: FakeSocket;
  let spy: jest.SpyInstance;
  beforeEach(() => {
    spy = jest.spyOn(net as any, 'Socket').mockImplementation(function () {
      socket = new FakeSocket();
      return socket;
    } as any);
  });
  afterEach(() => spy.mockRestore());

  it('accepts on a normal conversation', async () => {
    const p = smtpCheck('info@example.com', 'mx.example.com');
    for (const line of ['220 hi\r\n', '250 ok\r\n', '250 ok\r\n', '250 ok\r\n']) socket.emit('data', Buffer.from(line));
    expect(await p).toBe('accepted');
  });

  it('ends at the deadline when the server keeps sending', async () => {
    const p = smtpCheck('info@example.com', 'mx.example.com', 40);
    const drip = setInterval(() => socket.emit('data', Buffer.from('. ')), 5);
    expect(await p).toBe('timeout');
    clearInterval(drip);
    expect(socket.destroyed).toBe(true);
  });

  it('ends when the reply is far larger than any real one', async () => {
    const p = smtpCheck('info@example.com', 'mx.example.com');
    socket.emit('data', Buffer.alloc(70 * 1024, 'a'));
    expect(await p).toBe('error');
  });
});
