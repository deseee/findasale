// Stands in for the two outside services the csrf journey needs: the assistant behind the support chat and the mail sender.
// Every call is written down, so a journey can count what really reached them.
const http = require('http');
const fs = require('fs');
const path = require('path');
const out = path.resolve('qa/out');
const REAL = 'To close a sale early:\n\n1. Open your **Dashboard** and pick the sale.\n2. Press **Edit Sale**.\n3. Press **Close Early** at the top.\n\nYou can reopen it later. If it does not work, email support@finda.sale.';
// A long answer with every mark the assistant is known to use, and some it must never be able to use.
const long = (n) => `Guide number ${n}: **how to get paid** for a sale.\n\nFirst line of the address\nSecond line of the address\nThird line of the address\n\n1. Open your **Dashboard** and pick the sale you want to work on.\n2. Press **Edit Sale**, then look for the payments box at the top.\n3) Press Setup Payments and sign in to Square.\n4. Check your bank details. Two things matter:\n   - the name on the account\n   - the last four digits\n5. Go back to [your orders](/organizer/orders) and answer what waits there.\n6. Read [the help page](https://example.com/help) if a step looks different.\n\n### If it does not work\n\n* Sign out and in again.\n* Try [this](javascript:alert(1)) never.\n\n<u>not html</u> and a very long word: ${'abcdefghij'.repeat(7)}\n\nWrite to [support@finda.sale](mailto:support@finda.sale) or see *Settings*.\n\nThat is all of guide number ${n}. It is long on purpose, so that it does not fit into the window at once.`;
http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', () => {
    const send = (code, data) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(data)); };
    let data = {}; try { data = JSON.parse(body); } catch {}
    if (req.url.startsWith('/v1/messages')) {
      const q = String(data.messages?.[0]?.content || '');
      fs.appendFileSync(path.join(out, 'questions.jsonl'), JSON.stringify({ q, model: data.model, key: !!req.headers['x-api-key'] }) + '\n');
      if (/break now/.test(q)) return send(500, { type: 'error', error: { type: 'api_error', message: 'stand-in fault' } });
      return send(200, { id: 'msg_qa', type: 'message', role: 'assistant', model: data.model, stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 40, output_tokens: 20 },
        content: [{ type: 'text', text: /^Long answer/.test(q) ? long(q.match(/\d+/)[0]) : /close a sale/.test(q) ? REAL : `Here is the answer to: ${q}` }] });
    }
    if (req.url.startsWith('/emails')) {
      fs.appendFileSync(path.join(out, 'mails.jsonl'), JSON.stringify({ to: data.to, subject: data.subject, html: data.html, at: Date.now() }) + '\n');
      return send(200, { id: `mail-${Date.now()}` });
    }
    console.log('unknown', req.method, req.url); send(404, {});
  });
}).listen(4020, () => console.log('stand-in on 4020'));
