#!/usr/bin/env node
// Prints how to-dos are written in your vault, to tune the "Needs your attention" rules.
// Local only. By default it shows counts and patterns, never note text; --samples adds a few task lines.
//   node scripts/analyze.mjs "/path/to/vault" [--samples]
import { Vault } from '../lib/vault.mjs';
import { effectiveDates } from '../lib/digest.mjs';

const root = process.argv[2];
if (!root) { console.error('Usage: node scripts/analyze.mjs /path/to/vault [--samples]'); process.exit(1); }
const samples = process.argv.includes('--samples');
const v = new Vault(root); await v.refresh();
const notes = v.all();
const { when, bulkNotes } = effectiveDates(notes);
const norm = (x) => x.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

const open = [], spread = new Map();
for (const n of notes) for (const k of n.tasks) if (!k.done) {
  open.push({ ...k, n });
  const key = norm(k.text); if (!spread.has(key)) spread.set(key, new Set()); spread.get(key).add(n.path);
}
const tpl = open.filter((k) => spread.get(norm(k.text)).size >= 4);
const real = open.filter((k) => spread.get(norm(k.text)).size < 4);
const pct = (a, b) => (b ? Math.round((100 * a) / b) + '%' : '-');
const count = (arr, f) => { const m = new Map(); for (const x of arr) { const k = f(x); m.set(k, (m.get(k) ?? 0) + 1); } return [...m].sort((a, b) => b[1] - a[1]); };

console.log(`Notes: ${notes.length}   with a real date: ${notes.length - [...when.values()].filter((x) => x == null).length}   bulk-touched: ${bulkNotes}`);
const dated = [...when.values()].filter((x) => x != null).sort((a, b) => b - a);
console.log(`Newest real-dated note: ${dated.length ? new Date(dated[0]).toISOString().slice(0, 10) : 'none'}   notes dated in the last 90 days: ${dated.filter((x) => Date.now() - x < 90 * 864e5).length}`);
console.log(`Open checkbox tasks: ${open.length}   template (same text in 4+ notes): ${tpl.length} (${pct(tpl.length, open.length)})   remaining: ${real.length}`);
console.log(`Remaining tasks with a due date: ${real.filter((k) => k.due).length}   flagged: ${real.filter((k) => k.flag).length}`);
console.log(`Remaining tasks in notes with a real date: ${real.filter((k) => when.get(k.n.path) != null).length}   in last 60 days: ${real.filter((k) => when.get(k.n.path) != null && Date.now() - when.get(k.n.path) < 60 * 864e5).length}`);
console.log('\nFolders with the most remaining open tasks:');
for (const [f, c] of count(real, (k) => k.n.path.split('/').slice(0, -1).join('/') || '(root)').slice(0, 8)) console.log(`  ${String(c).padStart(5)}  ${f}`);
console.log('\nMost repeated task texts (template candidates; length shown, text hidden unless --samples):');
for (const [k, s] of [...spread].sort((a, b) => b[1].size - a[1].size).slice(0, 8)) console.log(`  in ${String(s.size).padStart(4)} notes  (${k.length} chars)${samples ? '  ' + k.slice(0, 70) : ''}`);
const byNote = count(real, (k) => k.n.path).slice(0, 5);
console.log('\nNotes with the most remaining open tasks:');
for (const [p, c] of byNote) console.log(`  ${String(c).padStart(5)}  ${samples ? p : p.split('/').slice(0, -1).join('/') || '(root)'}`);
const other = { 'TODO:/ACTION:/☐ lines': 0, 'headings like "Next steps/Action items"': 0, 'notes with "waiting on/follow up" lines': 0 };
for (const n of notes) { other['headings like "Next steps/Action items"'] += n.actions.filter((a) => a.kind === 'heading').length; other['notes with "waiting on/follow up" lines'] += n.actions.some((a) => a.kind === 'keyword') ? 1 : 0; }
console.log('\nOther signals:'); for (const [k, c] of Object.entries(other)) console.log(`  ${String(c).padStart(5)}  ${k}`);
if (samples) { console.log('\nSample remaining tasks:'); for (const k of real.sort(() => Math.random() - 0.5).slice(0, 15)) console.log(`  [${k.n.path}] ${k.text.slice(0, 90)}`); }
