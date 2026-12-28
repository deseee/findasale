/** utils/redactPath.ts and its use in middleware/requestTimeout.ts: link tokens stay out of logs and error reports. */
jest.mock('../lib/eventLoopMonitor', () => ({ requestStarted: jest.fn(), requestEnded: jest.fn(), formatEventLoopSnapshot: () => 'loop' }));

import { redactPath, redactSentryEvent } from '../utils/redactPath';
import { suppressLateResponse } from '../middleware/requestTimeout';

describe('redactPath', () => {
  it.each([
    ['/api/consignors/portal/tok123', '/api/consignors/portal/:token'],
    ['/api/consignors/portal/tok123/square/start?x=1', '/api/consignors/portal/:token/square/start?x=1'],
    ['https://example.com/consignor/portal/tok123#square-payouts', 'https://example.com/consignor/portal/:token#square-payouts'],
    ['/api/consignor-intake/tok123', '/api/consignor-intake/:token'],
    ['/api/consignor-intake/tok123/submit', '/api/consignor-intake/:token/submit'],
    ['/api/consignor-intake/linktok', '/api/consignor-intake/:token'],
    ['https://example.com/consign/tok123', 'https://example.com/consign/:token'],
    ['/api/vendor-booth/tok123', '/api/vendor-booth/:token'],
    ['/api/vendor-booth/tok123/claim', '/api/vendor-booth/:token/claim'],
    ['/api/workspace/invite/accept/tok123', '/api/workspace/invite/accept/:token'],
    ['/api/organizers/claim/verify/tok123', '/api/organizers/claim/verify/:token'],
    ['GET /api/consignors/portal/tok123 took 12s', 'GET /api/consignors/portal/:token took 12s'],
  ])('%s', (input, expected) => {
    expect(redactPath(input)).toBe(expected);
    expect(redactPath(redactPath(input))).toBe(expected);
  });

  it.each([
    '/api/consignors/cm123/payout',
    '/api/consignor-intake/link',
    '/api/consignor-intake/link/rotate',
    '/api/consignor-intake/requests?status=PENDING',
    '/api/consignor-intake/requests/r1/approve',
    '/api/vendor-booth/my-booths',
    '/api/vendor-booth/booth1/payouts',
    '/api/billing/portal',
    '/api/items/i1',
  ])('leaves %s alone', (path) => {
    expect(redactPath(path)).toBe(path);
  });
});

describe('redactSentryEvent', () => {
  it('redacts the request, transaction, trace, spans and breadcrumbs, and returns the same event', () => {
    const url = 'https://api.example.com/api/consignors/portal/tok123';
    const event: any = {
      transaction: 'GET /api/consignors/portal/tok123',
      request: { url, headers: { referer: 'https://example.com/consignor/portal/tok123', host: 'api.example.com' } },
      contexts: { trace: { data: { 'http.url': url, 'http.status_code': 200 } } },
      spans: [{ description: 'GET ' + url, data: { 'url.full': url } }],
      breadcrumbs: [{ message: 'GET ' + url, data: { url } }],
    };
    expect(redactSentryEvent(event)).toBe(event);
    expect(JSON.stringify(event)).not.toContain('tok123');
    expect(event.request.headers.host).toBe('api.example.com');
    expect(event.contexts.trace.data['http.status_code']).toBe(200);
  });

  it('never throws on an event with none of those parts', () => {
    expect(redactSentryEvent({})).toEqual({});
    expect(redactSentryEvent({ spans: [null], breadcrumbs: 'x' } as any)).toBeTruthy();
  });
});

describe('requestTimeout logs', () => {
  it('the late response warning carries the redacted path', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const res: any = { json: jest.fn() };
    suppressLateResponse({ method: 'GET', originalUrl: '/api/consignors/portal/tok123', path: '/portal/tok123' } as any, res);
    res.json({});
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('/api/consignors/portal/:token');
    expect(warn.mock.calls[0][0]).not.toContain('tok123');
    warn.mockRestore();
  });
});
