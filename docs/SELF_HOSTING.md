# Self-hosting on the Ubuntu server (replaces Netlify)

The app runs as one Node process behind nginx. It replaces the 14 Dec Cleartwo dashboard on
**http://161.35.163.169:8090** and touches nothing else on the server.

| Piece | Netlify | Self-hosted |
|---|---|---|
| Frontend | Netlify CDN | `dist/` served by `server/node.ts` |
| Functions | `/.netlify/functions/*` | same paths, same handlers, in-process |
| Background functions | up to 15 min | answer 202, keep running in-process |
| Scheduled `dispatcher` | every minute | timer in the process (`DISPATCH_EVERY_SECONDS`, never overlaps) |
| Secrets | Netlify env vars | `/etc/dd-book-studio.env` (root:ddstudio, 640) |

Layout on the server:

- nginx `:8090` → `/etc/nginx/sites-available/storybooks` → `proxy_pass http://127.0.0.1:5176`
- systemd `dd-book-studio` (user `ddstudio`, `MemoryMax=1G`), logs: `journalctl -u dd-book-studio -f`
- `/opt/dd-book-studio/releases/<ts>/` (`server.mjs` + `dist/`), `/opt/dd-book-studio/app` → current release
- Health: `curl -s http://127.0.0.1:5176/healthz` (also shows the last dispatcher result)
- Supabase: our characters table is **`studio_characters`**, because the old image lab already owns `characters` in the same project.

## Build the package (on a dev machine)

```bash
npm ci
npm run package:selfhost        # -> release/dd-book-studio-selfhost.tar.gz
npm run selfhost:smoke          # optional: HTTP smoke test of the bundled server in mock mode
```

## One-time setup (owner)

1. **Supabase** (project `gssqvpaechyhqojmvzob`) → SQL Editor → paste `schema.sql` from the package → Run.
   It only creates new tables (`studio_characters`, `runs`, `page_runs`, `jobs`, `agent_log`) and the
   `pipeline-runs` bucket. It doesn't touch the old image lab's tables.
2. **n8n**: Header Auth credential `X-DD-Secret` on the four `dd-*` webhooks (see `LIVE_SETUP.md` step 3).
   Put the same value in `N8N_WEBHOOK_SECRET`.
3. **Claude access**: an OpenRouter key in `OPENROUTER_API_KEY` (calls go to OpenRouter's Anthropic-compatible
   API at `https://openrouter.ai/api`, model `anthropic/claude-opus-5.5`), or an Anthropic key in `ANTHROPIC_API_KEY`.
   If both are set, OpenRouter is used. `npm run test:openrouter` checks the wiring against a fake server.

## Install, test, switch

From PowerShell on the PC:

```powershell
scp -P 2355 -i "$env:USERPROFILE\.ssh\openclaw_key" dd-book-studio-selfhost.tar.gz root@161.35.163.169:/root/
ssh -p 2355 -i "$env:USERPROFILE\.ssh\openclaw_key" root@161.35.163.169
```

On the server, one line at a time:

```bash
cd /root && rm -rf dd-book-studio-selfhost && tar -xzf dd-book-studio-selfhost.tar.gz
sudo bash /root/dd-book-studio-selfhost/deploy/install.sh
```

- First run creates `/etc/dd-book-studio.env` with a random login password (`/root/dd-book-studio-password.txt`)
  and session secret, and copies the Supabase service key from the old image lab's `.env` if it's for the
  same project. If keys are still missing it lists them and stops. Fill them in with
  `nano /etc/dd-book-studio.env` and run `install.sh` again.
- It never touches nginx. 8090 keeps showing the old dashboard.

Test privately through an SSH tunnel:
`ssh -p 2355 -i "$env:USERPROFILE\.ssh\openclaw_key" -L 5176:127.0.0.1:5176 root@161.35.163.169`, then open
http://localhost:5176.

Switch 8090 over (one `proxy_pass` line, `nginx -t`, `reload`; it reverts itself if any check fails):

```bash
sudo bash /root/dd-book-studio-selfhost/deploy/cutover.sh
```

After a day or two, retire the old dashboard: `systemctl disable --now storybooks-c2` (files stay).

## Rollback and updates

- `sudo bash deploy/rollback.sh`: starts `storybooks-c2`, points 8090 back to 5175, stops `dd-book-studio`.
- `sudo bash deploy/update.sh` from a newer unpacked package: new release, restart, health check,
  automatic return to the previous release if it doesn't come up. Keeps the newest 3 releases.
- The older image lab rollback (`/root/storybooks-backup-20261214-160238/rollback.sh`) is unaffected.

## Notes

- Only one place may run the dispatcher. Keep the Netlify site undeployed, or both will send the same jobs to n8n.
- n8n never calls the app (it writes to Supabase), so no new inbound ports are needed.
- The site is plain http on an IP. Logins are throttled (10 tries / 15 min per IP), but HTTPS on a domain
  is still recommended. Set `PUBLIC_URL=https://...` then, and the session cookie becomes `Secure`.
- When the AI credit runs out, all books wait and carry on after the top-up; nothing needs a restart. The state is in
  `pipeline-runs/credit.json`. `journalctl -u dd-book-studio | grep credit:` shows when it paused and went on.
