/**
 * ebay-token-encryption.ts: encrypts the eBay tokens stored before encryption was switched on, or puts plain values back.
 * See services/ebayTokenStore.ts.
 *
 * Run it on the server, where the settings are the server's own (from packages/backend):
 *   node dist/scripts/ebay-token-encryption.js                      count only; changes nothing
 *   node dist/scripts/ebay-token-encryption.js --apply              encrypt what is still plain; safe to run again
 *   node dist/scripts/ebay-token-encryption.js --reverse            count what is encrypted
 *   node dist/scripts/ebay-token-encryption.js --reverse --apply    put plain values back; safe to run again
 *
 * Switching on: deploy the code everywhere, set EBAY_TOKENS_ENCRYPTED=true, wait for one token refresh (about two hours),
 * then --apply.
 * Going back: unset EBAY_TOKENS_ENCRYPTED and let that deploy finish, then --reverse --apply until --reverse counts none
 * left to convert. Only then deploy code from before this change: it can't read encrypted values.
 */
import { prisma } from '../lib/prisma';
import { convertStoredEbayTokens, ebayTokenErrorForLog } from '../services/ebayTokenStore';

export async function run(args: string[], db: any = prisma): Promise<number> {
  const unknown = args.filter((a) => a !== '--apply' && a !== '--reverse');
  if (unknown.length) {
    console.error(`Unknown option: ${unknown.join(' ')}`);
    return 1;
  }
  const write = args.includes('--apply');
  const result = await convertStoredEbayTokens(db, { encrypted: !args.includes('--reverse'), write });
  console.log(JSON.stringify(result, null, 2));
  if (result.refused) console.error(`Nothing was changed. ${result.refused}`);
  else if (!write) console.log('Counted only, nothing was changed. Add --apply to convert them.');
  else if (result.changedMeanwhile) console.log('Some rows changed while this ran. Run it again.');
  if (result.unreadable.length) console.error(`${result.unreadable.length} connections hold a value this SOCIAL_TOKEN_ENC_KEY can not read. They were left as they are.`);
  return result.refused || result.unreadable.length || (write && result.changedMeanwhile) ? 1 : 0;
}

if (require.main === module) {
  run(process.argv.slice(2))
    .catch((error) => {
      console.error(ebayTokenErrorForLog(error));
      return 1;
    })
    .then(async (code) => {
      await prisma.$disconnect();
      process.exit(code);
    });
}
