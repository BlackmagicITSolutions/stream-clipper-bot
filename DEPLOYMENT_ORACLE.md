# Deploying the bot to an Oracle Cloud Always Free Ubuntu VM

This is the home of the **always-running worker** (the chat monitor). The
offline batch (download → render → publish) runs on the same VM on demand or via
cron. Vercel is **not** used for the bot — see `DEPLOYMENT_VERCEL.md`.

Tested target: Oracle Cloud "Always Free" **Ampere A1 (arm64)** or **VM.Standard
E2.1.Micro (x86)** running **Ubuntu 22.04 / 24.04 LTS**. Both arches work; the
`better-sqlite3` and ffmpeg/yt-dlp instructions below are arch-independent.

---

## 0. Before you start

You need:
- An Oracle VM instance created, with SSH access (`ssh ubuntu@<PUBLIC_IP>`).
- Port access: this bot needs **no inbound ports** (it makes only outbound
  connections). You do **not** need to open the Oracle security list / firewall
  for it. (If you later add the optional dashboard, that goes on Vercel, not
  here.)
- Your `.env` values ready (Twitch token, YouTube OAuth, etc. — see
  "Still required from you" in the README).

---

## 1. System packages

```bash
# Update the base system
sudo apt-get update && sudo apt-get upgrade -y

# Core build + media tooling
sudo apt-get install -y git curl build-essential ffmpeg

# yt-dlp (latest static build) — required for the download stage
sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp \
  -o /usr/local/bin/yt-dlp
sudo chmod a+rx /usr/local/bin/yt-dlp

# Verify the external binaries
ffmpeg -version | head -1
ffprobe -version | head -1
yt-dlp --version
```

> `build-essential` is needed so `better-sqlite3` can compile a native binding
> if no prebuilt binary is available for your Node/arch combination.

---

## 2. Node.js LTS + PM2

```bash
# Node.js 20 LTS via NodeSource (works on both arm64 and x86)
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get install -y nodejs

# Verify
node --version   # v20.x (or newer LTS)
npm --version

# PM2 process manager (global)
sudo npm install -g pm2
pm2 --version
```

---

## 3. Clone, configure, install, build

```bash
# Clone (use your repo URL)
cd ~
git clone https://github.com/BlackmagicITSolutions/stream-clipper-bot.git
cd stream-clipper-bot

# Create your environment file from the template, then edit it
cp .env.example .env
nano .env            # fill in Twitch / YouTube values; keep YOUTUBE_DRY_RUN=true at first

# Install dependencies and compile TypeScript -> dist/
npm ci || npm install
npm run build

# Sanity check: verify binaries, config, and DB are all healthy
npm run status
```

`npm run status` should show `ffmpeg`, `ffprobe`, and `yt-dlp` as `OK`. If any
show `MISSING`, revisit step 1.

---

## 4. Authorize channels

Nothing is monitored until a channel is **explicitly authorized** (this is the
consent gate). For each creator who has granted permission:

```bash
npm run cli -- add twitch somestreamer
npm run cli -- authorize twitch somestreamer \
  --links "https://twitch.tv/somestreamer|https://twitter.com/somestreamer"
npm run cli -- channels     # confirm [AUTHORIZED, active]
```

---

## 5. Start the always-running monitor with PM2

```bash
# Start using the committed ecosystem file, in production mode
pm2 start ecosystem.config.cjs --env production

# Watch it come up — you want to see "[monitor] Running."
pm2 logs stream-clipper-bot

# Process state, uptime, restarts, memory
pm2 status stream-clipper-bot

# Persist the process list and install the boot service so it survives reboots
pm2 save
pm2 startup systemd -u ubuntu --hp /home/ubuntu
# ^ run the exact `sudo env PATH=... pm2 startup ...` command it prints, then:
pm2 save
```

### Checking logs later

```bash
pm2 logs stream-clipper-bot            # live tail
pm2 logs stream-clipper-bot --lines 200
tail -f logs/stream-clipper-bot.out.log
tail -f logs/stream-clipper-bot.error.log
```

### Restart / stop

```bash
pm2 restart stream-clipper-bot
pm2 stop stream-clipper-bot
pm2 delete stream-clipper-bot
```

---

## 6. Running the offline batch (download → render → publish)

The monitor only records spikes. Turning spikes into published clips is the
batch, run after a stream ends (or on a schedule):

```bash
cd ~/stream-clipper-bot
npm run process           # download -> render -> publish (whole queue)
# or single stages:
npm run cli -- download
npm run cli -- render
npm run cli -- publish
```

Schedule it with cron (e.g. every 30 minutes), logging to the repo's `logs/`:

```bash
crontab -e
# Add:
*/30 * * * * cd /home/ubuntu/stream-clipper-bot && /usr/bin/npm run process >> logs/batch.cron.log 2>&1
```

---

## 7. Updating to a new version

```bash
cd ~/stream-clipper-bot
git pull
npm install          # picks up any new/changed dependencies
npm run build        # recompile TypeScript
pm2 restart stream-clipper-bot
pm2 logs stream-clipper-bot   # confirm it came back up cleanly
```

---

## Alternative: systemd instead of PM2

If you prefer systemd, create `/etc/systemd/system/stream-clipper-bot.service`:

```ini
[Unit]
Description=Stream Clipper Bot (monitor)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=ubuntu
WorkingDirectory=/home/ubuntu/stream-clipper-bot
ExecStart=/usr/bin/node dist/index.js monitor
Restart=always
RestartSec=5
Environment=NODE_ENV=production
StandardOutput=append:/home/ubuntu/stream-clipper-bot/logs/stream-clipper-bot.out.log
StandardError=append:/home/ubuntu/stream-clipper-bot/logs/stream-clipper-bot.error.log

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now stream-clipper-bot
sudo systemctl status stream-clipper-bot
journalctl -u stream-clipper-bot -f
```

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `npm run status` shows a binary MISSING | Re-run step 1; or set `FFMPEG_PATH` / `YTDLP_PATH` in `.env`. |
| `better-sqlite3` fails to install | Ensure `build-essential` is installed (step 1), then `npm rebuild better-sqlite3`. |
| Monitor logs "No authorized+active channels" | Authorize a channel (step 4). |
| Downloads fail with "Could not resolve a VOD source" | Set `TWITCH_CLIENT_ID` + `TWITCH_APP_TOKEN` in `.env`. |
| Uploads never appear on YouTube | `YOUTUBE_DRY_RUN=true` prepares payloads without uploading — set it to `false` once creds are verified. |
