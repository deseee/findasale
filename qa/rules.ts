// Stays open during the refunds journey and does, one line at a time, what the server does by itself: what follows a paid
// purchase, what follows a refund, and the two daily jobs of 02:20 and 02:25 UTC. Everything it runs is the product's code.
import { createInterface } from 'readline';
import { awardSquarePurchaseEngagement } from '../packages/backend/src/services/squarePurchaseEngagementService';
import { takeBackRefundedPurchaseXp, clawBackChargebackXp, restoreChargebackXp, xpEarnersOfPurchase } from '../packages/backend/src/services/xpService';
import { processDeferredReferralRewards } from '../packages/backend/src/jobs/referralRewardAgeGateJob';
import { recomputeReputationScores } from '../packages/backend/src/jobs/reputationScoreJob';

const todo: Record<string, (ids: string[]) => Promise<unknown>> = {
  paid: async (ids) => { for (const id of ids) await awardSquarePurchaseEngagement(id); },
  refunded: async (ids) => { for (const id of ids) await takeBackRefundedPurchaseXp(id); },
  refundedAtOnce: async (ids) => { await Promise.all(ids.map((id) => takeBackRefundedPurchaseXp(id))); },
  disputed: async (ids) => { for (const id of ids) for (const u of await xpEarnersOfPurchase(id)) await clawBackChargebackXp(id, u); },
  won: async (ids) => { for (const id of ids) for (const u of await xpEarnersOfPurchase(id)) await restoreChargebackXp(id, u, `qa-dispute-${id}`); },
  jobs: async () => { await processDeferredReferralRewards(); await recomputeReputationScores(); },
  jobsTwiceAtOnce: async () => { await Promise.all([processDeferredReferralRewards(), processDeferredReferralRewards(), recomputeReputationScores(), recomputeReputationScores()]); },
};
let last: Promise<unknown> = Promise.resolve();
createInterface({ input: process.stdin }).on('line', (line) => {
  const [n, what, ids] = JSON.parse(line);
  last = last.then(() => todo[what](ids)).then(() => console.log(`@@DONE ${n}`), (e) => console.log(`@@DONE ${n} ${String(e?.message || e).slice(0, 300)}`));
}).on('close', () => last.then(() => process.exit(0)));
console.log('@@DONE 0');
