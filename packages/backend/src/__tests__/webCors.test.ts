/** Requests from another website's page are refused with 403, not a 500 (2026-12-27). Real express and cors. */
import http from 'http';
import express from 'express';
import { webCors } from '../middleware/webCors';

describe('webCors', () => {
  let server: http.Server;
  let base = '';
  const reached = jest.fn();

  beforeAll(async () => {
    const app = express();
    app.use(webCors(['https://finda.sale']));
    app.all('/x', (_req, res) => { reached(); res.json({ ok: true }); });
    await new Promise<void>((r) => { server = app.listen(0, '127.0.0.1', () => r()); });
    base = `http://127.0.0.1:${(server.address() as any).port}/x`;
  });
  afterAll(() => new Promise((r) => server.close(r)));
  beforeEach(() => reached.mockClear());

  it('answers our own site, with credentials, including the preflight', async () => {
    for (const origin of ['https://finda.sale', 'https://findasale-ab12-patricks-projects-f27190f8.vercel.app']) {
      const r = await fetch(base, { headers: { origin } });
      expect(r.status).toBe(200);
      expect(r.headers.get('access-control-allow-origin')).toBe(origin);
      expect(r.headers.get('access-control-allow-credentials')).toBe('true');
      const pre = await fetch(base, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'PATCH', 'access-control-request-headers': 'content-type,x-csrf-token' } });
      expect(pre.status).toBe(204);
      expect(pre.headers.get('access-control-allow-methods')).toContain('PATCH');
      expect(pre.headers.get('access-control-allow-headers')).toContain('x-csrf-token');
    }
  });

  it('lets a request with no Origin through (servers, webhooks, apps)', async () => {
    expect((await fetch(base, { method: 'POST' })).status).toBe(200);
  });

  it('refuses another site with 403 and never reaches the route', async () => {
    for (const origin of ['https://example.org', 'https://finda.sale.example.org', 'null']) {
      const r = await fetch(base, { headers: { origin } });
      expect(r.status).toBe(403);
      expect((await r.json()).code).toBe('ORIGIN_NOT_ALLOWED');
      expect(r.headers.get('access-control-allow-origin')).toBeNull();
    }
    expect(reached).not.toHaveBeenCalled();
  });
});
