/**
 * Fingerprint-free assembly, duration validation & publishing layer.
 *
 * Pipeline per clip:
 *   1. Normalize + concatenate  intro → rendered 9:16 clip → outro.
 *   2. HARD GUARDRAIL: reject any stitched clip shorter than the configured
 *      minimum (default 61s) as DUR_SHORT_REJECT and halt its publication.
 *   3. Build a description with a MANDATORY "Original Streamer Credit" block
 *      sourced from the channel's `attribution_links`.
 *   4. Construct title/tags from the spike's recorded emotes (mock LLM step).
 *   5. Prepare + (optionally) submit a YouTube Data API v3 upload.
 *
 * There is deliberately NO fingerprinting / originality-evasion step. The
 * intro/outro exist for branding and creator credit, not to defeat detection.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import ffmpeg from 'fluent-ffmpeg';
import { google } from 'googleapis';
import { config } from './config';
import { DB } from './database';
import type { ChatSpike, MonitoredChannel, Platform, ProcessedClip, VideoMetadata } from './types';

interface PublishOutcome {
  clipId: number;
  status: 'published' | 'queued' | 'rejected_short' | 'failed';
  durationSeconds?: number;
  youtubeVideoId?: string;
  reason?: string;
}

const OUT_W = 1080;
const OUT_H = 1920;
const FPS = 30;

// ---------------------------------------------------------------------------
// Metadata construction (mock LLM step)
// ---------------------------------------------------------------------------

/**
 * Auto-generates context-aware titles and SEO tags from a spike's recorded
 * emotes. This is a deterministic stand-in for an LLM metadata constructor —
 * swap the body for a real model call while keeping the same signature.
 */
export class MetadataBuilder {
  private canonicalChannelUrl(channel: string, platform: Platform): string {
    return platform === 'twitch'
      ? `https://www.twitch.tv/${channel}`
      : `https://kick.com/${channel}`;
  }

  private parseKeywords(raw: string): string[] {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  /**
   * Build the mandatory "Original Streamer Credit" block from the channel's
   * attribution links. Always yields a credit: if no explicit links are on
   * file, it falls back to the canonical channel URL so nothing publishes
   * uncredited.
   */
  buildCreditBlock(channel: MonitoredChannel): string {
    const display = channel.displayName ?? channel.channel;
    const links = channel.attributionLinks
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (links.length === 0) {
      links.push(this.canonicalChannelUrl(channel.channel, channel.platform));
    }
    const lines = [
      '⭐ Original Streamer Credit ⭐',
      `Clipped with permission from ${display} on ${channel.platform === 'twitch' ? 'Twitch' : 'Kick'}.`,
      'Support the original creator:',
      ...links.map((l) => `→ ${l}`),
    ];
    return lines.join('\n');
  }

  build(spike: ChatSpike, channel: MonitoredChannel): VideoMetadata {
    const emotes = this.parseKeywords(spike.keywords);
    const display = channel.displayName ?? channel.channel;
    const hook = emotes.includes('POG') || emotes.includes('POGGERS') ? 'INSANE' : emotes.includes('KEKW') ? 'HILARIOUS' : 'CLUTCH';

    const title = `${display} — ${hook} moment 🔥 #shorts`.slice(0, 100);

    const description = [
      `${display} had chat going wild 🔥 (${emotes.join(' ') || 'hype moment'})`,
      '',
      this.buildCreditBlock(channel),
      '',
      '#shorts #twitch #gaming #highlights',
    ].join('\n');

    const baseTags = ['twitch', 'twitch clips', 'gaming highlights', 'shorts', display];
    const emoteTags = emotes.map((e) => e.toLowerCase());
    const tags = [...new Set([...baseTags, ...emoteTags])].slice(0, 15);

    return {
      title,
      description,
      tags,
      categoryId: '20', // Gaming
      privacyStatus: config.youtube.privacyStatus,
    };
  }
}

// ---------------------------------------------------------------------------
// YouTube Data API v3 uploader
// ---------------------------------------------------------------------------

export interface UploadResult {
  videoId: string | null;
  dryRun: boolean;
}

/** Clean wrapper around the YouTube Data API v3 `videos.insert` call. */
export class YouTubeUploader {
  private readonly hasCredentials: boolean;

  constructor() {
    this.hasCredentials = Boolean(
      config.youtube.clientId && config.youtube.clientSecret && config.youtube.refreshToken,
    );
  }

  /** True when the API can actually be called (creds present and not dry-run). */
  get enabled(): boolean {
    return this.hasCredentials && !config.youtube.dryRun;
  }

  /**
   * Prepare the payload and, unless in dry-run / missing credentials, upload.
   * In dry-run mode it validates inputs and logs the prepared payload without
   * making a network call — returns `{ videoId: null, dryRun: true }`.
   */
  async upload(filePath: string, metadata: VideoMetadata): Promise<UploadResult> {
    if (!fs.existsSync(filePath)) {
      throw new Error(`Upload source not found: ${filePath}`);
    }

    if (!this.enabled) {
      console.log(
        `[publisher:youtube] DRY-RUN — payload prepared but not uploaded.\n` +
          `  file: ${filePath}\n  title: ${metadata.title}\n  privacy: ${metadata.privacyStatus}\n` +
          `  tags: ${metadata.tags.join(', ')}`,
      );
      return { videoId: null, dryRun: true };
    }

    const oauth2 = new google.auth.OAuth2(
      config.youtube.clientId,
      config.youtube.clientSecret,
      config.youtube.redirectUri,
    );
    oauth2.setCredentials({ refresh_token: config.youtube.refreshToken });
    const youtube = google.youtube({ version: 'v3', auth: oauth2 });

    const res = await youtube.videos.insert({
      part: ['snippet', 'status'],
      requestBody: {
        snippet: {
          title: metadata.title,
          description: metadata.description,
          tags: metadata.tags,
          categoryId: metadata.categoryId,
        },
        status: {
          privacyStatus: metadata.privacyStatus,
          selfDeclaredMadeForKids: false,
        },
      },
      media: { body: fs.createReadStream(filePath) },
    });

    const videoId = res.data.id ?? null;
    console.log(`[publisher:youtube] Uploaded ${filePath} -> videoId=${videoId}`);
    return { videoId, dryRun: false };
  }
}

// ---------------------------------------------------------------------------
// Publisher orchestrator
// ---------------------------------------------------------------------------

export class Publisher {
  private readonly db: DB;
  private readonly metadata = new MetadataBuilder();
  private readonly uploader = new YouTubeUploader();

  constructor(db: DB) {
    this.db = db;
  }

  // --- ffmpeg helpers ------------------------------------------------------

  private spawnFfmpeg(args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(config.ffmpegPath, ['-y', '-hide_banner', '-loglevel', 'error', ...args], {
        windowsHide: true,
      });
      let stderr = '';
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString();
      });
      child.on('error', (err) => reject(new Error(`Failed to launch ffmpeg: ${err.message}`)));
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exited ${code}: ${stderr.trim().slice(-800)}`));
      });
    });
  }

  private probeDuration(filePath: string): Promise<number> {
    return new Promise((resolve, reject) => {
      ffmpeg.ffprobe(filePath, (err, data) => {
        if (err) return reject(err);
        const d = data.format?.duration;
        if (typeof d !== 'number' || Number.isNaN(d)) {
          return reject(new Error(`Could not read duration of ${filePath}`));
        }
        resolve(d);
      });
    });
  }

  private hasAudio(filePath: string): Promise<boolean> {
    return new Promise((resolve) => {
      ffmpeg.ffprobe(filePath, (err, data) => {
        if (err || !data.streams) return resolve(false);
        resolve(data.streams.some((s) => s.codec_type === 'audio'));
      });
    });
  }

  /**
   * Normalize any input to a uniform 1080x1920/30fps/H.264/AAC part so the
   * concat demuxer can stream-copy them together. Adds a silent audio track
   * when the source has none.
   */
  private async normalizePart(input: string, output: string): Promise<void> {
    const vf = `scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase,crop=${OUT_W}:${OUT_H},setsar=1,fps=${FPS},format=yuv420p`;
    const common = [
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '20',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      '-ar',
      '44100',
      '-ac',
      '2',
    ];

    if (await this.hasAudio(input)) {
      await this.spawnFfmpeg(['-i', input, '-filter:v', vf, ...common, output]);
    } else {
      await this.spawnFfmpeg([
        '-i',
        input,
        '-f',
        'lavfi',
        '-i',
        'anullsrc=channel_layout=stereo:sample_rate=44100',
        '-shortest',
        '-map',
        '0:v:0',
        '-map',
        '1:a:0',
        '-filter:v',
        vf,
        ...common,
        output,
      ]);
    }
  }

  /**
   * Return a normalized bookend part. If the asset file is missing, synthesize
   * a 3-second branded card so the pipeline still produces a real intro/outro
   * (and logs that it did so — nothing is silently fabricated).
   */
  private async resolveBookend(assetPath: string, label: string, workDir: string, tag: string): Promise<string> {
    const out = path.join(workDir, `${tag}.mp4`);
    if (fs.existsSync(assetPath)) {
      await this.normalizePart(assetPath, out);
      return out;
    }
    console.warn(`[publisher] ${assetPath} missing — generating a 3s "${label}" placeholder card.`);
    const vf = `drawtext=text='${label}':fontcolor=white:fontsize=90:x=(w-text_w)/2:y=(h-text_h)/2${
      config.editor.fontFile ? `:fontfile='${config.editor.fontFile.replace(/\\/g, '/').replace(/:/g, '\\:')}'` : ''
    }`;
    await this.spawnFfmpeg([
      '-f',
      'lavfi',
      '-i',
      `color=c=black:s=${OUT_W}x${OUT_H}:d=3:r=${FPS}`,
      '-f',
      'lavfi',
      '-i',
      'anullsrc=channel_layout=stereo:sample_rate=44100',
      '-shortest',
      '-filter:v',
      vf,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
      '-crf',
      '20',
      '-c:a',
      'aac',
      '-b:a',
      '128k',
      out,
    ]);
    return out;
  }

  /** Stitch intro + rendered clip + outro into one file. Returns its path. */
  private async stitch(renderedClip: string, spikeId: number): Promise<string> {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `stitch_${spikeId}_`));
    try {
      const introPath = path.join(config.paths.assetsDir, 'intro.mp4');
      const outroPath = path.join(config.paths.assetsDir, 'outro.mp4');

      const introPart = await this.resolveBookend(introPath, 'INTRO', workDir, 'intro');
      const bodyPart = path.join(workDir, 'body.mp4');
      await this.normalizePart(renderedClip, bodyPart);
      const outroPart = await this.resolveBookend(outroPath, 'OUTRO', workDir, 'outro');

      const listPath = path.join(workDir, 'concat.txt');
      const listBody = [introPart, bodyPart, outroPart]
        .map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
        .join('\n');
      fs.writeFileSync(listPath, listBody);

      const stitched = path.join(config.paths.renderedDir, `final_${spikeId}.mp4`);
      await this.spawnFfmpeg([
        '-f',
        'concat',
        '-safe',
        '0',
        '-i',
        listPath,
        '-c',
        'copy',
        '-movflags',
        '+faststart',
        stitched,
      ]);
      return stitched;
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  /** Publish one rendered clip. Never throws — returns an outcome. */
  async publishOne(clip: ProcessedClip): Promise<PublishOutcome> {
    if (!clip.renderedVideoPath || !fs.existsSync(clip.renderedVideoPath)) {
      const reason = 'Rendered clip missing for publish';
      this.db.recordError(clip.id, reason);
      return { clipId: clip.id, status: 'failed', reason };
    }

    const spike: ChatSpike | null = this.db.getSpike(clip.spikeId);
    if (!spike) {
      this.db.recordError(clip.id, `Spike ${clip.spikeId} not found`);
      return { clipId: clip.id, status: 'failed', reason: 'spike not found' };
    }

    const channel = this.db.getChannel(spike.channel, spike.platform);
    if (!channel || !channel.isAuthorized) {
      this.db.recordError(clip.id, 'Channel not authorized at publish time');
      return { clipId: clip.id, status: 'failed', reason: 'not authorized' };
    }

    // 1. Stitch
    let stitched: string;
    try {
      stitched = await this.stitch(clip.renderedVideoPath, spike.id);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.db.recordError(clip.id, `Stitch failed: ${reason}`);
      return { clipId: clip.id, status: 'failed', reason };
    }

    // 2. HARD duration guardrail
    let duration: number;
    try {
      duration = await this.probeDuration(stitched);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.db.recordError(clip.id, reason);
      return { clipId: clip.id, status: 'failed', reason };
    }
    this.db.setStitchResult(clip.id, stitched, duration);

    if (duration < config.publish.minSeconds) {
      const reason = `DUR_SHORT_REJECT: ${duration.toFixed(2)}s < ${config.publish.minSeconds}s minimum`;
      this.db.recordError(clip.id, reason, true);
      console.warn(`[publisher] ${reason} (spike ${spike.id}) — publication halted.`);
      return { clipId: clip.id, status: 'rejected_short', durationSeconds: duration, reason };
    }
    if (duration > config.publish.maxSeconds) {
      const reason = `DUR_LONG_REJECT: ${duration.toFixed(2)}s > ${config.publish.maxSeconds}s maximum`;
      this.db.recordError(clip.id, reason, false);
      console.warn(`[publisher] ${reason} (spike ${spike.id}) — publication halted.`);
      return { clipId: clip.id, status: 'failed', durationSeconds: duration, reason };
    }

    // 3–4. Metadata (credit block + mock LLM title/tags)
    const meta = this.metadata.build(spike, channel);

    // 5. Upload (or dry-run)
    this.db.setPublicationStatus(clip.id, 'queued');
    try {
      const result = await this.uploader.upload(stitched, meta);
      if (result.dryRun) {
        console.log(
          `[publisher] APPROVED (${duration.toFixed(2)}s) spike ${spike.id} — queued as dry-run payload.`,
        );
        return { clipId: clip.id, status: 'queued', durationSeconds: duration };
      }
      const vid = result.videoId ?? 'unknown';
      this.db.markPublished(clip.id, vid);
      return { clipId: clip.id, status: 'published', durationSeconds: duration, youtubeVideoId: vid };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.db.recordError(clip.id, `Upload failed: ${reason}`);
      return { clipId: clip.id, status: 'failed', durationSeconds: duration, reason };
    }
  }

  /** Publish the whole rendered queue. */
  async run(limit = 25): Promise<PublishOutcome[]> {
    const queue = this.db.getPublishQueue(limit);
    if (queue.length === 0) {
      console.log('[publisher] Nothing to publish.');
      return [];
    }
    console.log(`[publisher] ${queue.length} clip(s) to publish.`);
    const outcomes: PublishOutcome[] = [];
    for (const clip of queue) {
      outcomes.push(await this.publishOne(clip));
    }
    return outcomes;
  }
}
