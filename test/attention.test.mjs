import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Vault, findDates } from '../lib/vault.mjs';
import { SearchIndex } from '../lib/index.mjs';
import { buildDigest, effectiveDates } from '../lib/digest.mjs';
import { createServer } from '../server.mjs';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const mk = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vault2-'));
  const w = (rel, text, d) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); if (d) fs.utimesSync(f, new Date(d), new Date(d)); };
  return { dir, w };
};

test('findDates needs a year and rejects impossible dates', () => {
  assert.deepEqual(findDates('3 Dec 2026, Dec 5, 2026, 2026-12-09, 07.12.2026').sort(), ['2026-12-03', '2026-12-05', '2026-12-07', '2026-12-09']);
  assert.deepEqual(findDates('Dec 5 and 2026-02-30'), []);
});

test('bulk-touched mtimes are ignored; names and properties still date notes', async () => {
  const { dir, w } = mk();
  for (let i = 0; i < 40; i++) w(`import/n${i}.md`, 'x', '2026-09-01T10:00:00Z');
  w('meetings/2026-11-28-sync.md', 'hi', '2026-09-01T10:00:00Z');
  w('Prop.md', '---\nupdated: 2026-11-20\n---\nhi', '2026-09-01T10:00:00Z');
  w('Real.md', 'hi', '2026-11-30T10:00:00Z');
  const v = new Vault(dir); await v.refresh();
  const { when, bulkNotes } = effectiveDates(v.all());
  assert.equal(when.get('import/n0.md'), null);
  assert.equal(when.get('Real.md'), Date.parse('2026-11-30T10:00:00Z'));
  assert.equal(new Date(when.get('meetings/2026-11-28-sync.md')).toISOString().slice(0, 10), '2026-11-28');
  assert.equal(new Date(when.get('Prop.md')).toISOString().slice(0, 10), '2026-11-20');
  assert.equal(bulkNotes, 42);
});

test('attention ranks due items first, surfaces actions/dates/flags, skips stale noise, honours dismissals', async () => {
  const { dir, w } = mk();
  w('meetings/2026-11-27-acme.md', '# Acme\n## Next steps\n- Send contract to Acme\n- [ ] Book venue\nContract signing 2026-12-04\n');
  w('Tasks.md', '- [ ] Pay invoice 📅 2026-11-29\n- [ ] File taxes 📅 2025-01-01\n- [ ] Call mum ⏫\n- [ ] Random old thing\n', '2026-11-25T10:00:00Z');
  w('meetings/2026-11-26-legal.md', 'Notes\nwaiting on legal reply\n');
  w('Ancient.md', '## Next steps\n- Ancient action\n', '2024-01-01T10:00:00Z');
  const v = new Vault(dir); await v.refresh();
  const notes = v.all(), idx = new SearchIndex(notes);
  const d = buildDigest(notes, idx, '2026-12-01', NOW);
  const labels = d.attention.map((a) => `${a.label}|${a.text}`);
  assert.equal(d.attention[0].text, 'Pay invoice');
  assert.equal(d.attention[0].label, '2 days overdue');
  assert.ok(labels.some((l) => l.startsWith('flagged priority|Call mum')));
  assert.ok(labels.some((l) => l.startsWith('action item|Send contract to Acme')));
  assert.ok(labels.some((l) => l.startsWith('follow-up|waiting on legal reply')));
  assert.ok(labels.some((l) => l.startsWith('date in 3 days|Contract signing')));
  assert.ok(!labels.some((l) => l.includes('File taxes') || l.includes('Random old thing')));
  // few recent items, so the window widens to include the 2024 action item, labelled with its age
  assert.ok(labels.some((l) => /^action item · 2y ago\|Ancient action/.test(l)));
  assert.equal(d.stats.overdueOld, 1);
  const dismissed = new Map([[d.attention[0].key, Infinity]]);
  assert.ok(!buildDigest(notes, idx, '2026-12-01', NOW, dismissed).attention.some((a) => a.text === 'Pay invoice'));
  const expired = new Map([[d.attention[0].key, NOW - 1]]);
  assert.equal(buildDigest(notes, idx, '2026-12-01', NOW, expired).attention[0].text, 'Pay invoice');
});

test('dismiss API persists to the state file and validates input', async () => {
  const { dir, w } = mk();
  w('A.md', '- [ ] Pay invoice 📅 2026-11-29\n');
  const stateFile = path.join(dir, '..', `state-${Date.now()}.json`);
  const TOKEN = 'x'.repeat(32);
  const { server } = await createServer({ vaultPath: dir, token: TOKEN, refreshMs: 0, stateFile });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (p, body) => fetch(base + p, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${TOKEN}` }, body: body && JSON.stringify(body) });
  const before = await (await call('/api/digest')).json();
  const key = before.attention.find((a) => a.text === 'Pay invoice')?.key;
  assert.ok(key);
  assert.equal((await call('/api/dismiss', { key: '../../etc' })).status, 400);
  assert.equal((await call('/api/dismiss', { key, days: 7 })).status, 200);
  assert.ok(!(await (await call('/api/digest')).json()).attention.some((a) => a.key === key));
  assert.ok(JSON.parse(fs.readFileSync(stateFile, 'utf8')).dismissed[key] > Date.now());
  assert.equal(fs.statSync(stateFile).mode & 0o077, 0);
  server.close(); fs.rmSync(stateFile);
});

test('template checklists repeated across notes are ignored; other task styles are found', async () => {
  const { dir, w } = mk();
  const tpl = '- [ ] Share feedback\n- [ ] Set goals\n';
  for (const p of ['luke', 'martin', 'david', 'wes']) w(`people/${p}.md`, tpl, '2026-11-29T10:00:00Z');
  w('Real.md', '- [/] Draft proposal ⏫\n- [-] Cancelled thing\nTODO: Call the accountant ⏫\n☐ Book flights ⏫\nlowercase todo: prose here\n', '2026-11-29T10:00:00Z');
  const v = new Vault(dir); await v.refresh();
  const notes = v.all(), idx = new SearchIndex(notes);
  const r = notes.find((n) => n.title === 'Real');
  assert.deepEqual(r.tasks.filter((k) => !k.done).map((k) => k.text.replace(' ⏫', '')), ['Draft proposal', 'Call the accountant', 'Book flights']);
  const d = buildDigest(notes, idx, '2026-12-01', NOW);
  assert.equal(d.stats.templateTasks, 8);
  assert.equal(d.stats.openTasks, 3);
  assert.deepEqual(d.attention.map((a) => a.text).sort(), ['Book flights', 'Call the accountant', 'Draft proposal']);
  assert.equal(d.piles.length, 1);
  assert.equal(d.openLoops.length, 0);
});

test('quiet vault: window widens and labels age; dumps and ignored folders are skipped; empty tasks dropped', async () => {
  const { dir, w } = mk();
  for (let i = 0; i < 10; i++) w(`meetings/2026-0${(i % 6) + 1}-1${i}-m${i}.md`, `## Next steps\n- Follow through on item ${i}\n`);
  w('Dump.md', Array.from({ length: 60 }, (_, i) => `- [ ] dump ${i}`).join('\n') + '\n## Next steps\n- dump action\n', '2026-06-01T10:00:00Z');
  w('Recipes/Pasta.md', '- [ ] Buy flour ⏫\n', '2026-06-01T10:00:00Z');
  w('Empty.md', '- [ ] \n- [ ]\n', '2026-06-01T10:00:00Z');
  const v = new Vault(dir); await v.refresh();
  const notes = v.all(), idx = new SearchIndex(notes);
  assert.equal(notes.find((n) => n.title === 'Empty').tasks.length, 0);
  const d = buildDigest(notes, idx, '2026-12-01', NOW, new Map(), { ignoreFolders: ['recipes'] });
  const texts = d.attention.map((a) => a.text);
  assert.ok(texts.some((x) => x.startsWith('Follow through')));
  assert.ok(d.attention.every((a) => /month|y ago/.test(a.label)));
  assert.ok(!texts.includes('dump action') && !texts.includes('Buy flour'));
  assert.equal(buildDigest(notes, idx, '2026-12-01', NOW).attention.some((a) => a.text === 'Buy flour'), true);
});
