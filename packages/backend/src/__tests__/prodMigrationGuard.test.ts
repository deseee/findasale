/**
 * The two scripts apply-prod-migrations.yml runs before `prisma migrate deploy`. The status texts are Prisma 5.22's.
 * The last test needs the CI Postgres.
 */
import { PrismaClient } from '@prisma/client';
const { checkStatus } = require('../../../database/scripts/check-pending-migrations');
const { waitForMigrationLock, LOCK_SQL, LOCK_MARKER } = require('../../../database/scripts/resolve-failed-backfill');

const head = 'Datasource "db": PostgreSQL\n\n3 migrations found in prisma/migrations\n';
const pending = `${head}Following migrations have not yet been applied:\nm_one\nm_two\n\nTo apply migrations in development run prisma migrate dev.\n`;
const failed = `${head}\n\nFollowing migration have failed:\nm_one\n\nDuring development if the failed migration(s) ...\n`;

describe('check-pending-migrations', () => {
  it('lets pending and failed migrations through only when every one is expected', () => {
    expect(checkStatus({ status: 1, output: pending, expected: 'm_one, m_two' })).toEqual(['m_one', 'm_two']);
    expect(checkStatus({ status: 1, output: failed, expected: 'm_one' })).toEqual(['m_one']);
    expect(() => checkStatus({ status: 1, output: pending, expected: 'm_one' })).toThrow('m_two is not in the expected list');
    expect(() => checkStatus({ status: 1, output: failed, expected: 'm_two' })).toThrow('m_one is not in the expected list');
  });

  it('accepts an up to date database', () => {
    expect(checkStatus({ status: 0, output: `${head}\nDatabase schema is up to date!\n`, expected: '' })).toEqual([]);
  });

  it.each([
    [1, "Error: P1001: Can't reach database server at `db:5432`\n"],
    [1, 'The current database is not managed by Prisma Migrate.\n'],
    [0, ''],
    [null, ''],
    [127, 'npx: command not found'],
  ])('fails the job when status gave no answer (exit %s)', (status, output) => {
    expect(() => checkStatus({ status, output, expected: 'm_one' })).toThrow('migrate status failed');
  });
});

describe('waiting for a previous run to release the migration lock', () => {
  const locked = { status: 1, output: `ERROR: ${LOCK_MARKER}` };
  const opts = (answers: { status: number; output: string }[]) => ({
    run: () => (answers.length > 1 ? answers.shift()! : answers[0]), sleep: jest.fn(), log: () => undefined, attempts: 3,
  });

  it('goes on once the lock is free', () => {
    const o = opts([locked, locked, { status: 0, output: '' }]);
    expect(waitForMigrationLock(o)).toBe(2);
    expect(o.sleep).toHaveBeenCalledTimes(2);
  });

  it('says to re-run when it stays held, and does not read a connection error as a held lock', () => {
    expect(() => waitForMigrationLock(opts([locked]))).toThrow('Wait a few minutes and re-run');
    expect(() => waitForMigrationLock(opts([{ status: 1, output: 'P1001' }]))).toThrow('Could not check');
  });

  it('the lock query sees Prisma\'s advisory lock held by another session', async () => {
    const prisma = new PrismaClient();
    try {
      await prisma.$executeRawUnsafe(LOCK_SQL);
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SELECT pg_advisory_xact_lock(72707369)');
        await expect(prisma.$executeRawUnsafe(LOCK_SQL)).rejects.toThrow(LOCK_MARKER);
      }, { timeout: 20000 });
      await prisma.$executeRawUnsafe(LOCK_SQL);
    } finally {
      await prisma.$disconnect();
    }
  });
});
