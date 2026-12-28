/** eBay's notification public key: asked for through the site proxy, and usable to check a signature. */
import crypto from 'crypto';
jest.mock('../../lib/prisma', () => ({ prisma: {} }));

it('sends a path the proxy accepts and returns a key that verifies', async () => {
  const saved = { fetch: global.fetch, id: process.env.EBAY_CLIENT_ID, secret: process.env.EBAY_CLIENT_SECRET };
  process.env.EBAY_CLIENT_ID = 'id';
  process.env.EBAY_CLIENT_SECRET = 'secret';
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const oneLine = (publicKey.export({ type: 'spki', format: 'pem' }) as string).replace(/\n/g, '');
  const urls: string[] = [];
  global.fetch = (async (url: string) => {
    urls.push(url);
    const body = url.includes('action=token') ? { access_token: 'app', expires_in: 7200 } : { algorithm: 'ECDSA', digest: 'SHA1', key: oneLine };
    return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
  }) as any;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const pem = await require('../ebayHttp').getEbayNotificationPublicKey('kid-1');
    expect(new URL(urls[1]).searchParams.get('path')).toBe('/commerce/notification/v1/public_key/kid-1');
    const raw = Buffer.from('{"metadata":{}}');
    const signature = crypto.sign('sha1', raw, { key: privateKey, dsaEncoding: 'der' });
    expect(crypto.verify('sha1', raw, { key: pem, dsaEncoding: 'der' }, signature)).toBe(true);
    expect(crypto.verify('sha1', Buffer.from('{}'), { key: pem, dsaEncoding: 'der' }, signature)).toBe(false);
  } finally {
    global.fetch = saved.fetch;
    process.env.EBAY_CLIENT_ID = saved.id;
    process.env.EBAY_CLIENT_SECRET = saved.secret;
  }
});
