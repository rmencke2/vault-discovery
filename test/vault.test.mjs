import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer } from '../server.mjs';
import { parseNote } from '../lib/vault.mjs';

const TOKEN = 'test-token-test-token-test-token';
let dir, server, base;
const old = new Date('2025-01-10');
const w = (rel, text, mtime) => {
  const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text);
  if (mtime) fs.utimesSync(f, mtime, mtime);
};
const get = (p, token = TOKEN) => fetch(base + p, { headers: { Authorization: `Bearer ${token}` } });
const rpc = (method, params, id = 1) => fetch(base + '/mcp', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id, method, params }) }).then((r) => r.json());

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
  w('Projects/Website Redesign.md', '---\ntags: [project, design]\ndue: 2026-12-03\n---\n# Website Redesign\nNew landing page with [[Brand Guide]].\n- [ ] Send mockups 📅 2026-11-25\n- [ ] Review copy 📅 2026-12-04\n- [x] Kickoff\n');
  w('Brand Guide.md', 'Colours and typography. #design\n- [ ] undated old task\n', old);
  w('Journal/2025-12-01.md', 'Meeting with accountant about taxes.\n', old);
  w('Notes/Recipes.md', 'Sourdough starter needs feeding. café au lait\n```\n# not a tag #nope\n- [ ] not a task\n```\n', old);
  w('.obsidian/workspace.md', 'secret config');
  fs.symlinkSync('/etc', path.join(dir, 'link'));
  ({ server } = await createServer({ vaultPath: dir, token: TOKEN, refreshMs: 0 }));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('parses tags, links, tasks, reminders; ignores code blocks', () => {
  const n = parseNote('a.md', fs.readFileSync(path.join(dir, 'Projects/Website Redesign.md'), 'utf8'), { mtimeMs: 1, size: 1 });
  assert.deepEqual(n.tags.sort(), ['design', 'project']);
  assert.deepEqual(n.links, ['Brand Guide']);
  assert.equal(n.tasks.length, 3);
  assert.equal(n.tasks[0].due, '2026-11-25');
  assert.deepEqual(n.reminders, [{ key: 'due', date: '2026-12-03' }]);
  const r = parseNote('r.md', fs.readFileSync(path.join(dir, 'Notes/Recipes.md'), 'utf8'), { mtimeMs: 1, size: 1 });
  assert.deepEqual(r.tags, []);
  assert.equal(r.tasks.length, 0);
});

test('requires auth; rejects wrong token and bad Host', async () => {
  assert.equal((await fetch(base + '/api/search?q=x')).status, 401);
  assert.equal((await get('/api/search?q=x', 'wrong')).status, 401);
  const status = await new Promise((resolve) => {
    http.get(base + '/api/search?q=x', { headers: { Authorization: `Bearer ${TOKEN}`, Host: 'evil.example' } }, (r) => { r.resume(); resolve(r.statusCode); });
  });
  assert.equal(status, 421);
  assert.equal((await fetch(base + '/mcp', { method: 'POST', body: '{}' })).status, 401);
});

test('search: ranking, prefix, typo, diacritics, filters, exclusion', async () => {
  const s = async (q) => (await (await get('/api/search?q=' + encodeURIComponent(q))).json()).map((r) => r.title);
  assert.equal((await s('website redesign'))[0], 'Website Redesign');
  assert.ok((await s('sourd')).includes('Recipes'));
  assert.ok((await s('typografy')).includes('Brand Guide'));
  assert.ok((await s('cafe')).includes('Recipes'));
  assert.deepEqual((await s('tag:design')).sort(), ['Brand Guide', 'Website Redesign']);
  assert.deepEqual(await s('"landing page"'), ['Website Redesign']);
  assert.ok(!(await s('design -landing')).includes('Website Redesign'));
  assert.deepEqual(await s('folder:journal'), ['2025-12-01']);
  assert.deepEqual(await s('zzzzqqq'), []);
  assert.deepEqual(await s(''), []);
});

test('hidden folders and symlinks are never indexed or readable', async () => {
  const all = await (await get('/api/search?q=secret')).json();
  assert.equal(all.length, 0);
  for (const p of ['.obsidian/workspace.md', '../etc/passwd', '/etc/passwd', 'link/passwd', 'Projects/../../x.md']) {
    assert.equal((await get('/api/note?path=' + encodeURIComponent(p))).status, 404, p);
  }
});

test('note view has backlinks and related', async () => {
  const n = await (await get('/api/note?path=' + encodeURIComponent('Brand Guide.md'))).json();
  assert.deepEqual(n.backlinks.map((b) => b.title), ['Website Redesign']);
  assert.ok(n.related.some((r) => r.title === 'Website Redesign'));
});

test('digest surfaces overdue and upcoming items', async () => {
  const { buildDigest } = await import('../lib/digest.mjs');
  const { Vault } = await import('../lib/vault.mjs');
  const { SearchIndex } = await import('../lib/index.mjs');
  const v = new Vault(dir); await v.refresh();
  const d = buildDigest(v.all(), new SearchIndex(v.all()), '2026-12-01', Date.parse('2026-12-01'));
  assert.deepEqual(d.overdue.map((k) => k.text.slice(0, 12)), ['Send mockups']);
  assert.deepEqual(d.dueSoon.map((k) => k.text.slice(0, 11)), ['Review copy']);
  assert.equal(d.reminders[0].inDays, 2);
  assert.equal(d.onThisDay[0].title, '2025-12-01');
  assert.ok(d.staleTasks.some((k) => k.text === 'undated old task'));
});

test('MCP: initialize, list, call, errors', async () => {
  assert.equal((await rpc('initialize', { protocolVersion: '2025-03-26' })).result.serverInfo.name, 'vault-discovery');
  const tools = (await rpc('tools/list')).result.tools.map((t) => t.name);
  assert.ok(tools.includes('search_notes') && tools.includes('daily_digest'));
  const res = await rpc('tools/call', { name: 'search_notes', arguments: { query: 'sourdough' } });
  assert.equal(JSON.parse(res.result.content[0].text)[0].title, 'Recipes');
  const bad = await rpc('tools/call', { name: 'read_note', arguments: { path: '../../etc/passwd' } });
  assert.equal(bad.result.isError, true);
  assert.equal((await rpc('nope')).error.code, -32601);
  const note = await fetch(base + '/mcp', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) });
  assert.equal(note.status, 202);
});

test('picks up new files on reindex', async () => {
  w('Fresh.md', 'quokka facts');
  await fetch(base + '/api/reindex', { method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` } });
  assert.equal((await (await get('/api/search?q=quokka')).json())[0].title, 'Fresh');
});
