// Loaded before the backend (camera journey) or the billing job (limits journey) on the test copy only. It stands in for
// two outside services that cannot be reached here: Google's picture labels and Square. Nothing in the product is changed.
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');
const OUT = process.env.QA_OUT;
const read = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(OUT, f), 'utf8')); } catch { return d; } };
const note = (f, x) => fs.appendFileSync(path.join(OUT, f), JSON.stringify(x) + '\n');
try {
  const axios = createRequire(path.join(process.env.QA_ROOT, 'packages/backend/package.json'))('axios');
  const post = axios.post.bind(axios);
  axios.post = async (url, body, ...rest) => {
    if (!String(url).startsWith('https://vision.googleapis.com/')) return post(url, body, ...rest);
    const say = read('vision.json', { labels: [] }); // written by the journey
    note('vision.log', { bytes: Buffer.from(body.requests[0].image.content, 'base64').length });
    await new Promise((r) => setTimeout(r, say.wait || 0));
    if (say.fail) throw new Error('the picture service is down (test)');
    return { status: 200, data: { responses: [{ labelAnnotations: say.labels.map((description) => ({ description, score: 0.9 })) }] } };
  };
} catch (e) { if (process.env.QA_ROOT) console.error('[outside]', e.message); }
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = String(input?.url || input);
  if (!/squareup/.test(url)) return realFetch(input, init);
  let body = {}; try { body = JSON.parse(init.body || '{}'); } catch {}
  note('square.log', { method: init.method, url, body });
  const payment = { id: `qa-payment-${Date.now()}`, status: 'COMPLETED', amount_money: body.amount_money, customer_id: body.customer_id, reference_id: body.reference_id };
  const refund = /\/refunds/.test(url) ? { id: `qa-refund-${Date.now()}`, status: 'COMPLETED', payment_id: body.payment_id, amount_money: body.amount_money } : undefined;
  return new Response(JSON.stringify(refund ? { refund } : { payment }), { status: 200, headers: { 'Content-Type': 'application/json' } });
};
