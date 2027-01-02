#!/usr/bin/env python3
"""
Hide Sale rows that are outside the US and Canada (published under US/CA state codes by the
HERE Places scraper). DRY RUN BY DEFAULT.

  python3 scripts/cleanup-non-us-ca-sales.py            # dry run, read-only session
  python3 scripts/cleanup-non-us-ca-sales.py --apply    # hide the rows
  python3 scripts/cleanup-non-us-ca-sales.py --revert   # dry run of the reversal
  python3 scripts/cleanup-non-us-ca-sales.py --revert --apply

Database: env DATABASE_URL, else the DATABASE_URL line in .secrets.env.
Needs psycopg2 and Node 22.6+ (the rows are judged by the same countryGuard.ts the ingest uses).

Hiding = status 'CANCELLED' + deletedAt, which removes a sale from the sale page, listings,
sitemaps and both city-slug feeds, and keeps it out of the ENDED-only prune job. Nothing is
deleted. The previous status, deletedAt and cancellationReason are stored in cancellationReason
behind the marker below, which is what --revert restores from. Re-running is a no-op.
"""
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from collections import Counter
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GUARD = ROOT / 'packages/backend/src/services/scraper/countryGuard.ts'
MARKER = 'NON_US_CA_CLEANUP|'
PUBLIC_STATUSES = ('PUBLISHED', 'ENDED')  # what public pages and city-slug feeds read

try:
    import psycopg2
except ImportError:
    sys.path.append(str(ROOT / '.ops-pylibs'))
    import psycopg2


def database_url():
    url = os.environ.get('DATABASE_URL')
    if not url:
        for line in (ROOT / '.secrets.env').read_text(encoding='utf-8').splitlines():
            m = re.match(r'\s*(?:export\s+)?DATABASE_URL=(.*)', line)
            if m:
                url = m.group(1).strip().strip('"\'')
    if not url:
        sys.exit('DATABASE_URL not found')
    return url


def judge(rows):
    """rows: list of dicts -> list of rejection reasons (or None), from countryGuard.ts."""
    node = shutil.which('node')
    if not node:
        sys.exit('node not found')
    with tempfile.TemporaryDirectory() as tmp:
        (Path(tmp) / 'guard.mts').write_text(GUARD.read_text(encoding='utf-8'), encoding='utf-8')
        (Path(tmp) / 'run.mjs').write_text(
            "import { nonUsCaReason } from './guard.mts';\n"
            "let s = ''; process.stdin.setEncoding('utf8');\n"
            "for await (const c of process.stdin) s += c;\n"
            "process.stdout.write(JSON.stringify(JSON.parse(s).map(nonUsCaReason)));\n",
            encoding='utf-8')
        out = subprocess.run([node, '--experimental-strip-types', str(Path(tmp) / 'run.mjs')],
                             input=json.dumps(rows), capture_output=True, text=True, encoding='utf-8')
    if out.returncode != 0:
        sys.exit('guard failed: ' + out.stderr[-2000:])
    return json.loads(out.stdout)


def hide(cur, apply):
    cur.execute(
        'SELECT id, status, "deletedAt", "cancellationReason", "sourceName", address, city, state, zip, lat, lng '
        'FROM "Sale" WHERE status IN %s ORDER BY state, city, id', (PUBLIC_STATUSES,))
    cols = [d[0] for d in cur.description]
    sales = [dict(zip(cols, r)) for r in cur.fetchall()]
    reasons = judge([{k: s[k] for k in ('address', 'city', 'state', 'zip', 'lat', 'lng')} for s in sales])
    hits = [(s, why) for s, why in zip(sales, reasons) if why]

    print(f'public-status sales checked: {len(sales)}')
    print(f'outside US/Canada: {len(hits)}')
    for label, key in (
        ('by status / already soft-deleted', lambda s, w: (s['status'], s['deletedAt'] is not None)),
        ('by source', lambda s, w: s['sourceName']),
        ('by reason', lambda s, w: 'coordinates outside US/CA' if w.startswith('coordinates') else w),
        ('by published city, state', lambda s, w: f"{s['city']}, {s['state']}"),
    ):
        print(f'\n{label}:')
        for k, n in Counter(key(s, w) for s, w in hits).most_common():
            print(f'  {n:4d}  {k}')
    print('\nrows (id | published as | address):')
    for s, _ in hits:
        print(f"  {s['id']} | {s['city']}, {s['state']} | {s['address']}")

    if not apply:
        return 0
    changed = 0
    for s, _ in hits:
        previous = {
            'status': s['status'],
            'deletedAt': s['deletedAt'].isoformat() if s['deletedAt'] else None,
            'reason': s['cancellationReason'],
        }
        cur.execute(
            'UPDATE "Sale" SET status = %s, "deletedAt" = COALESCE("deletedAt", NOW()), '
            '"cancellationReason" = %s, "updatedAt" = NOW() WHERE id = %s AND status = %s',
            ('CANCELLED', MARKER + json.dumps(previous), s['id'], s['status']))
        changed += cur.rowcount
    return changed


def revert(cur, apply):
    cur.execute('SELECT id, "cancellationReason" FROM "Sale" WHERE status = %s AND "cancellationReason" LIKE %s',
                ('CANCELLED', MARKER.replace('_', r'\_') + '%'))
    rows = cur.fetchall()
    print(f'rows hidden by this script that would be restored: {len(rows)}')
    print(dict(Counter(json.loads(r[len(MARKER):])['status'] for _, r in rows)))
    if not apply:
        return 0
    changed = 0
    for sale_id, marked in rows:
        previous = json.loads(marked[len(MARKER):])
        cur.execute(
            'UPDATE "Sale" SET status = %s, "deletedAt" = %s::timestamp, "cancellationReason" = %s, '
            '"updatedAt" = NOW() WHERE id = %s AND "cancellationReason" = %s',
            (previous['status'], previous['deletedAt'], previous['reason'], sale_id, marked))
        changed += cur.rowcount
    return changed


def main():
    args = sys.argv[1:]
    if set(args) - {'--apply', '--revert'}:
        sys.exit(__doc__)
    apply = '--apply' in args
    conn = psycopg2.connect(database_url())
    if not apply:
        conn.set_session(readonly=True)
    try:
        cur = conn.cursor()
        changed = (revert if '--revert' in args else hide)(cur, apply)
        if apply:
            conn.commit()
            print(f'\nAPPLIED: {changed} rows changed')
        else:
            conn.rollback()
            print('\nDRY RUN: nothing was changed')
    finally:
        conn.close()


if __name__ == '__main__':
    main()
