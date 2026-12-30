// The same clicks against the site as it is on main: this run has to see the fault.
process.env.QA_SIDE = 'main';
require('./csrf.cjs');
