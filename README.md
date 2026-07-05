# Stream Clipper Bot — Authorized Creator Agency Network

An automated highlight-editing pipeline for **channels you own or that have
explicitly authorized your agency to manage their highlights**. It watches live
chat for excitement spikes, pulls the matching VOD slice, reframes it to a
vertical 9:16 short, and publishes it with **mandatory original-streamer
credit** baked into the description.

Consent is a first-class, enforced concept, not a policy note:

- Every channel row carries an `is_authorized` flag. **No traffic is measured,
  no VOD is downloaded, and nothing is published for a channel unless it is
  authorized+active** — re-checked at monitor, download, and publish time.
- Every published description contains an **"Original Streamer Credit"** block
  built from the channel's `attribution_links`.
- There is **no fingerprinting / originality-evasion logic**. Intro/outro
  bookends exist purely for branding and credit.

## Hosting architecture

| Component | Runs on | Notes |
| --- | --- | --- |
| **Bot / worker** (this repo) — chat monitor + download/render/publish | **Oracle Cloud Always Free Ubuntu VM** | Long-running; needs ffmpeg/yt-dlp, local disk, SQLite. Managed by **PM2** (or systemd). |
| **Optional dashboard / landing page** | **Vercel** | Not included yet. Stateless UI only — the bot never runs on Vercel. |

Deployment guides: **[`DEPLOYMENT_ORACLE.md`](./DEPLOYMENT_ORACLE.md)** (the bot)
and **[`DEPLOYMENT_VERCEL.md`](./DEPLOYMENT_VERCEL.md)** (optional UI).

## Pipeline

```
monitor.ts    Live chat → rolling MPS window vs. 5-min moving-average baseline
              → std-dev spike trigger (authorized channels only) → chat_spikes
                    │
downloader.ts │ yt-dlp fetches a padded 75–100s VOD slice around each spike
                    │
editor.ts     │ fluent-ffmpeg: 16:9 → 9:16 canvas (facecam top / gameplay
              │ bottom) + mock Whisper-style subtitle burn-in
                    │
publisher.ts  │ intro + clip + outro → HARD duration guardrail (reject < 61s)
              │ → attribution-credited metadata → YouTube Data API v3 upload
```

| Module | Responsibility |
| --- | --- |
| `src/config.ts` | Typed, validated environment configuration (single source of truth) |
| `src/database.ts` | SQLite schema + all data access (owns the consent gate) |
| `src/monitor.ts` | Twitch (tmi.js) / Kick chat monitoring + spike detection |
| `src/downloader.ts` | Authorized VOD slice download via `yt-dlp` |
| `src/editor.ts` | Vertical reframe + subtitle burn-in via `fluent-ffmpeg` |
| `src/publisher.ts` | Stitch, duration validation, metadata, YouTube upload |
| `src/preflight.ts` | External-binary availability checks (ffmpeg/ffprobe/yt-dlp) |
| `src/index.ts` | CLI entry point |

## Requirements

- **Node.js ≥ 20** (built and tested on Node 24).
- **ffmpeg + ffprobe** on `PATH` — required by the editor and publisher.
- **yt-dlp** on `PATH` — required by the downloader. Not needed to build or to
  run the monitor; only for actual downloads.

Run `npm run status` at any time to see which binaries are detected.

## Local setup

```bash
npm install            # or: npm run setup  (install + build)
cp .env.example .env    # then edit .env (safe placeholders provided)
npm run build
npm run status          # verify binaries, config, and DB
```

## npm scripts

| Script | Does |
| --- | --- |
| `npm run setup` | `npm install` + `npm run build` |
| `npm run build` | Compile TypeScript → `dist/` |
| `npm run typecheck` / `npm run lint` | Type-check without emitting |
| `npm test` | Type-check (no runtime test suite yet) |
| `npm run dev` | Build then run the monitor (local dev) |
| `npm run watch` | Incremental `tsc -w` compile loop |
| `npm start` | **Production entry** — runs the always-on `monitor` |
| `npm run cli -- <command>` | Run any management command (see below) |
| `npm run process` | Offline batch: download → render → publish |
| `npm run status` | Health snapshot (binaries, config, DB counts) |

## Environment variables

All configuration is via `.env` — see **[`.env.example`](./.env.example)** for
the full annotated list. Highlights:

- **Filesystem:** `CLIP_OUTPUT_DIR` (final clips), `RAW_DIR`, `ASSETS_DIR`,
  `LOG_DIR`, `DB_PATH`. All directories are created automatically if missing.
- **Binaries:** `FFMPEG_PATH`, `YTDLP_PATH`, `FONT_FILE`.
- **Spike detection:** `SPIKE_WINDOW_SECONDS`, `SPIKE_BASELINE_SECONDS`,
  `SPIKE_STDDEV_MULTIPLIER`, `SPIKE_MIN_MPS`, `SPIKE_COOLDOWN_SECONDS`,
  `SPIKE_KEYWORDS`.
- **Slice length:** `CLIP_SLICE_SECONDS` (clamped to 75–100), `CLIP_PRE_ROLL_SECONDS`.
- **Layout geometry:** `FACECAM_*` / `GAMEPLAY_*` normalized (0..1) crop rects.
- **Duration guardrail:** `MIN_PUBLISH_SECONDS` (default 61), `MAX_PUBLISH_SECONDS` (default 180).
- **Twitch:** IRC token (`TWITCH_OAUTH_TOKEN`) for chat; Helix app creds
  (`TWITCH_CLIENT_ID`, `TWITCH_APP_TOKEN`) for VOD resolution.
- **YouTube:** OAuth2 client + refresh token. Keep `YOUTUBE_DRY_RUN=true` to
  prepare/validate upload payloads without calling the API.

`.env` is git-ignored — **never commit real secrets**. Only `.env.example`
(placeholders) is tracked.

## Development run

```bash
# 1. Register a channel (starts UNAUTHORIZED — nothing happens yet)
npm run cli -- add twitch somestreamer

# 2. Grant consent + attribution links (| or \n separate multiple links)
npm run cli -- authorize twitch somestreamer \
  --links "https://twitch.tv/somestreamer|https://twitter.com/somestreamer"

# 3. Watch live chat and log spikes (long-running; Ctrl+C to stop)
npm run monitor          # same as: npm start

# 4. After the stream, run the offline batch
npm run process          # download → render → publish
#    ...or run a single stage:
npm run cli -- download
npm run cli -- render
npm run cli -- publish

# Inspect / manage
npm run status
npm run cli -- channels
npm run cli -- deauthorize twitch somestreamer
```

## Production run on Oracle

Full step-by-step in **[`DEPLOYMENT_ORACLE.md`](./DEPLOYMENT_ORACLE.md)**. Short
version, on a fresh Ubuntu VM:

```bash
sudo apt-get update && sudo apt-get install -y git curl build-essential ffmpeg
sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && sudo chmod a+rx /usr/local/bin/yt-dlp
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt-get install -y nodejs
sudo npm install -g pm2

git clone https://github.com/BlackmagicITSolutions/stream-clipper-bot.git
cd stream-clipper-bot
cp .env.example .env      # edit with your values
npm ci && npm run build
npm run status            # confirm ffmpeg/ffprobe/yt-dlp are OK

pm2 start ecosystem.config.cjs --env production
pm2 save && pm2 startup   # survive reboots
pm2 logs stream-clipper-bot
```

**Is the bot alive?** There is no HTTP server (the bot makes only outbound
connections and needs no inbound ports). Confirm liveness via:

- `pm2 status stream-clipper-bot` — process state, uptime, restarts
- `pm2 logs stream-clipper-bot` — look for `[monitor] Running.`
- `npm run status` — binaries, config, and DB counts

**Updating:**

```bash
git pull && npm install && npm run build && pm2 restart stream-clipper-bot
```

## Optional dashboard on Vercel

There is **no dashboard in this repo yet**. If you add one, it goes on Vercel
(front-end only) while the bot stays on Oracle. See
**[`DEPLOYMENT_VERCEL.md`](./DEPLOYMENT_VERCEL.md)** — including the
`NEXT_PUBLIC_*` variable convention (dashboard-only).

## Data model

- **`monitored_channels`** — `channel`, `platform`, `is_authorized`,
  `is_active`, `attribution_links`, `display_name`.
- **`chat_spikes`** — `channel`, `platform`, `timestamp`,
  `stream_offset_seconds`, `message_count_per_second`, `baseline_velocity`,
  `keywords`.
- **`processed_clips`** — `spike_id`, `download_status`, `raw_video_path`,
  `rendered_video_path`, `stitched_video_path`, `duration_seconds`,
  `publication_status`, `youtube_video_id`, `last_error`.

## Duration guardrail

The publisher probes the final stitched file. Clips **shorter than
`MIN_PUBLISH_SECONDS` (61s)** are marked `rejected_short` with a
`DUR_SHORT_REJECT` error and are **never uploaded**; clips within
`61–MAX_PUBLISH_SECONDS` are approved.

## Notes & limitations

- **Kick monitoring** is registered but the WebSocket transport is a safe stub —
  it ingests nothing until you wire a compliant source (`ChatMonitor.ingest`).
- **VOD resolution** currently supports Twitch via Helix (most recent archive).
- The **subtitle step is a structural mock** of a Whisper transcription; it
  produces correctly-timed, center-aligned cues from a text payload. Swap
  `Editor.buildMockCuesFromPayload` for real Whisper JSON when ready.
- The **metadata title/tags builder** is a deterministic stand-in for an LLM
  step; swap `MetadataBuilder.build` for a model call keeping the same signature.

## License

MIT
