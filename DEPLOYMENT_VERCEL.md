# Deploying an (optional) dashboard to Vercel

## Read this first: what goes where

| Component | Hosting | Why |
| --- | --- | --- |
| **Stream Clipper Bot / worker** (chat monitor + download/render/publish) | **Oracle Cloud VM** | Long-running process, needs ffmpeg/yt-dlp, local disk, and a persistent SQLite DB. Serverless platforms like Vercel **cannot** run this. |
| **Dashboard / landing page / admin UI** (optional) | **Vercel** | Stateless front-end. Static/serverless is a good fit. |

> **The bot never runs on Vercel.** Vercel is only for an optional web UI. See
> `DEPLOYMENT_ORACLE.md` for the bot.

## Current status

**There is no dashboard in this repository yet.** The project is a CLI
bot/worker. This document exists so that *if and when* a dashboard is added, the
hosting split above is already decided and the setup is documented.

If you don't need a web UI, you can ignore Vercel entirely — the bot is fully
operable from the CLI (`npm run status`, `npm run cli -- channels`, PM2 logs).

## Adding a dashboard later (recommended shape)

1. Create the UI in a **separate directory** so the bot and dashboard stay
   independently deployable, e.g.:

   ```
   stream-clipper-bot/         # bot/worker  -> Oracle
   dashboard/                  # Next.js app -> Vercel
   ```

   (Or a separate repository — either works. Keep the bot's `dist/`, `data/`,
   and `.env` out of the Vercel deployment.)

2. The dashboard must **never import the bot's server code or its `.env`**.
   It should read data through one of:
   - a small read-only HTTP/JSON API you add to the bot on the Oracle VM
     (protected by a token), or
   - a shared managed database (e.g. hosted Postgres) that both write to.

   Do **not** try to open the VM's local SQLite file from Vercel.

3. In the Vercel project settings, set environment variables. Only browser-safe,
   **public** values may use the `NEXT_PUBLIC_` prefix (they are embedded in the
   client bundle — never put secrets here):

   ```
   # Public — safe to expose to the browser
   NEXT_PUBLIC_APP_NAME=Stream Clipper Dashboard
   NEXT_PUBLIC_API_BASE_URL=https://<your-oracle-public-ip-or-domain>/api

   # Server-only — set WITHOUT the NEXT_PUBLIC_ prefix (never exposed to client)
   DASHBOARD_API_TOKEN=replace-with-a-real-token
   ```

4. Deploy:

   ```bash
   npm i -g vercel
   cd dashboard
   vercel            # preview deploy
   vercel --prod     # production deploy
   ```

## Secrets reminder

- Vercel env vars are configured in the Vercel dashboard, **not** committed to
  git. The `.env` in this repo is for the **bot on Oracle only** and is
  git-ignored.
- Anything with `NEXT_PUBLIC_` is shipped to the browser. Put tokens, API keys,
  and DB credentials in **non-public** env vars (server-side) only.
