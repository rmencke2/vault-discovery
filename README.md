# Vault Discovery

Fast search, a daily digest and an MCP endpoint over an Obsidian vault. One Node process, **no dependencies**
(Node 20+), **read-only**: it never writes to your vault.

- **Search** (as you type): typo- and prefix-tolerant, ranks title/tag/heading hits above body hits, favours
  recent notes. Operators: `tag:work`, `folder:projects`, `after:2026-01-01`, `before:…`, `"exact phrase"`, `-exclude`.
- **Today** screen, built to answer "what should I look at?" rather than "what did I touch last?":
  - **Needs your attention** is one ranked list: tasks overdue (up to 90 days) or due this week, frontmatter reminders
    (`due`, `review`, `renewal`, `expires`…), dates written in note text (`2026-12-04`, `4 Dec 2026`, `Dec 4, 2026`,
    `04.12.2026`; a year is required), flagged tasks (⏫ 🔼 🔺, `urgent`, `asap`, `#p1`), bullets under headings like
    *Next steps* / *Action items* / *Follow up* in notes from the last 30 days, and "waiting on…" / "follow up" lines.
    At most 3 items per note. **Snooze** hides an item for 7 days, **Dismiss** for good.
  - **Active topics**, **where open tasks are piling up** (recent notes only), **important notes with open loops**
    (well linked, untouched for 60+ days), recent notes, on this day, and a few old notes worth revisiting.
  - It doesn't trust file edit times blindly: a note's date comes from `YYYY-MM-DD` in its name, then `updated` /
    `date` / `created` properties, then its edit time, unless that day is a bulk touch (a sync or import stamping
    many notes at once). No AI calls; everything is computed from your own notes.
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

## Tuning "Needs your attention"

Template checklists (the same unchecked task in 4 or more notes) are ignored. Recognised to-do styles: `- [ ]`, `- [/]` (in progress),
`- [>]`, `TODO: …`, `ACTION: …`, `☐ …`. To see how to-dos look in your vault (counts only, no note text):

```bash
node scripts/analyze.mjs "/path/to/vault"
```

Add `--samples` to include a few task lines and file paths.

Folders you never want in the digest (recipes, shopping lists, imported notebooks) can be hidden, while staying searchable, in
`~/.config/vault-discovery/config.json`: `{ "ignoreFolders": ["Evernote/Rasmus Mencke's Recipe's"] }`. Restart to apply.
When few items are recent, the window widens (30, 90, 365 days) and items are labelled with their age. Notes holding more
than 50 unchecked boxes are treated as dumps and left out.

## The access token

It is a long-lived password, not a one-time code. It lives in `~/.config/vault-discovery/token` (readable only by you).
Each browser asks for it once and remembers it. The installer opens a sign-in link, `http://localhost:47821/#token=…`; to sign in another browser, paste that link there (the part after `#` never reaches the server or any log, and is removed from the address bar after use). Treat the link like the password. Keep a copy in your password manager (needed for your phone and other
computers, and for the MCP command). Lost it? `cat ~/.config/vault-discovery/token`. To rotate it:
`rm ~/.config/vault-discovery/token && launchctl kickstart -k gui/$(id -u)/com.vault-discovery`, then `cat` the new one
and sign in again everywhere. Snoozed and dismissed items are kept in `~/.config/vault-discovery/state.json`
(delete it to bring everything back); nothing is ever written to the vault.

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
