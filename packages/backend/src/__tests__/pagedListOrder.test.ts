/**
 * Rows that tie in a list's order come back in any order, so a list read page by page repeats some and never shows others
 * (GET /api/sales, Dec 2026: 1,132 rows over all pages, 1,106 different ones). Every paged list ends its order with a
 * unique column. This reads the source, so a new list without one fails here.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const SRC = path.join(__dirname, '..');
const DIRS = ['controllers', 'routes', 'services', 'jobs'];

/** Unique without an id. */
const FINE: Record<string, string> = {
  'services/priceBook/runService.ts': '@@unique([runId, itemId]), one run at a time, ordered by itemId',
};

const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === '__tests__' ? [] : files(full);
    return e.name.endsWith('.ts') ? [full] : [];
  });

const HAS_ID = /\bid:/;

/** The paged Prisma lists in this code whose order can tie, by line. */
export function tiedLists(code: string): number[] {
  const sf = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
  const found: number[] = [];
  const visit = (node: ts.Node) => {
    ts.forEachChild(node, visit);
    if (!ts.isCallExpression(node) || !/\.findMany$/.test(node.expression.getText(sf))) return;
    const arg = node.arguments[0];
    if (!arg || !ts.isObjectLiteralExpression(arg)) return;
    const prop = (name: string) => arg.properties.find((p) => p.name?.getText(sf) === name);
    const cursor = arg.properties.some((p) => ts.isSpreadAssignment(p) && /\bcursor:/.test(p.getText(sf)));
    if (!(prop('skip') && prop('take')) && !prop('cursor') && !cursor) return;
    const order = prop('orderBy');
    let ok = false;
    if (order && ts.isPropertyAssignment(order) && !ts.isIdentifier(order.initializer)) ok = HAS_ID.test(order.getText(sf));
    else if (order) {
      // A variable: everything it is set to in this file.
      const name = ts.isPropertyAssignment(order) ? order.initializer.getText(sf) : 'orderBy';
      const values = [...code.matchAll(new RegExp(`\\b${name}(?:: *\\w+)? = ([\\s\\S]*?);\\n`, 'g'))].map((m) => m[1]);
      ok = values.length > 0 && values.every((v) => HAS_ID.test(v));
    }
    if (!ok) found.push(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1);
  };
  visit(sf);
  return found;
}

it('every list read in pages has an order that cannot tie', () => {
  const all = DIRS.flatMap((d) => files(path.join(SRC, d)));
  expect(all.length).toBeGreaterThan(300);
  const tied = all.flatMap((file) => {
    const rel = path.relative(SRC, file).split(path.sep).join('/');
    return rel in FINE ? [] : tiedLists(fs.readFileSync(file, 'utf8')).map((line) => `${rel}:${line}`);
  });
  expect(tied).toEqual([]);
});

it('knows one that can', () => {
  expect(tiedLists("p.sale.findMany({ skip, take: 10, orderBy: [{ isPinned: 'desc' }, { startDate: 'asc' }] })")).toEqual([1]);
  expect(tiedLists('p.sale.findMany({ skip, take: 10 })')).toEqual([1]);
  expect(tiedLists("p.a.findMany({ ...(c ? { cursor: { id: c }, skip: 1 } : {}), take: 5, orderBy: { createdAt: 'desc' } })")).toEqual([1]);
  expect(tiedLists("const orderBy = { a: 'asc' };\np.a.findMany({ skip, take, orderBy })")).toEqual([2]);
  expect(tiedLists("p.sale.findMany({ skip, take: 10, orderBy: [{ startDate: 'asc' }, { id: 'asc' }] })")).toEqual([]);
  expect(tiedLists("p.sale.findMany({ take: 10, orderBy: { startDate: 'asc' } })")).toEqual([]);
});
