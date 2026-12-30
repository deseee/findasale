/**
 * Deleting a sale only sets Sale.deletedAt, its status stays PUBLISHED. This reads the backend for queries that ask for
 * published sales and don't say what they do with deleted ones, because every one of them showed, mailed or counted sales that
 * were gone. Write `deletedAt: null` next to the status (in SQL: "deletedAt" IS NULL), or add the query below with the reason.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

const SRC = path.join(__dirname, '..');

/** File: how many are left, and why. */
const FINE: Record<string, [number, string]> = {
  'controllers/adminController.ts': [1, 'guide entries, not sales'],
  'controllers/itemController.ts': [1, 'the status of an item, next to a sale filter that has both'],
  'jobs/organizerOnboardingDripJob.ts': [2, 'IN_APP_SALE, spread into both, has deletedAt: null'],
  'routes/search.ts': [1, '/random: deletedAt is in embargoCondition, put into the same query'],
  'services/commandCenterService.ts': [3, 'the organizerId and deletedAt: null they are spread on'],
  'services/encyclopediaService.ts': [2, 'guide entries, not sales'],
  'services/organizerAnalyticsService.ts': [2, 'what was sold and paid this week still counts; the deleted sale is left out of the list'],
  'services/quarantineService.ts': [1, 'hides everything of a suspended account, and gives back exactly that'],
  'services/social/socialPublisherService.ts': [1, 'social posts, not sales'],
};

const sources = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : sources(file);
    return file.endsWith('.ts') ? [file] : [];
  });

/** The lines with a filter for published sales that says nothing of deleted ones. */
export function forgetful(code: string): number[] {
  const source = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
  const lines: number[] = [];
  const add = (node: ts.Node) => lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
  const visit = (node: ts.Node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const status = node.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText() === 'status');
      const what = status?.initializer;
      const filters = what && (ts.isStringLiteral(what) ? what.text === 'PUBLISHED' : ts.isObjectLiteralExpression(what) && /['"]PUBLISHED['"]/.test(what.getText()));
      const written = ts.isPropertyAssignment(node.parent) && ['data', 'create', 'update'].includes(node.parent.name.getText());
      if (filters && !written && !node.properties.some((p) => p.name?.getText() === 'deletedAt')) add(status!);
    }
    if ((ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) && /FROM "Sale"|JOIN "Sale"/.test(node.getText())) {
      if (/status"? (=|IN) [^\n]*'PUBLISHED'/.test(node.getText()) && !node.getText().includes('"deletedAt" IS NULL')) add(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return lines;
}

it('finds a filter that forgets deleted sales', () => {
  expect(forgetful(`prisma.sale.findMany({ where: { status: 'PUBLISHED' } });\nx({ sale: { status: { in: ['PUBLISHED', 'ENDED'] } } });`)).toEqual([1, 2]);
  expect(forgetful("prisma.$queryRaw`SELECT 1 FROM \"Sale\" s WHERE s.status = 'PUBLISHED'`")).toEqual([1]);
  expect(forgetful(`prisma.sale.findMany({ where: { status: 'PUBLISHED', deletedAt: null } }); prisma.sale.update({ where: { id }, data: { status: 'PUBLISHED' } });`)).toEqual([]);
  expect(forgetful("prisma.$queryRaw`SELECT 1 FROM \"Sale\" s WHERE s.status = 'PUBLISHED' AND s.\"deletedAt\" IS NULL`")).toEqual([]);
});

it('no query for published sales forgets that they can be deleted', () => {
  const left = Object.fromEntries(
    sources(SRC)
      .map((file): [string, number[]] => [path.relative(SRC, file).replace(/\\/g, '/'), forgetful(fs.readFileSync(file, 'utf8'))])
      .filter(([file, lines]) => lines.length !== (FINE[file]?.[0] ?? 0)),
  );
  expect(left).toEqual({});
});
