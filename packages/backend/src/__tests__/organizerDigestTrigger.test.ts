/**
 * POST /api/organizer-digest/trigger honours BULK_EMAIL_ENABLED: off -> 409 skipped, digest not sent;
 * on -> digest sent. Real router over HTTP; auth and the digest service are mocks (no DB, no email).
 */
import http from 'http';
import { AddressInfo } from 'net';

const mockSendDigest = jest.fn();
let mockRole = 'ADMIN';

jest.mock('../middleware/auth', () => ({
  authenticate: (req: any, _res: any, next: any) => { req.user = { id: 'admin1', role: mockRole }; next(); },
}));
jest.mock('../services/organizerAnalyticsService', () => ({ sendOrganizerWeeklyDigest: (...a: any[]) => mockSendDigest(...a) }));

describe('POST /api/organizer-digest/trigger', () => {
  let server: http.Server;
  let base = '';
  const origFlag = process.env.BULK_EMAIL_ENABLED;

  beforeAll(async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const express = require('express');
    const router = require('../routes/organizerDigest').default;
    const app = express();
    app.use(express.json());
    app.use('/api/organizer-digest', router);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (origFlag === undefined) delete process.env.BULK_EMAIL_ENABLED; else process.env.BULK_EMAIL_ENABLED = origFlag;
  });
  beforeEach(() => {
    mockSendDigest.mockReset().mockResolvedValue(undefined);
    mockRole = 'ADMIN';
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  const trigger = () => fetch(`${base}/api/organizer-digest/trigger`, { method: 'POST' });

  it('skips sending (409, skipped) when BULK_EMAIL_ENABLED is unset', async () => {
    delete process.env.BULK_EMAIL_ENABLED;
    const res = await trigger();
    expect(res.status).toBe(409);
    expect((await res.json()).skipped).toBe(true);
    expect(mockSendDigest).not.toHaveBeenCalled();
  });

  it('skips sending when BULK_EMAIL_ENABLED is "false"', async () => {
    process.env.BULK_EMAIL_ENABLED = 'false';
    const res = await trigger();
    expect(res.status).toBe(409);
    expect(mockSendDigest).not.toHaveBeenCalled();
  });

  it('sends the digest (200) when BULK_EMAIL_ENABLED is "true"', async () => {
    process.env.BULK_EMAIL_ENABLED = 'true';
    const res = await trigger();
    expect(res.status).toBe(200);
    expect(mockSendDigest).toHaveBeenCalledTimes(1);
  });

  it('still rejects non-admins before the gate (403)', async () => {
    process.env.BULK_EMAIL_ENABLED = 'true';
    mockRole = 'ORGANIZER';
    const res = await trigger();
    expect(res.status).toBe(403);
    expect(mockSendDigest).not.toHaveBeenCalled();
  });
});
