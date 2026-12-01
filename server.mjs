#!/usr/bin/env node
// Vault Discovery: search + digest UI and MCP endpoint over an Obsidian vault. Read-only, no dependencies.
//   VAULT_PATH=~/Documents/MyVault node server.mjs
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Vault } from './lib/vault.mjs';
import { SearchIndex } from './lib/index.mjs';
import { buildDigest } from './lib/digest.mjs';
import { handleRpc, noteView } from './lib/mcp.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sha = (s) => crypto.createHash('sha256').update(s).digest();

export function loadToken(env = process.env) {
  if (env.VAULT_TOKEN) {
    if (env.VAULT_TOKEN.length < 24) throw new Error('VAULT_TOKEN must be at least 24 characters');
    return { token: env.VAULT_TOKEN, created: false, file: null };
  }
  const file = env.VAULT_TOKEN_FILE || path.join(os.homedir(), '.config', 'vault-discovery', 'token');
  try { return { token: fs.readFileSync(file, 'utf8').trim(), created: false, file }; } catch { /* create below */ }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString('base64url');
  fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  return { token, created: true, file };
}

/** Optional ~/.config/vault-discovery/config.json:  { "ignoreFolders": ["Evernote/Recipes"] } — hides folders from the digest only. */
export function loadConfig(file = process.env.VAULT_CONFIG || path.join(os.homedir(), '.config', 'vault-discovery', 'config.json')) {
  try {
    const c = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { ignoreFolders: Array.isArray(c.ignoreFolders) ? c.ignoreFolders.filter((x) => typeof x === 'string') : [] };
  } catch { return { ignoreFolders: [] }; }
}

export async function createServer({ vaultPath, token, allowedHosts = [], refreshMs = 60_000, stateFile = null, config = {} }) {
  const vault = new Vault(vaultPath);
  let index;
  const rebuild = async () => { if (await vault.refresh() || !index) index = new SearchIndex(vault.all()); };
  await rebuild();
  const timer = refreshMs ? setInterval(() => rebuild().catch(() => {}), refreshMs) : null;
  timer?.unref();
  // Snoozed/dismissed attention items live in a small state file next to the token — never in the vault.
  let dismissed = new Map();
  if (stateFile) { try { dismissed = new Map(Object.entries(JSON.parse(fs.readFileSync(stateFile, 'utf8')).dismissed ?? {}).map(([k, v]) => [k, v === null ? Infinity : v])); } catch { /* none yet */ } }
  const saveState = () => {
    if (!stateFile) return;
    const obj = {}; for (const [k, v] of dismissed) obj[k] = v === Infinity ? null : v;
    fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(stateFile + '.tmp', JSON.stringify({ dismissed: obj }), { mode: 0o600 });
    fs.renameSync(stateFile + '.tmp', stateFile);
  };
  const ctx = { state: () => ({ vault, index }), dismissed: () => dismissed, config: () => config };

  const tokenHash = sha(token);
  const hosts = new Set(['localhost', '127.0.0.1', '[::1]', ...allowedHosts.map((h) => h.toLowerCase())]);
  const fails = new Map(); // ip -> { n, reset }
  const statics = {
    '/': ['index.html', 'text/html; charset=utf-8'], '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
    '/style.css': ['style.css', 'text/css; charset=utf-8'], '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
  };

  const send = (res, status, body, type = 'application/json; charset=utf-8', extra = {}) => {
    res.writeHead(status, {
      'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      ...extra,
    });
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
  };

  const authed = (req) => {
    const m = /^Bearer (.+)$/.exec(req.headers.authorization ?? '');
    return Boolean(m) && crypto.timingSafeEqual(sha(m[1]), tokenHash);
  };

  const readJson = (req) => new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => { size += c.length; if (size > 1_000_000) { reject(new Error('too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); } });
    req.on('error', reject);
  });

  const server = http.createServer(async (req, res) => {
    try {
      const host = (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '');
      if (!hosts.has(host)) return send(res, 421, { error: 'host not allowed' });
      const url = new URL(req.url, 'http://x');

      if (statics[url.pathname] && req.method === 'GET') {
        const [file, type] = statics[url.pathname];
        return send(res, 200, fs.readFileSync(path.join(here, 'public', file)), type);
      }
      if (url.pathname === '/healthz') return send(res, 200, { ok: true });
      if (!url.pathname.startsWith('/api/') && url.pathname !== '/mcp') return send(res, 404, { error: 'not found' });

      const ip = req.socket.remoteAddress ?? '?';
      const f = fails.get(ip);
      if (f && f.n >= 20 && Date.now() < f.reset) return send(res, 429, { error: 'too many attempts' }, undefined, { 'Retry-After': '600' });
      if (!authed(req)) {
        const cur = f && Date.now() < f.reset ? f : { n: 0, reset: Date.now() + 600_000 };
        cur.n++; fails.set(ip, cur);
        return send(res, 401, { error: 'unauthorized' }, undefined, { 'WWW-Authenticate': 'Bearer' });
      }
      fails.delete(ip);

      if (url.pathname === '/mcp') {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' }, undefined, { Allow: 'POST' });
        let msg;
        try { msg = await readJson(req); } catch { return send(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); }
        if (Array.isArray(msg)) {
          const out = msg.map((m) => handleRpc(ctx, m)).filter(Boolean);
          return out.length ? send(res, 200, out) : send(res, 202, '');
        }
        const out = handleRpc(ctx, msg);
        return out ? send(res, 200, out) : send(res, 202, '');
      }

      if (req.method === 'POST' && url.pathname === '/api/reindex') { await rebuild(); return send(res, 200, { notes: vault.notes.size }); }
      if (req.method === 'POST' && url.pathname === '/api/dismiss') {
        let b; try { b = await readJson(req); } catch { return send(res, 400, { error: 'bad json' }); }
        if (typeof b?.key !== 'string' || !/^[a-f0-9]{12}$/.test(b.key)) return send(res, 400, { error: 'bad key' });
        const days = Number(b.days);
        dismissed.set(b.key, days >= 1 && days <= 365 ? Date.now() + days * 864e5 : Infinity);
        saveState();
        return send(res, 200, { ok: true });
      }
      if (req.method !== 'GET') return send(res, 405, { error: 'method not allowed' });
      const q = url.searchParams;
      const { index: ix } = ctx.state();
      switch (url.pathname) {
        case '/api/search': return send(res, 200, ix.search((q.get('q') ?? '').slice(0, 300), { limit: Math.min(50, Number(q.get('limit')) || 25) }));
        case '/api/digest': return send(res, 200, buildDigest(vault.all(), ix, undefined, undefined, dismissed, config));
        case '/api/tags': return send(res, 200, ix.tags());
        case '/api/note': {
          const p = vault.safePath(q.get('path'));
          return p ? send(res, 200, { ...noteView(ctx, p), related: ix.related(p, 6) }) : send(res, 404, { error: 'not found' });
        }
        default: return send(res, 404, { error: 'not found' });
      }
    } catch {
      send(res, 500, { error: 'internal error' });
    }
  });
  server.on('close', () => timer && clearInterval(timer));
  return { server, vault };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const vaultPath = process.env.VAULT_PATH || process.argv[2];
  if (!vaultPath || !fs.existsSync(vaultPath)) { console.error('Set VAULT_PATH (or pass it as the first argument) to your Obsidian vault folder.'); process.exit(1); }
  const { token, created, file } = loadToken();
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 47821);
  const allowedHosts = (process.env.ALLOWED_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const { server, vault } = await createServer({ vaultPath, token, allowedHosts, config: loadConfig(), stateFile: process.env.VAULT_STATE_FILE || path.join(os.homedir(), '.config', 'vault-discovery', 'state.json') });
  server.on('error', (e) => {
    console.error(e.code === 'EADDRINUSE' ? `Port ${port} is already in use by another app. Pick a free one: PORT=51234 node server.mjs` : e.message);
    process.exit(1);
  });
  server.listen(port, host, () => {
    console.log(`Indexed ${vault.notes.size} notes from ${vault.root}`);
    console.log(`Listening on http://${host}:${port}  (UI at /, MCP at /mcp)`);
    if (created) console.log(`\nNew access token (saved to ${file}):\n  ${token}\nSign-in link: http://localhost:${port}/#token=${token}\n`);
    else console.log(file ? `Access token is in ${file}` : 'Access token taken from VAULT_TOKEN');
    if (host !== '127.0.0.1' && host !== 'localhost') console.log('WARNING: listening beyond localhost. Put TLS in front of it (see README) — the token is sent in a header.');
  });
}
