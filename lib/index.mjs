// In-memory BM25 search with prefix + typo tolerance, filters and "related notes". No dependencies.
const W = { title: 4, path: 1.5, tags: 3, headings: 2, body: 1 };
const K1 = 1.2, B = 0.75;

const fold = (s) => s.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '');
export const tokenize = (s) => fold(s).match(/[\p{L}\p{N}]+/gu) ?? [];

function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}

export function parseQuery(q) {
  const out = { words: [], phrases: [], tags: [], folders: [], not: [], after: null, before: null };
  const rest = q.replace(/"([^"]+)"/g, (_, p) => { out.phrases.push(fold(p)); return ' '; });
  for (const raw of rest.split(/\s+/).filter(Boolean)) {
    let m;
    if ((m = /^tag:#?(.+)$/i.exec(raw))) out.tags.push(m[1].toLowerCase());
    else if ((m = /^(?:folder|path):(.+)$/i.exec(raw))) out.folders.push(m[1].toLowerCase());
    else if ((m = /^after:(\d{4}-\d{2}-\d{2})$/i.exec(raw))) out.after = Date.parse(m[1]);
    else if ((m = /^before:(\d{4}-\d{2}-\d{2})$/i.exec(raw))) out.before = Date.parse(m[1]);
    else if (raw.startsWith('-') && raw.length > 1) out.not.push(...tokenize(raw.slice(1)));
    else out.words.push(...tokenize(raw));
  }
  // keep the raw (unfolded) last-word state for prefix matching
  out.typing = !/\s$/.test(q);
  return out;
}

export class SearchIndex {
  constructor(notes) {
    this.notes = notes;
    this.N = notes.length;
    this.postings = new Map(); // term -> Map(docIdx -> weighted tf)
    this.docTerms = [];        // docIdx -> Map(term -> weighted tf)
    this.len = [];
    this.folded = notes.map((n) => fold(`${n.title}\n${n.body}`));
    this.byName = new Map();   // lowercase basename -> path
    this.backlinks = new Map(); // path -> Set(path)
    notes.forEach((n) => this.byName.set(n.title.toLowerCase(), n.path));

    notes.forEach((n, idx) => {
      const tf = new Map();
      const add = (text, w) => { for (const t of tokenize(text)) tf.set(t, (tf.get(t) ?? 0) + w); };
      add(n.title, W.title); add(n.path, W.path); add(n.tags.join(' '), W.tags);
      add(n.headings.join(' '), W.headings); add(n.body, W.body);
      this.docTerms.push(tf);
      let l = 0;
      for (const [t, v] of tf) {
        l += v;
        let p = this.postings.get(t);
        if (!p) this.postings.set(t, (p = new Map()));
        p.set(idx, v);
      }
      this.len.push(l);
    });
    // links can point at notes indexed later in the loop, so resolve in a second pass
    for (const n of notes) {
      for (const target of n.links) {
        const to = this.byName.get(target.split('/').pop().toLowerCase().replace(/\.md$/, ''));
        if (to && to !== n.path) {
          if (!this.backlinks.has(to)) this.backlinks.set(to, new Set());
          this.backlinks.get(to).add(n.path);
        }
      }
    }
    this.vocab = [...this.postings.keys()].sort();
    this.avg = this.len.reduce((a, b) => a + b, 0) / Math.max(1, this.N);
    this.idxByPath = new Map(notes.map((n, i) => [n.path, i]));
  }

  resolveLink(target) { return this.byName.get(target.split('/').pop().toLowerCase().replace(/\.md$/, '')) ?? null; }

  _score(idx, term, weight) {
    const tf = this.postings.get(term)?.get(idx);
    if (!tf) return 0;
    const df = this.postings.get(term).size;
    const idf = Math.log(1 + (this.N - df + 0.5) / (df + 0.5));
    return weight * idf * (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * this.len[idx] / this.avg));
  }

  _expand(word, isLast) {
    if (this.postings.has(word)) return [{ term: word, w: 1 }];
    const alts = [];
    if (isLast) for (const t of this.vocab) if (t.startsWith(word)) { alts.push({ term: t, w: 0.6 }); if (alts.length >= 40) break; }
    if (alts.length === 0 && word.length >= 4) {
      const max = word.length >= 8 ? 2 : 1;
      for (const t of this.vocab) if (editDistance(word, t, max) <= max) { alts.push({ term: t, w: 0.4 }); if (alts.length >= 15) break; }
    }
    return alts;
  }

  _filter(pq) {
    return (idx) => {
      const n = this.notes[idx];
      if (pq.tags.some((t) => !n.tags.some((x) => x === t || x.startsWith(t + '/')))) return false;
      if (pq.folders.some((f) => !n.path.toLowerCase().includes(f))) return false;
      if (pq.after != null && n.mtime < pq.after) return false;
      if (pq.before != null && n.mtime >= pq.before) return false;
      if (pq.phrases.some((p) => !this.folded[idx].includes(p))) return false;
      return true;
    };
  }

  search(query, { limit = 25, now = Date.now() } = {}) {
    const pq = parseQuery(query);
    const ok = this._filter(pq);
    const groups = pq.words.map((w, i) => this._expand(w, pq.typing && i === pq.words.length - 1)).filter((g) => g.length);
    const excluded = new Set();
    for (const w of pq.not) for (const idx of this.postings.get(w)?.keys() ?? []) excluded.add(idx);

    let scored = [];
    if (groups.length === 0) {
      if (pq.words.length > 0) return []; // typed words, none match anything
      if (!pq.tags.length && !pq.folders.length && !pq.phrases.length && pq.after == null && pq.before == null) return [];
      scored = this.notes.map((n, idx) => [idx, n.mtime / 1e13]).filter(([idx]) => ok(idx) && !excluded.has(idx));
    } else {
      const run = (requireAll) => {
        const acc = new Map(); // idx -> { score, hit }
        for (const g of groups) {
          const perDoc = new Map();
          for (const { term, w } of g) for (const idx of this.postings.get(term).keys()) {
            perDoc.set(idx, Math.max(perDoc.get(idx) ?? 0, this._score(idx, term, w)));
          }
          for (const [idx, s] of perDoc) {
            const a = acc.get(idx) ?? { score: 0, hit: 0 };
            a.score += s; a.hit++; acc.set(idx, a);
          }
        }
        return [...acc].filter(([idx, a]) => (!requireAll || a.hit === groups.length) && ok(idx) && !excluded.has(idx))
          .map(([idx, a]) => [idx, a.score * (1 + 0.5 * (a.hit / groups.length))]);
      };
      scored = run(true);
      if (scored.length === 0 && groups.length > 1) scored = run(false);
      // exact title hit gets a nudge
      const joined = pq.words.join(' ');
      scored = scored.map(([idx, s]) => {
        const age = Math.max(0, (now - this.notes[idx].mtime) / 864e5);
        const title = tokenize(this.notes[idx].title).join(' ');
        return [idx, s * (1 + 0.15 * Math.exp(-age / 180)) * (title === joined ? 2 : 1)];
      });
    }
    scored.sort((a, b) => b[1] - a[1]);
    const terms = [...new Set([...pq.words, ...groups.flat().map((g) => g.term), ...pq.phrases.flatMap(tokenize)])];
    return scored.slice(0, limit).map(([idx, score]) => this._result(idx, score, terms));
  }

  _result(idx, score, terms) {
    const n = this.notes[idx];
    return { path: n.path, title: n.title, score: Math.round(score * 100) / 100, tags: n.tags, mtime: n.mtime, snippet: snippet(n.body, terms) };
  }

  related(path, limit = 8) {
    const idx = this.idxByPath.get(path);
    if (idx == null) return [];
    const n = this.notes[idx];
    const top = [...this.docTerms[idx]]
      .map(([t, tf]) => [t, tf * Math.log(1 + this.N / this.postings.get(t).size)])
      .sort((a, b) => b[1] - a[1]).slice(0, 12).map(([t]) => t);
    const scores = new Map();
    for (const t of top) for (const j of this.postings.get(t).keys()) {
      if (j !== idx) scores.set(j, (scores.get(j) ?? 0) + this._score(j, t, 1));
    }
    const linked = new Set([...(this.backlinks.get(path) ?? [])]);
    for (const l of n.links) { const p = this.resolveLink(l); if (p) linked.add(p); }
    for (const [j] of scores) {
      const o = this.notes[j];
      scores.set(j, scores.get(j) + 2 * o.tags.filter((t) => n.tags.includes(t)).length + (linked.has(o.path) ? 3 : 0));
    }
    return [...scores].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([j, s]) => this._result(j, s, []));
  }

  tags() {
    const c = new Map();
    for (const n of this.notes) for (const t of n.tags) c.set(t, (c.get(t) ?? 0) + 1);
    return [...c].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
  }
}

export function snippet(body, terms, size = 180) {
  const flat = body.replace(/\s+/g, ' ').trim();
  if (!flat) return '';
  const lower = flat.toLowerCase();
  let at = -1;
  for (const t of terms) { const i = lower.indexOf(t); if (i >= 0 && (at < 0 || i < at)) at = i; }
  if (at < 0) return flat.slice(0, size) + (flat.length > size ? '…' : '');
  let start = Math.max(0, at - 60);
  if (start > 0) { const sp = flat.indexOf(' ', start); if (sp >= 0 && sp < at) start = sp + 1; }
  const end = Math.min(flat.length, start + size);
  return (start > 0 ? '…' : '') + flat.slice(start, end) + (end < flat.length ? '…' : '');
}
