/**
 * Links inside the site open a page that exists. Item pages live at /items/<id>: links to /item/<id> once opened a 404.
 * Run: npm test   (node:test through tsx)
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const frontend = path.join(__dirname, '..', '..');
const backend = path.join(frontend, '..', 'backend', 'src');

const walk = (dir: string): string[] =>
  !fs.existsSync(dir)
    ? []
    : fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        // Scrapers and one-off scripts write other sites' addresses
        if (['node_modules', '__tests__', '.next', 'public', 'scraper', 'scripts'].includes(entry.name)) return [];
        const full = path.join(dir, entry.name);
        return entry.isDirectory() ? walk(full) : /\.tsx?$/.test(entry.name) ? [full] : [];
      });

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** One pattern per file under pages/, and one per redirect in next.config.js. */
const knownAddresses = (): RegExp[] => {
  const root = path.join(frontend, 'pages');
  const pages = walk(root).map((file) => {
    const route = file.slice(root.length).split(path.sep).join('/').replace(/\.tsx?$/, '').replace(/\/index$/, '');
    const parts = route.split('/').slice(1);
    return parts.map((part) => (part.startsWith('[...') ? '/.+' : part.startsWith('[') ? '/[^/]+' : `/${escape(part)}`)).join('');
  });
  const config = fs.readFileSync(path.join(frontend, 'next.config.js'), 'utf8');
  const redirects = Array.from(config.matchAll(/source: '(\/[^']+)', destination: '\//g))
    .map((match) => match[1])
    .filter((source) => !source.includes('('))
    .map((source) => source.split('/').slice(1).map((part) => (part.startsWith(':') ? '/[^/]+' : `/${escape(part)}`)).join(''));
  return [...pages, ...redirects].map((pattern) => new RegExp(`^${pattern}/?$`));
};

/** Every address written as a link, with `x` where the source fills something in. */
const links = (): Array<{ where: string; address: string }> => {
  const link = /(?:href=\{?|href: |link: |router\.(?:push|replace)\(|FRONTEND_URL\}|https:\/\/finda\.sale)[`'"]?(\/(?:\$\{[^}]*\}|[\w\-/.{}])*)/g;
  return [...walk(frontend), ...walk(backend)].flatMap((file) => {
    const where = path.relative(path.join(frontend, '..'), file);
    return fs.readFileSync(file, 'utf8').split('\n').flatMap((line, index) =>
      Array.from(line.matchAll(link)).map((match) => ({
        where: `${where}:${index + 1}`,
        address: match[1].replace(/\$\{[^}]*\}/g, 'x').replace(/\{\w+\}/g, 'x'),
      })),
    );
  });
};

test('every link inside the site opens a page', () => {
  const known = knownAddresses();
  const found = links();
  assert.ok(found.length > 1000, `only ${found.length} links read`);
  const dead = found.filter(({ address }) => {
    // Left out: the start of an address joined from parts, API calls, files, and text that is no address
    if (/\/$|}$|\.\w+$/.test(address) || address.startsWith('/api/') || address === '/index') return false;
    return !known.some((page) => page.test(address));
  });
  assert.deepEqual(dead, []);
});

test('no link uses the old singular item or sale address', () => {
  assert.deepEqual(links().filter(({ address }) => /^\/(item|sale)\//.test(address)), []);
});
