/**
 * Selective VOD downloader.
 *
 * For each un-downloaded spike on an AUTHORIZED channel, resolves the source
 * VOD and uses `yt-dlp` to fetch only a padded slice centered on the spike's
 * stream offset. Downloading only authorized channels' own VODs is the whole
 * point of the consent gate — this module re-checks authorization before it
 * touches the network.
 *
 * The padded slice is intentionally longer than the final target so the editor
 * has trim headroom; slice length is clamped to the 75–100s band.
 */

import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { config } from './config';
import { DB } from './database';
import type { ChatSpike, Platform, ProcessedClip } from './types';

interface Section {
  startSeconds: number;
  endSeconds: number;
}

interface DownloadOutcome {
  clipId: number;
  status: 'completed' | 'failed' | 'skipped';
  rawVideoPath?: string;
  reason?: string;
}

/** Clamp helper. */
function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

export class Downloader {
  private readonly db: DB;

  constructor(db: DB) {
    this.db = db;
    fs.mkdirSync(config.paths.rawDir, { recursive: true });
  }

  /**
   * Compute the [start,end] section to extract. The slice is clamped to the
   * 75–100s band and centered using the configured pre-roll, then shifted right
   * if it would run before t=0.
   */
  computeSection(streamOffsetSeconds: number): Section {
    const slice = clamp(config.downloader.sliceSeconds, 75, 100);
    const preRoll = clamp(config.downloader.preRollSeconds, 0, slice);
    let start = streamOffsetSeconds - preRoll;
    if (start < 0) start = 0;
    const end = start + slice;
    return { startSeconds: Math.round(start), endSeconds: Math.round(end) };
  }

  /**
   * Resolve a downloadable VOD URL for a spike's channel. Twitch resolution
   * uses the Helix API (most recent archived VOD). Returns null when it cannot
   * be resolved so the caller can record a clean per-clip failure instead of
   * crashing the batch.
   */
  async resolveSourceUrl(channel: string, platform: Platform): Promise<string | null> {
    if (platform === 'twitch') return this.resolveTwitchVodUrl(channel);
    // Kick VOD resolution requires a compliant source and is not wired here.
    return null;
  }

  private async resolveTwitchVodUrl(channel: string): Promise<string | null> {
    const { clientId, appToken } = config.twitch;
    if (!clientId || !appToken) return null;

    const headers = { 'Client-Id': clientId, Authorization: `Bearer ${appToken}` };

    const userRes = await fetch(
      `https://api.twitch.tv/helix/users?login=${encodeURIComponent(channel.toLowerCase())}`,
      { headers },
    );
    if (!userRes.ok) return null;
    const userJson = (await userRes.json()) as { data?: Array<{ id?: string }> };
    const userId = userJson.data?.[0]?.id;
    if (!userId) return null;

    const vodRes = await fetch(
      `https://api.twitch.tv/helix/videos?user_id=${encodeURIComponent(userId)}&type=archive&first=1`,
      { headers },
    );
    if (!vodRes.ok) return null;
    const vodJson = (await vodRes.json()) as { data?: Array<{ url?: string }> };
    return vodJson.data?.[0]?.url ?? null;
  }

  /** Run yt-dlp to fetch a single section. Resolves to the output file path. */
  private async runYtDlp(sourceUrl: string, section: Section, spikeId: number): Promise<string> {
    const outTemplate = path.join(config.paths.rawDir, `clip_${spikeId}.%(ext)s`);
    const sectionArg = `*${section.startSeconds}-${section.endSeconds}`;

    // `--downloader`/`--downloader-args` are the current names for the flags
    // historically called `--external-downloader`/`--external-downloader-args`.
    // `--download-sections` + `--force-keyframes-at-cuts` give an accurate cut.
    const args = [
      '--no-playlist',
      '--no-progress',
      '--restrict-filenames',
      '--download-sections',
      sectionArg,
      '--force-keyframes-at-cuts',
      '--downloader',
      'ffmpeg',
      '--downloader-args',
      `ffmpeg_i:-ss ${section.startSeconds} -to ${section.endSeconds}`,
      '--remux-video',
      'mp4',
      '-o',
      outTemplate,
      sourceUrl,
    ];

    await this.spawnProcess(config.downloader.ytdlpPath, args);

    const produced = this.findProduced(spikeId);
    if (!produced) {
      throw new Error(`yt-dlp reported success but no output file matched clip_${spikeId}.*`);
    }
    return produced;
  }

  /** Locate the file yt-dlp actually wrote (extension is not always known). */
  private findProduced(spikeId: number): string | null {
    const prefix = `clip_${spikeId}.`;
    const matches = fs
      .readdirSync(config.paths.rawDir)
      .filter((f) => f.startsWith(prefix))
      .map((f) => path.join(config.paths.rawDir, f));
    // Prefer a real video container over any leftover part/temp file.
    const preferred = matches.find((m) => /\.(mp4|mkv|webm|mov|ts)$/i.test(m));
    return preferred ?? matches[0] ?? null;
  }

  private spawnProcess(cmd: string, args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { windowsHide: true });
      let stderr = '';
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString();
      });
      child.on('error', (err) => {
        reject(new Error(`Failed to launch ${cmd}: ${err.message}`));
      });
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`${cmd} exited with code ${code}: ${stderr.trim().slice(-800)}`));
      });
    });
  }

  /** Download one clip's source slice. Never throws — returns an outcome. */
  async downloadOne(clip: ProcessedClip): Promise<DownloadOutcome> {
    const spike: ChatSpike | null = this.db.getSpike(clip.spikeId);
    if (!spike) {
      this.db.recordError(clip.id, `Spike ${clip.spikeId} not found`);
      return { clipId: clip.id, status: 'failed', reason: 'spike not found' };
    }

    // Re-verify authorization at download time — permission may have been
    // revoked between detection and processing.
    const channel = this.db.getChannel(spike.channel, spike.platform);
    if (!channel || !channel.isAuthorized || !channel.isActive) {
      this.db.recordError(clip.id, 'Channel not authorized/active at download time', false);
      return { clipId: clip.id, status: 'skipped', reason: 'not authorized' };
    }

    const sourceUrl = await this.resolveSourceUrl(spike.channel, spike.platform);
    if (!sourceUrl) {
      const reason = `Could not resolve a VOD source for ${spike.platform}/${spike.channel}`;
      this.db.recordError(clip.id, reason);
      this.db.setDownloadStatus(clip.id, 'failed');
      return { clipId: clip.id, status: 'failed', reason };
    }

    const section = this.computeSection(spike.streamOffsetSeconds);
    this.db.setDownloadStatus(clip.id, 'downloading');
    try {
      const rawPath = await this.runYtDlp(sourceUrl, section, spike.id);
      this.db.setDownloadStatus(clip.id, 'completed', rawPath);
      console.log(
        `[downloader] Downloaded spike ${spike.id} (${section.startSeconds}-${section.endSeconds}s) -> ${rawPath}`,
      );
      return { clipId: clip.id, status: 'completed', rawVideoPath: rawPath };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.db.setDownloadStatus(clip.id, 'failed');
      this.db.recordError(clip.id, reason);
      console.error(`[downloader] Failed spike ${spike.id}: ${reason}`);
      return { clipId: clip.id, status: 'failed', reason };
    }
  }

  /** Process the whole pending-download queue sequentially. */
  async run(limit = 25): Promise<DownloadOutcome[]> {
    const pending = this.db.getPendingDownloads(limit);
    if (pending.length === 0) {
      console.log('[downloader] No pending downloads.');
      return [];
    }
    console.log(`[downloader] ${pending.length} clip(s) to download.`);
    const outcomes: DownloadOutcome[] = [];
    for (const clip of pending) {
      outcomes.push(await this.downloadOne(clip));
    }
    return outcomes;
  }
}
