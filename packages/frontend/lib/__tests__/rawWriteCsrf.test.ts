/**
 * The server refuses a browser POST, PUT, PATCH or DELETE without the x-csrf-token header, unless the path is on the list
 * in packages/backend/src/middleware/csrf.ts. The api instance and csrfFetch() send it, a raw fetch or axios call does not.
 * Run: tsx --test lib/__tests__/rawWriteCsrf.test.ts
 */
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { isCsrfExemptPath } from '../../../backend/src/middleware/csrf';
import api from '../api';
import { csrfFetch, isCsrfRejection } from '../csrfHeader';

const FRONTEND = path.join(__dirname, '../..');
const SKIP = new Set(['node_modules', '.next', '__tests__', 'scripts', 'public']);
/** Code that runs on our own server: no browser, no cookies. Each sends a Bearer token or its own secret. */
const SERVER_ONLY = [/^pages[/\\]api[/\\]/, /^lib[/\\](crawlerLog|isrWriteLogger)\.ts$/, /^middleware\.ts$/];

function sources(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (SKIP.has(e.name)) return [];
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sources(full) : /\.(tsx?|jsx?|mjs)$/.test(e.name) && !e.name.endsWith('.d.ts') ? [full] : [];
  });
}

const literal = (node: ts.Node | undefined) => (node && ts.isStringLiteralLike(node) ? node.text : undefined);

/** What may be used of axios outside lib/api.ts: a read, and what tells errors apart. */
const AXIOS_READS = new Set(['get', 'head', 'isAxiosError', 'isCancel', 'AxiosError']);

/** The names under which a file has axios: import, import *, { default as x }, require() and await import(). */
function axiosNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const loads = (node: ts.Node | undefined): boolean => {
    if (!node) return false;
    if (ts.isAwaitExpression(node) || ts.isParenthesizedExpression(node)) return loads(node.expression);
    if (ts.isPropertyAccessExpression(node)) return node.name.text === 'default' && loads(node.expression);
    return ts.isCallExpression(node) && /^(require|import)$/.test(node.expression.getText(sf)) && literal(node.arguments[0]) === 'axios';
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && literal(node.moduleSpecifier) === 'axios' && node.importClause && !node.importClause.isTypeOnly) {
      const { name, namedBindings } = node.importClause;
      if (name) names.add(name.text);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) names.add(namedBindings.name.text);
      else if (namedBindings) {
        for (const e of namedBindings.elements) if (!e.isTypeOnly && !AXIOS_READS.has((e.propertyName ?? e.name).text)) names.add(e.name.text);
      }
    }
    if (ts.isVariableDeclaration(node) && loads(node.initializer)) {
      if (ts.isIdentifier(node.name)) names.add(node.name.text);
      else node.name.elements.forEach((e) => { if (ts.isBindingElement(e)) names.add(e.name.getText(sf)); });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return names;
}

/** Every raw write in a file that has no token and isn't on the server's list, as "line: what". */
export function unprotectedWrites(code: string, file = 'x.tsx'): string[] {
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const axiosAs = axiosNames(sf);
  const isApiFile = file.replace(/\\/g, '/').endsWith('lib/api.ts');
  const add = (node: ts.Node, what: string) => { found.push(`${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}: ${what}`); };
  const visit = (node: ts.Node) => {
    ts.forEachChild(node, visit);

    // axios under whatever name: anything but a read, and also handing it on, where nobody sees what is done with it.
    if (ts.isIdentifier(node) && axiosAs.has(node.text) && !ts.findAncestor(node, (n) => ts.isImportDeclaration(n) || ts.isTypeNode(n))) {
      const { parent } = node;
      if (ts.isPropertyAccessExpression(parent) && parent.name === node) return; // another object's property of that name
      if ((ts.isPropertyAssignment(parent) || ts.isVariableDeclaration(parent) || ts.isBindingElement(parent) || ts.isParameter(parent)) && parent.name === node) return;
      const used = ts.isPropertyAccessExpression(parent) ? parent.name.text : undefined;
      if (used && (AXIOS_READS.has(used) || (used === 'create' && isApiFile))) return;
      const call = used && ts.isCallExpression(parent.parent) ? parent.parent : ts.isCallExpression(parent) && parent.expression === node ? parent : undefined;
      if (call && /csrfHeaders\(|x-csrf-token/.test(call.getText(sf))) return;
      const where = used && /^(post|put|patch|delete)$/.test(used) ? literal(call?.arguments[0]) : undefined;
      if (where && isCsrfExemptPath(where.split('?')[0])) return;
      add(node, (call ?? parent).getText(sf).slice(0, 80));
      return;
    }

    // A plain form can't send the header at all.
    if ((ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) && node.tagName.getText(sf) === 'form') {
      const attr = (name: string) => node.attributes.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText(sf) === name)?.getText(sf);
      if (/post/i.test(attr('method') ?? '') && /\/api\b|\{/.test(attr('action') ?? '')) add(node, `<form ${attr('method')} ${attr('action')}>`);
      return;
    }

    const isRequest = ts.isNewExpression(node) && /^((window|globalThis|self)\.)?Request$/.test(node.expression.getText(sf));
    if (!ts.isCallExpression(node) && !isRequest) return;
    const callee = node.expression.getText(sf).replace(/^(window|globalThis|self|navigator)\./, '');
    const [first, second] = node.arguments ?? [];
    let write: boolean;
    let url: ts.Node | undefined = first;
    if (callee === 'fetch' || isRequest) {
      if (!second) return;
      // Anything but an object written out here can hide a method, so it counts as a write.
      if (!ts.isObjectLiteralExpression(second)) write = true;
      else {
        const method = second.properties.find((p) => p.name?.getText(sf) === 'method');
        write = method ? !/^(GET|HEAD)$/i.test(literal((method as ts.PropertyAssignment).initializer) ?? '?') : second.properties.some(ts.isSpreadAssignment);
      }
    } else if (callee === 'sendBeacon') {
      write = true;
    } else if (/\.open$/.test(callee) && /^(POST|PUT|PATCH|DELETE)$/i.test(literal(first) ?? '')) {
      write = true;
      url = second;
    } else return;
    if (!write || /csrfHeaders\(|x-csrf-token/.test(node.getText(sf))) return;
    const where = literal(url);
    if (where && isCsrfExemptPath(where.split('?')[0])) return;
    add(node, `${callee}(${url?.getText(sf) ?? ''})`);
  };
  visit(sf);
  return found;
}

test('no browser code writes to the API without the CSRF token', () => {
  const files = sources(FRONTEND);
  assert.ok(files.length > 500, 'the scan reached the source files');
  const bad = files.flatMap((file) => {
    const rel = path.relative(FRONTEND, file);
    // The two helpers themselves, and the wrapper server-side reads go through.
    if (SERVER_ONLY.some((re) => re.test(rel)) || rel === path.join('lib', 'serverFetch.ts') || rel === path.join('lib', 'csrfHeader.ts')) return [];
    return unprotectedWrites(fs.readFileSync(file, 'utf8'), file).map((w) => `${rel}:${w}`);
  });
  assert.deepEqual(bad, [], 'use the api instance (lib/api.ts) or csrfFetch (lib/csrfHeader.ts)');
});

test('the scan sees each kind of raw write', () => {
  const bad = (code: string) => unprotectedWrites(code).length;
  assert.equal(bad("fetch('/api/support/chat', { method: 'POST', headers: { a: 'b' } })"), 1);
  assert.equal(bad('window.fetch(`/api/x/${id}`, { method: "DELETE" })'), 1);
  assert.equal(bad('fetch(url, init)'), 1);
  assert.equal(bad("import axios from 'axios'; axios.post(`${apiBase}/consignors/x`)"), 1);
  assert.equal(bad("navigator.sendBeacon('/api/x', body)"), 1);
  assert.equal(bad("xhr.open('POST', '/api/x')"), 1);
  assert.equal(bad("fetch('/api/x')"), 0);
  assert.equal(bad("fetch('/api/x', { credentials: 'include' })"), 0);
  assert.equal(bad("fetch('/api/x', { method: 'POST', headers: { ...csrfHeaders() } })"), 0);
  assert.equal(bad("fetch('/api/outreach/page-view', { method: 'POST' })"), 0, 'on the exempt list');
  assert.equal(bad("csrfFetch('/api/x', { method: 'POST' })"), 0);
});

test('axios is found under any name, and so are a Request and a plain form', () => {
  const bad = (code: string, file?: string) => unprotectedWrites(code, file).length;
  assert.equal(bad("import http from 'axios'; http.post('/api/x')"), 1);
  assert.equal(bad("import * as http from 'axios'; http.request({ method: 'POST' })"), 1);
  assert.equal(bad("import { default as http } from 'axios'; http({ method: 'POST', url: '/api/x' })"), 1);
  assert.equal(bad("const http = require('axios'); http.delete('/api/x')"), 1);
  assert.equal(bad("const http = (await import('axios')).default; http.patch('/api/x')"), 1);
  assert.equal(bad("import http from 'axios'; http['post']('/api/x')"), 1);
  assert.equal(bad("import http from 'axios'; const client = http.create({}); client.post('/api/x')"), 1);
  assert.equal(bad("import http from 'axios'; send(http)"), 1);
  assert.equal(bad("import axios from 'axios'; const api = axios.create({})", 'packages/frontend/lib/api.ts'), 0);
  assert.equal(bad("import http, { isAxiosError, AxiosError } from 'axios'; http.get('/api/x').catch((e) => http.isAxiosError(e) || isAxiosError(e))"), 0);
  assert.equal(bad("import type { AxiosInstance } from 'axios'; const f = (api: AxiosInstance) => api"), 0);
  assert.equal(bad("import http from 'axios'; http.post('/api/auth/logout')"), 0, 'on the exempt list');

  assert.equal(bad("fetch(new Request('/api/x', { method: 'POST' }))"), 1);
  assert.equal(bad("new Request(url, init)"), 1);
  assert.equal(bad("fetch(new Request('/api/x'))"), 0);
  assert.equal(bad('const f = <form method="post" action="/api/x"><button /></form>'), 1);
  assert.equal(bad('const f = <form method="POST" action={url} />'), 1);
  assert.equal(bad('const f = <form method="get" action="/api/x" />'), 0);
  assert.equal(bad('const f = <form method="post" action="https://www.paypal.com/donate" />'), 0);
  assert.equal(bad('const f = <form onSubmit={save} />'), 0);
});

// ---- A page left open longer than the cookie lives ----

const REFUSED = { message: 'CSRF token validation failed. Please refresh the page and try again.' };
const g = globalThis as any;
const realFetch = g.fetch;
const realAdapter = api.defaults.adapter;
afterEach(() => {
  g.fetch = realFetch;
  api.defaults.adapter = realAdapter;
  delete g.document;
  delete g.window;
});

/** Answers like the server: the first refusal sets the cookie. `body` is what a call that passes the check gets. */
function server(ok: { status: number; body: unknown }) {
  const seen: Array<string | undefined> = [];
  g.window = g.window ?? {};
  g.document = { cookie: '' };
  const answer = (token: string | undefined) => {
    seen.push(token);
    if (token && g.document.cookie === `csrf-token=${token}`) return ok;
    g.document.cookie = 'csrf-token=fresh';
    return { status: 403, body: REFUSED };
  };
  return { seen, answer };
}

test('csrfFetch sends a refused call once more with the cookie the refusal set', async () => {
  const { seen, answer } = server({ status: 201, body: { fine: true } });
  g.fetch = async (_url: string, init: any) => {
    const a = answer(new Headers(init.headers).get('x-csrf-token') ?? undefined);
    return new Response(JSON.stringify(a.body), { status: a.status });
  };
  const res = await csrfFetch('/api/qr-scanner/event', { method: 'POST' });
  assert.equal(res.status, 201);
  assert.deepEqual(seen, [undefined, 'fresh']);
});

test('csrfFetch keeps the headers it was given, in every form fetch takes', async () => {
  g.document = { cookie: 'csrf-token=t' };
  const given: RequestInit['headers'][] = [{ 'Content-Type': 'application/json' }, new Headers({ 'Content-Type': 'application/json' }), [['Content-Type', 'application/json']]];
  for (const headers of given) {
    let sent = new Headers();
    g.fetch = async (_url: string, init: any) => { sent = new Headers(init.headers); return new Response('{}'); };
    await csrfFetch('/api/x', { method: 'POST', headers });
    assert.deepEqual([sent.get('content-type'), sent.get('x-csrf-token')], ['application/json', 't']);
  }
});

test('csrfFetch hands back any other 403, still readable, and never repeats it', async () => {
  let calls = 0;
  g.document = { cookie: 'csrf-token=t' };
  g.fetch = async () => { calls += 1; return new Response(JSON.stringify({ message: 'Chat support is available for PRO and TEAMS tiers only' }), { status: 403 }); };
  const res = await csrfFetch('/api/x', { method: 'POST' });
  assert.equal((await res.json()).message, 'Chat support is available for PRO and TEAMS tiers only');
  assert.equal(calls, 1);
});

test('the api instance copes the same way, once', async () => {
  const { seen, answer } = server({ status: 200, body: { fine: true } });
  const adapter = async (config: any) => {
    const a = answer(config.headers['x-csrf-token']);
    const response = { status: a.status, data: a.body, headers: {}, config, statusText: '' };
    if (a.status >= 400) throw Object.assign(new Error('refused'), { response, config });
    return response;
  };
  api.defaults.adapter = adapter as any;
  const res = await api.post('/support/chat', { message: 'hi' });
  assert.deepEqual(res.data, { fine: true });
  assert.deepEqual(seen, [undefined, 'fresh']);

  let calls = 0;
  api.defaults.adapter = (async (config: any) => {
    calls += 1;
    throw Object.assign(new Error('refused'), { response: { status: 403, data: REFUSED, headers: {}, config }, config });
  }) as any;
  await assert.rejects(api.post('/support/chat', {}));
  assert.equal(calls, 2, 'one more try, then give up');
});

test('only the CSRF refusal counts as one', () => {
  assert.equal(isCsrfRejection(403, REFUSED), true);
  assert.equal(isCsrfRejection(403, { code: 'CSRF_FAILED' }), true);
  assert.equal(isCsrfRejection(403, { message: 'Organizer access required' }), false);
  assert.equal(isCsrfRejection(400, REFUSED), false);
  assert.equal(isCsrfRejection(403, 'nope'), false);
});
