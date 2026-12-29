// Run by .github/workflows/apply-prod-migrations.yml before `prisma migrate deploy`.
// If either legendary-hold migration fails or the job is cancelled, Prisma records it as failed and refuses every later
// deploy (P3009). Both are safe to run again:
//   z20261229000001  one multi-statement script, so Postgres applies all of it or none (lock retries exhausted leave
//                    nothing behind), and every statement in it can be repeated;
//   z20261229000002  commits in batches and skips rows already stamped.
// This marks such a record rolled back so the deploy runs it again. It never resolves any other migration, and only
// acts on a name the run's `expected` list contains.
// (`prisma migrate status` does not report failed migrations, so the record is checked directly.)
const { spawnSync } = require('child_process');

const RECOVERABLE = ['z20261229000001_item_legendary_hold', 'z20261229000002_item_legendary_hold_backfill'];
const MARKER = 'FAS_MIGRATION_FAILED';
const detectSql = (name) => `DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM "_prisma_migrations"
              WHERE "migration_name" = '${name}' AND "finished_at" IS NULL AND "rolled_back_at" IS NULL) THEN
    RAISE EXCEPTION '${MARKER}';
  END IF;
END $$;`;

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

module.exports = { recover, RECOVERABLE, MARKER, detectSql };

if (require.main === module) {
  try {
    recover({ expected: process.env.EXPECTED });
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
