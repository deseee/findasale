/**
 * What is typed in a field can be read in the dark theme. A field takes its text color from the page, which is light there, but
 * keeps the white background of the browser: white on white. So each field that is styled with classes says both.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const root = path.join(__dirname, '../..');
const files = (dir: string): string[] =>
  fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(`${dir}/${e.name}`) : e.name.endsWith('.tsx') ? [`${dir}/${e.name}`] : []);
const NOT_TYPED_IN = /^(checkbox|radio|range|file|hidden|color|submit|button)$/;

/** The fields of a file whose own classes leave the text white on white in the dark theme, as "line: classes". */
function unreadableFields(code: string): string[] {
  const sf = ts.createSourceFile('x.tsx', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    ts.forEachChild(node, visit);
    if (!(ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) || !/^(input|textarea|select)$/.test(node.tagName.getText(sf))) return;
    const value = (name: string) => {
      const attr = node.attributes.properties.find((p): p is ts.JsxAttribute => ts.isJsxAttribute(p) && p.name.getText(sf) === name);
      return attr?.initializer && ts.isStringLiteral(attr.initializer) ? attr.initializer.text : undefined;
    };
    const classes = value('className');
    // Classes from a constant are looked at where they come from, by eye; styles and hidden fields are not about classes
    if (!classes || !/\bborder\b/.test(classes) || NOT_TYPED_IN.test(value('type') ?? '')) return;
    const has = (pattern: RegExp) => pattern.test(classes);
    const ownColors = has(/(?<![\w:-])bg-(?!transparent)/) && has(/(?<![\w:-])text-(\[#|[a-z]+-\d)/) && !has(/dark:!?text-/);
    if (has(/dark:!?bg-/) || has(/(?<![\w:-])bg-transparent/) || ownColors) return;
    found.push(`${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}: ${classes}`);
  };
  visit(sf);
  return found;
}

test('no field is white on white in the dark theme', () => {
  assert.equal(unreadableFields('const a = <input className="border border-gray-300 px-4" />').length, 1);
  assert.equal(unreadableFields('const a = <textarea className="border bg-white text-gray-900 dark:text-gray-100" />').length, 1);
  assert.equal(unreadableFields('const a = <input className="border bg-white dark:bg-gray-700 dark:text-gray-100" />').length, 0);
  assert.equal(unreadableFields('const a = <input className="border bg-warm-50 text-warm-600" />').length, 0);
  const all = ['pages', 'components'].flatMap(files);
  assert.ok(all.length > 400, String(all.length));
  assert.deepEqual(all.flatMap((file) => unreadableFields(fs.readFileSync(path.join(root, file), 'utf8')).map((field) => `${file}:${field}`)), []);
});
