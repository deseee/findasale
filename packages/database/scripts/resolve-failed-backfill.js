// Run by .github/workflows/apply-prod-migrations.yml before `prisma migrate deploy`.
// The legendary-hold backfill commits in batches and is safe to run again, but if it fails or the job is cancelled
// Prisma records it as failed and refuses every later deploy (P3009). This marks that one record rolled back so the
// deploy runs it again. It never resolves any other migration, and only acts when the run's `expected` list names it.
// (`prisma migrate status` does not report failed migrations, so the record is checked directly.)
const { spawnSync } = require('child_process');

const BACKFILL = 'z20261229000002_item_legendary_hold_backfill';
const MARKER = 'FAS_BACKFILL_FAILED';
const DETECT_SQL = `DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "_prisma_migrations"
              WHERE "migration_name" = '${BACKFILL}' AND "finished_at" IS NULL AND "rolled_back_at" IS NULL) THEN
    RAISE EXCEPTION '${MARKER}';
  END IF;
END $$;`;

function prisma(args, input) {
  const r = spawnSync('npx', ['prisma', ...args], { input, encoding: 'utf8', shell: process.platform === 'win32' });
  return { status: r.status, output: `${r.stdout || ''}${r.stderr || ''}${r.error ? r.error.message : ''}` };
}

/** Returns 'not-expected' | 'nothing-to-do' | 'resolved'. Throws when it cannot tell, or cannot resolve. */
function recover({ expected, run = prisma, log = console.log }) {
  const names = String(expected || '').split(',').map((n) => n.trim());
  if (!names.includes(BACKFILL)) {
    log(`${BACKFILL} is not in the expected list; nothing is resolved.`);
    return 'not-expected';
  }
  const check = run(['db', 'execute', '--schema', 'prisma/schema.prisma', '--stdin'], DETECT_SQL);
  if (check.status === 0) {
    log(`${BACKFILL} is not recorded as failed.`);
    return 'nothing-to-do';
  }
  if (!check.output.includes(MARKER)) throw new Error(`Could not check the migration history:\n${check.output}`);
  log(`${BACKFILL} is recorded as failed or unfinished; marking it rolled back so deploy runs it again.`);
  const resolved = run(['migrate', 'resolve', '--rolled-back', BACKFILL, '--schema', 'prisma/schema.prisma']);
  if (resolved.status !== 0) throw new Error(`migrate resolve failed:\n${resolved.output}`);
  return 'resolved';
}

module.exports = { recover, BACKFILL, MARKER, DETECT_SQL };

if (require.main === module) {
  try {
    recover({ expected: process.env.EXPECTED });
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
