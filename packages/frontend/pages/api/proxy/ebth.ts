/**
 * EBTH search proxy (Vercel API route), called server to server by the backend's EBTH price adapter when its
 * EBTH_WORKER_URL points here. Same shared secret as the eBay proxy; the page source is returned as plain text.
 * Usage: GET /api/proxy/ebth?q=griswold+cast+iron&page=1 with the x-proxy-secret header.
 */
import type { NextApiRequest, NextApiResponse } from 'next';
import { isAuthorizedProxyRequest } from '../../../lib/proxySecret';

const first = (value: string | string[] | undefined): string => (Array.isArray(value) ? value[0] : value) ?? '';

export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!isAuthorizedProxyRequest(req.headers['x-proxy-secret'], process.env.EBAY_PROXY_SECRET)) {
    return res.status(403).json({ error: 'Forbidden' });
  }

  const query = first(req.query.q);
  const page = Math.min(Math.max(parseInt(first(req.query.page), 10) || 1, 1), 50);
  const ebthUrl = `https://www.ebth.com/search?utf8=%E2%9C%93&q=${encodeURIComponent(query)}&page=${page}&status=closed`;

  try {
    const response = await fetch(ebthUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.5',
      },
    });

    const html = await response.text();
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).send(html);
  } catch (err) {
    console.error('[proxy/ebth] upstream request failed:', (err as Error).message);
    res.status(502).json({ error: 'Upstream request failed' });
  }
}
