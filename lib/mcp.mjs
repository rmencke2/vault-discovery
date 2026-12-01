// Minimal stateless MCP server (Streamable HTTP, JSON responses). Read-only tools.
import { buildDigest } from './digest.mjs';

const str = (d) => ({ type: 'string', description: d });
const TOOLS = [
  { name: 'search_notes', description: 'Search the vault. Supports tag:x, folder:x, after:YYYY-MM-DD, before:YYYY-MM-DD, "exact phrase", -exclude. Typo and prefix tolerant.',
    inputSchema: { type: 'object', properties: { query: str('Search query'), limit: { type: 'integer', minimum: 1, maximum: 50 } }, required: ['query'] } },
  { name: 'read_note', description: 'Read one note by its vault-relative path, with backlinks and tasks.',
    inputSchema: { type: 'object', properties: { path: str('Path as returned by search_notes') }, required: ['path'] } },
  { name: 'related_notes', description: 'Notes similar to a given note (shared terms, tags and links).',
    inputSchema: { type: 'object', properties: { path: str('Note path') }, required: ['path'] } },
  { name: 'daily_digest', description: 'Ranked list of what needs attention now (overdue/due tasks, reminders, dates mentioned in notes, action items, follow-ups), plus active topics, where open tasks pile up, and old notes worth resurfacing.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'list_tasks', description: 'Open tasks across the vault, soonest due first.',
    inputSchema: { type: 'object', properties: { include_done: { type: 'boolean' } } } },
  { name: 'list_tags', description: 'All tags with note counts.', inputSchema: { type: 'object', properties: {} } },
];

export function noteView(ctx, path) {
  const { vault, index } = ctx.state();
  const n = vault.get(path);
  if (!n) return null;
  return {
    path: n.path, title: n.title, mtime: n.mtime, tags: n.tags, tasks: n.tasks, frontmatter: n.frontmatter, body: n.body,
    links: n.links.map((t) => ({ target: t, path: index.resolveLink(t) })),
    backlinks: [...(index.backlinks.get(n.path) ?? [])].map((p) => ({ path: p, title: vault.get(p)?.title ?? p })),
  };
}

function callTool(ctx, name, a = {}) {
  const { vault, index } = ctx.state();
  switch (name) {
    case 'search_notes': return index.search(String(a.query ?? ''), { limit: Math.min(50, Math.max(1, a.limit | 0 || 15)) });
    case 'read_note': { const p = vault.safePath(a.path); return p ? noteView(ctx, p) : { error: 'note not found' }; }
    case 'related_notes': { const p = vault.safePath(a.path); return p ? index.related(p) : { error: 'note not found' }; }
    case 'daily_digest': return buildDigest(vault.all(), index, undefined, undefined, ctx.dismissed?.(), ctx.config?.());
    case 'list_tasks': {
      const out = [];
      for (const n of vault.all()) for (const k of n.tasks) if (a.include_done || !k.done) out.push({ ...k, path: n.path });
      return out.sort((x, y) => (x.due ?? '9999').localeCompare(y.due ?? '9999')).slice(0, 200);
    }
    case 'list_tags': return index.tags();
    default: return undefined;
  }
}

/** Returns a JSON-RPC response object, or null for notifications. */
export function handleRpc(ctx, msg) {
  const id = msg?.id;
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
  if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') return fail(-32600, 'Invalid request');
  if (id === undefined) return null; // notification
  switch (msg.method) {
    case 'initialize':
      return reply({ protocolVersion: msg.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'vault-discovery', version: '0.1.0' } });
    case 'ping': return reply({});
    case 'tools/list': return reply({ tools: TOOLS });
    case 'tools/call': {
      const { name, arguments: args } = msg.params ?? {};
      let out;
      try { out = callTool(ctx, name, args); } catch (e) { return reply({ isError: true, content: [{ type: 'text', text: 'Tool failed' }] }); }
      if (out === undefined) return fail(-32602, `Unknown tool: ${name}`);
      return reply({ content: [{ type: 'text', text: JSON.stringify(out) }], isError: Boolean(out?.error) });
    }
    default: return fail(-32601, 'Method not found');
  }
}
