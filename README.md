# Vault Discovery

Fast search, a daily digest and an MCP endpoint over an Obsidian vault. One Node process, **no dependencies**
(Node 20+), **read-only**: it never writes to your vault.

- **Search** (as you type): typo- and prefix-tolerant, ranks title/tag/heading hits above body hits, favours
  recent notes. Operators: `tag:work`, `folder:projects`, `after:2026-01-01`, `before:…`, `"exact phrase"`, `-exclude`.
- **Today** screen (what Obsidian won't tell you): overdue and due-this-week tasks (`📅 2026-12-03`, `due:: …`),
  frontmatter reminders (`due`, `review`, `renewal`, `expires`…), open tasks from recent notes, stale tasks,
  recently edited, on this day (daily notes named `YYYY-MM-DD`), and old well-linked notes worth revisiting.
- **Note view** with clickable `[[links]]`, backlinks and related notes.
- **MCP** at `/mcp`: `search_notes`, `read_note`, `related_notes`, `daily_digest`, `list_tasks`, `list_tags`.

## Run it (Mac or any computer)

```bash
cd vault-discovery
VAULT_PATH="$HOME/Documents/MyVault" node server.mjs
```

First start generates an access token, saves it to `~/.config/vault-discovery/token` (mode 600) and prints it once.
Open http://localhost:47821 and paste it. Press `/` or ⌘K to search. Changes in the vault are picked up every
60 s (or `POST /api/reindex`).

## Auto-start on a Mac (launchd)

Nothing is listening until the server runs on *your* computer; this keeps it running from login onwards.

```bash
git clone https://github.com/rmencke2/vault-discovery ~/vault-discovery && cd ~/vault-discovery
./scripts/install-launchd.sh "$HOME/Documents/MyVault"
```

It writes `~/Library/LaunchAgents/com.vault-discovery.plist`, starts the agent, waits for it to answer and prints
the URL and your token. It restarts automatically if it crashes. Logs: `~/Library/Logs/vault-discovery/`.
Re-run the script to change the vault, or with `PORT=…` / `ALLOWED_HOSTS=…` (Tailscale hostname) to change settings.
Remove it with `./scripts/install-launchd.sh --uninstall`. If you move the repo folder, re-run the installer.

If the logs show `EPERM`/"operation not permitted" and the vault is in Documents, Desktop or iCloud Drive,
macOS is blocking `node` from reading it: System Settings → Privacy & Security → Full Disk Access → add the
`node` binary (`which node`), then `launchctl kickstart -k gui/$(id -u)/com.vault-discovery`.

## Security model

- Every `/api/*` and `/mcp` call needs `Authorization: Bearer <token>` (constant-time compare; 20 failures
  per 10 min per address locks that address out). No token in URLs, so it can't leak into logs.
- Listens on `127.0.0.1` only by default. `Host` header is checked (anti DNS-rebinding); add your own hostnames
  with `ALLOWED_HOSTS=mac.tailnet.ts.net`.
- Read-only. Only `.md` files, dot-folders (`.obsidian`, `.trash`) skipped, symlinks never followed, note paths
  validated against the index. Strict CSP; note text is only ever rendered as text, never HTML.
- The token is sent in a header, so **never expose it over plain HTTP beyond localhost**. Use TLS, below.

## Other computers and phone

The server needs to see the vault files, so pick one:

1. **One server, many devices (simplest).** Keep it running on the Mac and reach it over
   [Tailscale](https://tailscale.com) (private network, no public exposure):
   ```bash
   ALLOWED_HOSTS=my-mac.tailnet-name.ts.net VAULT_PATH=… node server.mjs
   tailscale serve --bg 47821      # gives https://my-mac.tailnet-name.ts.net with a real certificate
   ```
   On the phone: install Tailscale, open that URL in Safari/Chrome, enter the token, *Add to Home Screen*.
   Don't use `tailscale funnel` (that is public internet).
2. **Run it per computer.** If the vault is synced there (iCloud, Syncthing, Obsidian Sync), run the same
   command on each machine; each has its own token.

The Mac must be awake for option 1. To keep it running in the background use `launchd` or `pm2 start server.mjs`.

## Connect an AI client over MCP

```bash
claude mcp add --transport http vault https://my-mac.tailnet-name.ts.net/mcp \
  --header "Authorization: Bearer $(cat ~/.config/vault-discovery/token)"
```

Note contents returned to a model are untrusted text; the tools are read-only, so a hostile note can't change anything.

## Tests

```bash
npm test
```
