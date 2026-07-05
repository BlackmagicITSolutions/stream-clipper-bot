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

## Architecture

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
| `src/index.ts` | CLI entry point |

## Requirements

- **Node.js ≥ 20** (built and tested on Node 24).
- **ffmpeg + ffprobe** on `PATH` (used by the editor and publisher).
- **yt-dlp** on `PATH` (used by the downloader). Not required to build or to run
  the monitor; only needed for actual downloads.

## Setup

```bash
npm install
cp .env.example .env      # then edit .env
npm run build
```

## Configuration

All tuning lives in `.env` (see `.env.example` for the full annotated list).
Key knobs:

- **Spike detection:** `SPIKE_WINDOW_SECONDS`, `SPIKE_BASELINE_SECONDS`,
  `SPIKE_STDDEV_MULTIPLIER`, `SPIKE_MIN_MPS`, `SPIKE_COOLDOWN_SECONDS`,
  `SPIKE_KEYWORDS`.
- **Slice length:** `CLIP_SLICE_SECONDS` (clamped to 75–100), `CLIP_PRE_ROLL_SECONDS`.
- **Layout geometry:** `FACECAM_*` / `GAMEPLAY_*` normalized (0..1) crop rects.
- **Duration guardrail:** `MIN_PUBLISH_SECONDS` (default 61), `MAX_PUBLISH_SECONDS` (default 180).
- **Twitch:** IRC token (`TWITCH_OAUTH_TOKEN`) for chat; Helix app creds
  (`TWITCH_CLIENT_ID`, `TWITCH_APP_TOKEN`) for VOD resolution.
- **YouTube:** OAuth2 client + refresh token. Leave `YOUTUBE_DRY_RUN=true` to
  prepare and validate upload payloads without calling the API.

## Usage

```bash
# 1. Register a channel (starts UNAUTHORIZED — nothing happens yet)
npm run start -- add twitch somestreamer

# 2. Grant consent + attribution links (| or \n separate multiple links)
npm run start -- authorize twitch somestreamer \
  --links "https://twitch.tv/somestreamer|https://twitter.com/somestreamer"

# 3. Watch live chat and log spikes (long-running; Ctrl+C to stop)
npm run monitor

# 4. After the stream, run the offline batch: download → render → publish
npm run process
#    ...or run a single stage:
npm run start -- download
npm run start -- render
npm run start -- publish

# Inspect / manage
npm run start -- channels
npm run start -- deauthorize twitch somestreamer
```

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
