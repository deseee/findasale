// Runs the daily Hunt Pass steps once, as the job at 01:00 UTC does. Square is the stand-in of qa/outside.cjs.
import { runHuntPassBilling } from '../packages/backend/src/jobs/squareBillingChargeJob';
runHuntPassBilling().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
