/**
 * clean-photo-locations.ts: takes the embedded location out of photos stored before 2026-12-27, when new uploads began to
 * be cleaned. See services/photoMetadataCleanup.ts.
 *
 * Usage, with the backend's CLOUDINARY_* and R2_* settings in the environment:
 *   npx tsx src/scripts/clean-photo-locations.ts                      count only; changes nothing
 *   npx tsx src/scripts/clean-photo-locations.ts --apply --limit=20   replace the first 20
 *   npx tsx src/scripts/clean-photo-locations.ts --apply              replace them all; safe to run again
 *   npx tsx src/scripts/clean-photo-locations.ts --restore=all        put the originals back (or one public id)
 * Add --include-scraped for photos copied from other sites' listings.
 */
import { v2 as cloudinary } from 'cloudinary';
import { cleanStoredPhotos, restorePhotos } from '../services/photoMetadataCleanup';

const CLEANED_ON_UPLOAD_SINCE = new Date('2026-12-27T21:30:00Z');

const value = (name: string): string | undefined => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);

async function main(): Promise<void> {
  const unknown = process.argv.slice(2).filter((a) => !/^--(apply|include-scraped|limit=\d+|restore=.+)$/.test(a));
  if (unknown.length) throw new Error(`Unknown option: ${unknown.join(' ')}`);
  for (const name of ['CLOUDINARY_CLOUD_NAME', 'CLOUDINARY_API_KEY', 'CLOUDINARY_API_SECRET']) if (!process.env[name]) throw new Error(`${name} is not set`);
  cloudinary.config({
    cloud_name: process.env.CLOUDINARY_CLOUD_NAME, api_key: process.env.CLOUDINARY_API_KEY, api_secret: process.env.CLOUDINARY_API_SECRET, secure: true,
  });

  const restore = value('restore');
  if (restore) {
    const { restored, failed } = await restorePhotos(restore);
    console.log(`${restored} photos put back, ${failed.length} failed`, failed.slice(0, 20));
    return;
  }
  const apply = process.argv.includes('--apply');
  const result = await cleanStoredPhotos({
    apply, before: CLEANED_ON_UPLOAD_SINCE, includeScraped: process.argv.includes('--include-scraped'), limit: Number(value('limit') ?? Infinity),
  });
  console.log(JSON.stringify({ ...result, failed: result.failed.slice(0, 20), failedCount: result.failed.length }, null, 2));
  console.log(apply ? 'Done.' : 'Counted only, nothing was changed. Run it with --apply to replace them.');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
