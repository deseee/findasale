// Run by .github/workflows/apply-prod-migrations.yml before anything touches the database. Refuses to go on unless every
// migration that `prisma migrate deploy` would run is in the run's `expected` list, and unless `migrate status` really
// gave an answer.
//
// Prisma 5.22 `migrate status` exits 1 both for normal states (migrations pending; a failed record when nothing is
// pending; diverged histories) and for real failures (cannot connect, bad schema, unmanaged database). So the exit code
// alone cannot be used: exit 0 must say the schema is up to date, and exit 1 must name the migrations.
const { spawnSync } = require('child_process');

const LIST_HEADER = /(not yet been applied|have failed):\s*$/;

/** Names listed under "... not yet been applied:" and "... have failed:", up to the next blank line. */
function listedMigrations(output) {
  const names = new Set();
  let inList = false;
  for (const line of String(output).split(/\r?\n/)) {
    if (LIST_HEADER.test(line)) inList = true;
    else if (!line.trim()) inList = false;
    else if (inList) names.add(line.trim());
  }
  return [...names];
}

/** Returns the pending/failed names, all of them expected. Throws otherwise. */
function checkStatus({ status, output, expected }) {
  if (status === 0 && /Database schema is up to date/.test(output)) return [];
  const names = status === 1 ? listedMigrations(output) : [];
  if (names.length === 0) throw new Error(`prisma migrate status failed (exit ${status}); refusing to apply.`);
  const allowed = String(expected || '').split(',').map((n) => n.trim());
  const unlisted = names.filter((n) => !allowed.includes(n));
  if (unlisted.length) {
    throw new Error(`Pending migration ${unlisted.join(', ')} is not in the expected list; refusing to apply.`);
  }
  return names;
}

module.exports = { checkStatus, listedMigrations };

if (require.main === module) {
  const r = spawnSync('npx', ['prisma', 'migrate', 'status'], { encoding: 'utf8', shell: process.platform === 'win32' });
  // stdout and stderr are kept apart by a blank line so a list in one never runs into the other
  const output = `${r.stdout || ''}\n\n${r.stderr || ''}`;
  console.log(output);
  try {
    const names = checkStatus({ status: r.status, output, expected: process.env.EXPECTED });
    console.log(`Pending or failed: ${names.join(', ') || 'none'}`);
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(1);
  }
}
