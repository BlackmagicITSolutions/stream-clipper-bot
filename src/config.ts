/**
 * Centralized, strongly-typed configuration loaded from environment variables.
 *
 * All modules import the frozen `config` object rather than reading
 * `process.env` directly, so tuning knobs live in exactly one place and are
 * validated once at startup.
 */

import * as path from 'path';
import * as dotenv from 'dotenv';
import type { CropRegion, Platform } from './types';

dotenv.config();

function str(key: string, fallback: string): string {
  const v = process.env[key];
  return v === undefined || v === '' ? fallback : v;
}

function num(key: string, fallback: number): number {
  const v = process.env[key];
  if (v === undefined || v === '') return fallback;
  const parsed = Number(v);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Config error: ${key}="${v}" is not a valid number`);
  }
  return parsed;
}

function bool(key: string, fallback: boolean): boolean {
  const v = process.env[key];
  if (v === undefined || v === '') return fallback;
  return /^(1|true|yes|on)$/i.test(v.trim());
}

function list(key: string): string[] {
  const v = process.env[key];
  if (v === undefined || v === '') return [];
  return v
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function resolve(p: string): string {
  return path.isAbsolute(p) ? p : path.resolve(process.cwd(), p);
}

export interface SeedChannel {
  channel: string;
  platform: Platform;
}

function seedChannels(): SeedChannel[] {
  const twitch: SeedChannel[] = list('TWITCH_SEED_CHANNELS').map((channel) => ({
    channel: channel.toLowerCase(),
    platform: 'twitch' as const,
  }));
  const kick: SeedChannel[] = list('KICK_SEED_CHANNELS').map((channel) => ({
    channel: channel.toLowerCase(),
    platform: 'kick' as const,
  }));
  return [...twitch, ...kick];
}

const facecam: CropRegion = {
  x: num('FACECAM_X', 0.72),
  y: num('FACECAM_Y', 0.02),
  w: num('FACECAM_W', 0.26),
  h: num('FACECAM_H', 0.3),
};

const gameplay: CropRegion = {
  x: num('GAMEPLAY_X', 0.25),
  y: num('GAMEPLAY_Y', 0.1),
  w: num('GAMEPLAY_W', 0.5),
  h: num('GAMEPLAY_H', 0.8),
};

export const config = {
  nodeEnv: str('NODE_ENV', 'development'),
  db: {
    path: resolve(str('DB_PATH', './data/clipper.db')),
  },
  paths: {
    rawDir: resolve(str('RAW_DIR', './data/raw')),
    // Final rendered clips land here. CLIP_OUTPUT_DIR is the canonical knob;
    // RENDERED_DIR is kept as a backward-compatible fallback.
    renderedDir: resolve(str('CLIP_OUTPUT_DIR', str('RENDERED_DIR', './data/rendered'))),
    assetsDir: resolve(str('ASSETS_DIR', './assets')),
    // Directory PM2/systemd write process logs into (created on startup).
    logDir: resolve(str('LOG_DIR', './logs')),
  },
  twitch: {
    username: str('TWITCH_BOT_USERNAME', ''),
    oauthToken: str('TWITCH_OAUTH_TOKEN', ''),
    // Helix app credentials, used by the downloader to resolve a channel's
    // most recent VOD. Distinct from the IRC chat token above.
    clientId: str('TWITCH_CLIENT_ID', ''),
    appToken: str('TWITCH_APP_TOKEN', ''),
  },
  seedChannels: seedChannels(),
  spike: {
    windowSeconds: num('SPIKE_WINDOW_SECONDS', 10),
    baselineSeconds: num('SPIKE_BASELINE_SECONDS', 300),
    stdDevMultiplier: num('SPIKE_STDDEV_MULTIPLIER', 3),
    minMps: num('SPIKE_MIN_MPS', 2),
    cooldownSeconds: num('SPIKE_COOLDOWN_SECONDS', 120),
    keywords: (list('SPIKE_KEYWORDS').length > 0
      ? list('SPIKE_KEYWORDS')
      : ['LUL', 'W', 'POG', 'POGGERS', 'OMG', 'LETSGO', 'GG', 'KEKW']
    ).map((k) => k.toUpperCase()),
  },
  ffmpegPath: str('FFMPEG_PATH', 'ffmpeg'),
  downloader: {
    ytdlpPath: str('YTDLP_PATH', 'yt-dlp'),
    sliceSeconds: num('CLIP_SLICE_SECONDS', 90),
    preRollSeconds: num('CLIP_PRE_ROLL_SECONDS', 30),
  },
  editor: {
    facecam,
    gameplay,
    outputWidth: 1080,
    outputHeight: 1920,
    // TrueType font used for burned-in subtitles. Defaults to a platform font.
    fontFile: str('FONT_FILE', process.platform === 'win32' ? 'C:/Windows/Fonts/arial.ttf' : ''),
  },
  publish: {
    minSeconds: num('MIN_PUBLISH_SECONDS', 61),
    maxSeconds: num('MAX_PUBLISH_SECONDS', 180),
  },
  youtube: {
    clientId: str('YOUTUBE_CLIENT_ID', ''),
    clientSecret: str('YOUTUBE_CLIENT_SECRET', ''),
    redirectUri: str('YOUTUBE_REDIRECT_URI', 'http://localhost:3000/oauth2callback'),
    refreshToken: str('YOUTUBE_REFRESH_TOKEN', ''),
    privacyStatus: (() => {
      const v = str('YOUTUBE_PRIVACY_STATUS', 'private');
      if (v === 'private' || v === 'unlisted' || v === 'public') return v;
      throw new Error(`Config error: YOUTUBE_PRIVACY_STATUS="${v}" is invalid`);
    })(),
    dryRun: bool('YOUTUBE_DRY_RUN', true),
  },
} as const;

export type AppConfig = typeof config;
