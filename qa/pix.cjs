// Prints the small pictures of this job as base64 between markers, so they can be read from the job log.
const fs = require('fs');
const path = require('path');
const dir = path.resolve('qa/out/pix');
for (const f of fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []) {
  const b = fs.readFileSync(path.join(dir, f)).toString('base64');
  console.log(`@@PIC ${f} ${b.length}`);
  for (let i = 0; i < b.length; i += 4000) console.log(b.slice(i, i + 4000));
  console.log('@@END');
}
