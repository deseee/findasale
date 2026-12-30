// The same clicks against the site as it is on main: this run has to see the fault.
process.env.QA_SIDE = 'main';
// Everything else was seen on main in run 52729708478; this time only the long link.
process.env.QA_LINK_ONLY = '1';
require('./csrf.cjs');
