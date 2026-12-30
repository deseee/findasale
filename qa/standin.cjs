// Stands in for the two outside services the csrf journey needs: the assistant behind the support chat and the mail sender.
// Every call is written down, so a journey can count what really reached them.
const http = require('http');
const fs = require('fs');
const path = require('path');
const out = path.resolve('qa/out');
const REAL = 'To close a sale early:\n\n1. Open your **Dashboard** and pick the sale.\n2. Press **Edit Sale**.\n3. Press **Close Early** at the top.\n\nYou can reopen it later. If it does not work, email support@finda.sale.';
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
        content: [{ type: 'text', text: /close a sale/.test(q) ? REAL : `Here is the answer to: ${q}` }] });
    }
    if (req.url.startsWith('/emails')) {
      fs.appendFileSync(path.join(out, 'mails.jsonl'), JSON.stringify({ to: data.to, subject: data.subject }) + '\n');
      return send(200, { id: `mail-${Date.now()}` });
    }
    console.log('unknown', req.method, req.url); send(404, {});
  });
}).listen(4020, () => console.log('stand-in on 4020'));
