// Stands in for the outside photo host. The site's own upload route, its checks and its photo library run for real and post
// the file here; it is kept in qa/out/uploads and the browser is shown that very file.
const http = require('http');
const fs = require('fs');
const path = require('path');
const dir = path.resolve('qa/out/uploads');
let n = 0;
http.createServer((req, res) => {
  const parts = [];
  req.on('data', (d) => parts.push(d));
  req.on('end', () => {
    const body = Buffer.concat(parts);
    const from = body.indexOf(Buffer.from([0xff, 0xd8, 0xff]));
    const to = body.lastIndexOf(Buffer.from([0xff, 0xd9]));
    if (from < 0) { console.log('no picture in', req.method, req.url, body.length); res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end('{"error":{"message":"no picture"}}'); }
    const name = `up${++n}-${process.pid}.jpg`;
    fs.writeFileSync(path.join(dir, name), body.subarray(from, to + 2));
    console.log('stored', name, req.url, to + 2 - from);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ public_id: `findasale/${name.slice(0, -4)}`, version: 1, format: 'jpg', resource_type: 'image', secure_url: `https://res.cloudinary.com/qa/image/upload/v1/findasale/${name}`, url: `http://res.cloudinary.com/qa/image/upload/v1/findasale/${name}` }));
  });
}).listen(4010, () => console.log('photo host on 4010'));
