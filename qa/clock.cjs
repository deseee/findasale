// Loaded into the test backend only: moves its clock forward by the milliseconds in qa/out/clock, so hourly and daily limits
// can be reached in a few minutes. Nothing changes while the file is missing.
const fs = require('fs');
const file = process.env.QA_CLOCK;
if (file) {
  const Real = Date, now = Real.now.bind(Real);
  let ahead = 0;
  setInterval(() => { try { ahead = Number(fs.readFileSync(file, 'utf8')) || 0; } catch {} }, 200).unref();
  Real.now = () => now() + ahead;
  global.Date = new Proxy(Real, { construct: (t, a, n) => Reflect.construct(t, a.length ? a : [now() + ahead], n === global.Date ? t : n) });
}
