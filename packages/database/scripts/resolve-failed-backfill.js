// Run by .github/workflows/apply-prod-migrations.yml before `prisma migrate deploy`.
// If either legendary-hold migration fails or the job is cancelled, Prisma records it as failed and refuses every later
// deploy (P3009). Both are safe to run again:
//   z20261229000001  one multi-statement script, so Postgres applies all of it or none (lock retries exhausted leave
//                    nothing behind), and every statement in it can be repeated;
//   z20261229000002  commits in batches and skips rows already stamped.
// This marks such a record rolled back so the deploy runs it again. It never resolves any other migration, and only
// acts on a name the run's `expected` list contains.
// (`prisma migrate status` only reports failed migrations when nothing else is pending, so the record is checked
// directly.)
// A cancelled job can leave its database session running, still holding Prisma's advisory lock, and deploy would then
// stop with P1002. The script first waits for that lock to be free.
const { spawnSync } = require('child_process');

const RECOVERABLE = ['z20261229000001_item_legendary_hold', 'z20261229000002_item_legendary_hold_backfill'];
const MARKER = 'FAS_MIGRATION_FAILED';
const detectSql = (name) => `DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "_prisma_migrations"
              WHERE "migration_name" = '${name}' AND "finished_at" IS NULL AND "rolled_back_at" IS NULL) THEN
    RAISE EXCEPTION '${MARKER}';
  END IF;
END $$;`;

// The key `prisma migrate` takes with pg_advisory_lock.
const PRISMA_LOCK = 72707369;
const LOCK_MARKER = 'FAS_MIGRATION_LOCKED';
const LOCK_SQL = `DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_locks
              WHERE locktype = 'advisory' AND classid = 0 AND objid = ${PRISMA_LOCK} AND objsubid = 1 AND granted
                AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) THEN
    RAISE EXCEPTION '${LOCK_MARKER}';
  END IF;
END $$;`;
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Waits while another migration run holds the lock (default 24 x 15s = 6 minutes). */
function waitForMigrationLock({ run = prisma, log = console.log, sleep = sleepSync, attempts = 24, delayMs = 15000 } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    const check = run(['db', 'execute', '--schema', 'prisma/schema.prisma', '--stdin'], LOCK_SQL);
    if (check.status === 0) return attempt;
    if (!check.output.includes(LOCK_MARKER)) throw new Error(`Could not check the migration lock:\n${check.output}`);
    if (attempt >= attempts) {
      throw new Error('A previous migration run is still finishing (it holds the migration lock). Wait a few minutes and re-run.');
    }
    log('A previous migration run is still finishing; waiting for it.');
    sleep(delayMs);
  }
}

function prisma(args, input) {
  const r = spawnSync('npx', ['prisma', ...args], { input, encoding: 'utf8', shell: process.platform === 'win32' });
  return { status: r.status, output: `${r.stdout || ''}${r.stderr || ''}${r.error ? r.error.message : ''}` };
}

/** Returns the names it marked rolled back. Throws when it cannot tell, or cannot resolve. */
function recover({ expected, run = prisma, log = console.log }) {
  const names = String(expected || '').split(',').map((n) => n.trim());
  const resolved = [];
  for (const name of RECOVERABLE) {
    if (!names.includes(name)) {
      log(`${name} is not in the expected list; it is not resolved.`);
      continue;
    }
    const check = run(['db', 'execute', '--schema', 'prisma/schema.prisma', '--stdin'], detectSql(name));
    if (check.status === 0) {
      log(`${name} is not recorded as failed.`);
      continue;
    }
    if (!check.output.includes(MARKER)) throw new Error(`Could not check the migration history:\n${check.output}`);
    log(`${name} is recorded as failed or unfinished; marking it rolled back so deploy runs it again.`);
    const result = run(['migrate', 'resolve', '--rolled-back', name, '--schema', 'prisma/schema.prisma']);
    if (result.status !== 0) throw new Error(`migrate resolve failed:\n${result.output}`);
    resolved.push(name);
  }
  return resolved;
}

module.exports = { recover, waitForMigrationLock, LOCK_SQL, LOCK_MARKER, RECOVERABLE, MARKER, detectSql };

if (require.main === module) {
  try {
    waitForMigrationLock();
    recover({ expected: process.env.EXPECTED });
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
