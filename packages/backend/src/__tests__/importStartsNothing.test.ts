/**
 * Importing a route, controller or service starts nothing: no timer, no scheduled job, no server. index.ts starts all of
 * that. Otherwise a test that only imports a route runs real jobs, and its timers fire during whichever test comes next.
 *
 * Reads the source instead of importing 800 files. A job file that only index.ts imports may still schedule on import.
 */
import fs from 'fs';
import path from 'path';
import ts from 'typescript';

process.env.SOCIAL_TOKEN_ENC_KEY ||= 'a'.repeat(64);

const SRC = path.resolve(__dirname, '..');
const STARTS = /^(setInterval|setTimeout|setImmediate|(cron|nodeCron)\.schedule|.*\.(launch|listen))$/;
const name = (file: string) => path.relative(SRC, file).replace(/\\/g, '/');

interface Module { imports: string[]; starts: string[] }
const modules = new Map<string, Module>();

function resolve(from: string, spec: string): string | null {
  if (!spec.startsWith('.')) return null;
  const base = path.resolve(path.dirname(from), spec);
  return [`${base}.ts`, path.join(base, 'index.ts')].find((f) => fs.existsSync(f)) ?? null;
}

function read(file: string): Module {
  const known = modules.get(file);
  if (known) return known;
  const mod: Module = { imports: [], starts: [] };
  modules.set(file, mod);
  const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.ES2022, true);
  const add = (spec: ts.Expression | undefined) => {
    const target = spec && ts.isStringLiteral(spec) ? resolve(file, spec.text) : null;
    if (target) mod.imports.push(target);
  };
  const visit = (node: ts.Node, onImport: boolean): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const typesOnly = clause?.isTypeOnly || (!clause?.name && named && ts.isNamedImports(named) && named.elements.length > 0 && named.elements.every((e) => e.isTypeOnly));
      if (!typesOnly) add(node.moduleSpecifier);
      return;
    }
    if (ts.isExportDeclaration(node)) return node.isTypeOnly ? undefined : add(node.moduleSpecifier);
    if (ts.isCallExpression(node)) {
      // Loaded by a handler: the handler's test would start it.
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === 'require') add(node.arguments[0]);
      if (onImport && STARTS.test(node.expression.getText(source))) {
        mod.starts.push(`${name(file)}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${node.expression.getText(source)}`);
      }
      if (ts.isParenthesizedExpression(node.expression) && ts.isFunctionLike(node.expression.expression)) {
        ts.forEachChild(node.expression.expression, (child) => visit(child, onImport)); // (() => { ... })() runs at once
        return;
      }
    }
    ts.forEachChild(node, (child) => visit(child, onImport && !ts.isFunctionLike(node)));
  };
  visit(source, true);
  return mod;
}

const FOLDERS = ['routes', 'controllers', 'services', 'middleware', 'lib', 'utils', 'helpers'];
function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name.startsWith('__') ? [] : sources(p);
    return p.endsWith('.ts') && !p.endsWith('.d.ts') ? [p] : [];
  });
}

test('nothing a route, controller or service imports starts work on import', () => {
  const from = new Map<string, string | null>();
  const queue = FOLDERS.flatMap((f) => sources(path.join(SRC, f)));
  queue.forEach((f) => from.set(f, null));
  for (let file = queue.shift(); file; file = queue.shift()) {
    for (const next of read(file).imports) {
      if (from.has(next)) continue;
      from.set(next, file);
      queue.push(next);
    }
  }
  const chain = (file: string): string => {
    const parent = from.get(file);
    return parent ? `${name(file)} <- ${chain(parent)}` : name(file);
  };
  expect(from.size).toBeGreaterThan(500);
  // index.ts is the server itself. For the database import lib/prisma, which it re-exports.
  expect(from.has(path.join(SRC, 'index.ts')) ? chain(path.join(SRC, 'index.ts')) : 'not imported').toBe('not imported');
  expect([...from.keys()].flatMap((f) => read(f).starts.map((s) => `${s} (${chain(f)})`))).toEqual([]);
});

/** What index.ts starts for files that a route imports too: the same schedules they had when importing them started them. */
test.each([
  ['posStrandedSaleReconcileCron', 'schedulePosStrandedSaleReconcileCron', ['6,16,26,36,46,56 * * * *']],
  ['gmailHealthCron', 'scheduleGmailHealthCrons', ['30 6 * * *', '0 8 * * *', '0 */2 * * *']],
  ['deliverabilityMonitorJob', 'scheduleDeliverabilityMonitorCrons', ['0 19 * * 0', '0 */6 * * *']],
  ['organizerOnboardingDripJob', 'scheduleOrganizerOnboardingDripCron', ['0 11 * * *']],
  ['curatorReviewJob', 'scheduleCuratorReviewCron', ['0 3 * * 0']],
])('%s runs on its old schedule once index.ts starts it', (file, start, schedules) => {
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  const schedule = jest.fn();
  jest.isolateModules(() => {
    jest.doMock('node-cron', () => ({ __esModule: true, default: { schedule }, schedule }));
    jest.doMock('../lib/prisma', () => ({ prisma: {} }));
    const job = require(`../jobs/${file}`);
    expect(schedule).not.toHaveBeenCalled();
    job[start]();
  });
  expect(schedule.mock.calls.map(([when]) => when)).toEqual(schedules);

  const index = fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8');
  expect(index).toContain(`import { ${start} } from './jobs/${file}'`);
  expect(index.slice(index.indexOf('httpServer.listen('))).toMatch(new RegExp(`^  ${start}\\(\\);$`, 'm'));
});

test.each([
  ['./lib/prisma', 'startPoolMonitor'],
  ['./lib/redis', 'startRedisFallbackPurge'],
  ['./controllers/viewerController', 'startViewerCleanup'],
  ['./controllers/labelComposerController', 'startLabelBatchSweep'],
])('index.ts starts the timer of %s', (file, start) => {
  const index = fs.readFileSync(path.join(SRC, 'index.ts'), 'utf8');
  expect(index).toMatch(new RegExp(`import \\{[^}]*\\b${start}\\b[^}]*\\} from '${file}'`));
  expect(index.slice(index.indexOf('httpServer.listen('))).toMatch(new RegExp(`^  ${start}\\(\\);$`, 'm'));
});
