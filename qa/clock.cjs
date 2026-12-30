// Moves the clock of the process that loads it forward by QA_CLOCK_DAYS days, so posts dated in the future are public.
const shift = Number(process.env.QA_CLOCK_DAYS || 0) * 86400000;
if (shift) {
  const Real = Date;
  class Shifted extends Real {
    constructor(...a) { if (a.length) super(...a); else super(Real.now() + shift); }
    static now() { return Real.now() + shift; }
  }
  globalThis.Date = Shifted;
}
