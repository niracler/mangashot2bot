# mangashot2bot

A Telegram bot that sends manga screenshots.

## Preview

<img width="2514" height="2454" alt="CleanShot 2026-02-24 at 15 28 42@2x" src="https://github.com/user-attachments/assets/b8af0245-4347-4a41-a8f4-ed0081eb54e4" />

## Commands

```
start  - Show greeting and current Chat ID.
delete - Delete a mangashot by ID or by replying to the uploaded / approved message.
```

## Automated Apple Photos Draft Sync

1. Apply the D1 migration for the draft review table:

```bash
pnpm run wrangler d1 execute manga --remote --file=migrations/0001_draft_mangashot.sql
```

2. Configure Worker secrets (get your Chat ID via `/start`):

```bash
pnpm run wrangler secret put INGEST_API_TOKEN
pnpm run wrangler secret put OWNER_CHAT_ID
pnpm run wrangler secret put TELEGRAM_WEBHOOK_SECRET
```

If you set `TELEGRAM_WEBHOOK_SECRET`, pass the same value as `secret_token` when registering the Telegram webhook (`setWebhook`) so forged updates cannot spoof `OWNER_CHAT_ID`.

3. Deploy the Worker and configure local sync credentials in `~/.config/mangashot2bot/env` (`chmod 600`):

```bash
MANGASHOT_WORKER_URL=https://mangashot2bot.<your-subdomain>.workers.dev
MANGASHOT_INGEST_TOKEN=<same-secret-as-worker>
```

4. Local sync helper (`scripts/photos_sync.py`, requires `uvx` + `magick`):

```bash
python3 scripts/photos_sync.py scan --days 7
python3 scripts/photos_sync.py prepare --uuid <PHOTO_UUID> --crop 630,0,1000,585
python3 scripts/photos_sync.py push --uuid <PHOTO_UUID> --title "台词"
python3 scripts/photos_sync.py mark-skipped <UUID1> <UUID2>
```

## Development

```bash
pnpm test
pnpm run typecheck
pnpm run deploy
pnpm run wrangler tail
pnpm run wrangler d1 execute manga --remote --command "SELECT * FROM mangashot ORDER BY created_at DESC LIMIT 10"
```

## References

- [Telegram Bot API](https://core.telegram.org/bots/api)
- [grammY Telegram bot framework](https://grammy.dev/)
- [Cloudflare Docs](https://developers.cloudflare.com/workers)
