// Runs the daily "you pay for a pass your rank includes" notice once, as the job at 01:00 UTC does.
import { notifyPayingGrandmasters } from '../packages/backend/src/jobs/squareBillingChargeJob';
notifyPayingGrandmasters().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
