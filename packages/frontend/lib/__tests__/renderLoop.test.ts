/**
 * `const { data: list = [] } = useQuery(...)` gives a new list on every render for as long as there is no data. An effect that
 * depends on it and puts it in state then renders forever, and Next.js never gets to draw the page a redirect leads to: the
 * register, opened signed out, had the address of /login and an empty screen.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.join(__dirname, '../..');
const files = (dir: string): string[] =>
  fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(`${dir}/${e.name}`) : /\.tsx?$/.test(e.name) ? [`${dir}/${e.name}`] : []);

/** The names of query data with a fresh default that an effect copies into state. */
function endlessEffects(code: string): string[] {
  const names = Array.from(code.matchAll(/\bdata(?:: (\w+))? = (?:\[\]|\{\})/g)).map(([, name]) => name ?? 'data');
  const effects = Array.from(code.matchAll(/useEffect\(\(\) => \{([\s\S]*?)\n\s*\}, \[([^\]]*)\]\)/g));
  return names.filter((name) =>
    effects.some(([, body, deps]) => deps.split(',').some((dep) => dep.trim() === name) && new RegExp(`\\bset[A-Z]\\w*\\(${name}\\)`).test(body)));
}

test('no effect copies query data with a fresh default into state', () => {
  const effect = '  useEffect(() => {\n    setRows(rows);\n  }, [rows]);';
  assert.deepEqual(endlessEffects(`const { data: rows = [] } = useQuery({});\n${effect}`), ['rows']);
  assert.deepEqual(endlessEffects(`const { data: rows } = useQuery({});\n${effect}`), []);
  const found = ['pages', 'components', 'hooks'].flatMap(files).flatMap((file) =>
    endlessEffects(fs.readFileSync(path.join(root, file), 'utf8')).map((name) => `${file}: ${name}`));
  assert.deepEqual(found, []);
});
