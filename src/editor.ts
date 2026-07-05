/**
 * Video layout & processing canvas.
 *
 * Ingests a horizontal 16:9 source slice and re-renders it into a single
 * vertical 9:16 (1080x1920) canvas:
 *   - Top half:    facecam crop (geometry from config, normalized 0..1)
 *   - Bottom half: gameplay/action crop
 *
 * Also provides a structural mock subtitle burn-in: a Whisper-JSON-shaped cue
 * list is turned into center-aligned `drawtext` overlays timed with `enable`.
 */

import * as fs from 'fs';
import * as path from 'path';
import ffmpeg from 'fluent-ffmpeg';
import { config } from './config';
import { DB } from './database';
import type { ChatSpike, CropRegion, ProcessedClip, SubtitleCue } from './types';

interface RenderOutcome {
  clipId: number;
  status: 'rendered' | 'failed' | 'skipped';
  renderedVideoPath?: string;
  reason?: string;
}

export class Editor {
  private readonly db: DB;

  constructor(db: DB) {
    this.db = db;
    fs.mkdirSync(config.paths.renderedDir, { recursive: true });
  }

  /** Probe a media file's duration in seconds. */
  probeDuration(filePath: string): Promise<number> {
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

  /**
   * Structural MOCK for a Whisper transcription step. Splits a text payload into
   * evenly-timed, center-aligned cues across the clip. Real deployments replace
   * this with actual Whisper JSON — the burn-in below consumes the same shape.
   */
  buildMockCuesFromPayload(payload: string, totalSeconds: number): SubtitleCue[] {
    const words = payload
      .split(/\s+/)
      .map((w) => w.trim())
      .filter(Boolean);
    if (words.length === 0 || totalSeconds <= 0) return [];

    // Group into ~3-word phrases for a rapid, punchy caption cadence.
    const perCue = 3;
    const groups: string[] = [];
    for (let i = 0; i < words.length; i += perCue) {
      groups.push(words.slice(i, i + perCue).join(' '));
    }
    const span = totalSeconds / groups.length;
    return groups.map((text, i) => ({
      start: Number((i * span).toFixed(2)),
      end: Number(((i + 1) * span).toFixed(2)),
      text,
    }));
  }

  /** Escape a filesystem path for use inside an ffmpeg filtergraph value. */
  private escapeFontPath(p: string): string {
    // Backslashes -> forward slashes, then escape the Windows drive colon.
    return p.replace(/\\/g, '/').replace(/:/g, '\\:');
  }

  /** Sanitize caption text so it is safe inside single-quoted drawtext. */
  private sanitizeCaption(text: string): string {
    return text
      .replace(/[\r\n]+/g, ' ')
      .replace(/['`:\\%]/g, '') // strip filtergraph-hostile chars (mock-safe)
      .trim()
      .slice(0, 60);
  }

  /**
   * Build one crop→scale→fill sub-chain that maps a normalized source region
   * onto a `targetW x targetH` tile without distortion (scale-to-cover + crop).
   */
  private cropChain(region: CropRegion, targetW: number, targetH: number, outLabel: string): string {
    const x = `in_w*${region.x}`;
    const y = `in_h*${region.y}`;
    const w = `in_w*${region.w}`;
    const h = `in_h*${region.h}`;
    return (
      `[0:v]crop=${w}:${h}:${x}:${y},` +
      `scale=${targetW}:${targetH}:force_original_aspect_ratio=increase,` +
      `crop=${targetW}:${targetH},setsar=1[${outLabel}]`
    );
  }

  /** Build the drawtext overlay chain for the given cues, if any. */
  private subtitleChain(cues: SubtitleCue[], inLabel: string, outLabel: string): string {
    if (cues.length === 0) return `[${inLabel}]null[${outLabel}]`;

    const fontFile = config.editor.fontFile;
    const fontPart = fontFile ? `fontfile='${this.escapeFontPath(fontFile)}':` : '';
    const centerY = Math.round(config.editor.outputHeight * 0.5) - 40; // near the seam

    const draws = cues.map((cue) => {
      const text = this.sanitizeCaption(cue.text);
      return (
        `drawtext=${fontPart}text='${text}':` +
        `fontcolor=white:fontsize=54:borderw=4:bordercolor=black:` +
        `x=(w-text_w)/2:y=${centerY}:` +
        `enable='between(t,${cue.start},${cue.end})'`
      );
    });

    return `[${inLabel}]${draws.join(',')}[${outLabel}]`;
  }

  /** Assemble the full complex filtergraph for the vertical render. */
  private buildGraph(cues: SubtitleCue[]): string {
    const halfH = Math.round(config.editor.outputHeight / 2);
    const w = config.editor.outputWidth;
    const chains = [
      this.cropChain(config.editor.facecam, w, halfH, 'cam'),
      this.cropChain(config.editor.gameplay, w, halfH, 'game'),
      `[cam][game]vstack=inputs=2[stacked]`,
      this.subtitleChain(cues, 'stacked', 'vout'),
    ];
    return chains.join(';');
  }

  /** Render one downloaded clip into the vertical canvas. Never throws. */
  async renderOne(clip: ProcessedClip): Promise<RenderOutcome> {
    if (!clip.rawVideoPath || !fs.existsSync(clip.rawVideoPath)) {
      const reason = 'Raw video missing for render';
      this.db.recordError(clip.id, reason);
      return { clipId: clip.id, status: 'failed', reason };
    }

    const spike: ChatSpike | null = this.db.getSpike(clip.spikeId);
    if (!spike) {
      this.db.recordError(clip.id, `Spike ${clip.spikeId} not found`);
      return { clipId: clip.id, status: 'failed', reason: 'spike not found' };
    }

    this.db.setPublicationStatus(clip.id, 'rendering');

    let sourceDuration: number;
    try {
      sourceDuration = await this.probeDuration(clip.rawVideoPath);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.db.recordError(clip.id, reason);
      return { clipId: clip.id, status: 'failed', reason };
    }

    // Derive a mock caption payload from the spike's recorded excitement markers.
    const markers = this.parseKeywords(spike.keywords);
    const payload = markers.length > 0 ? `${markers.join(' ')} clutch moment lets go` : 'highlight moment';
    const cues = this.buildMockCuesFromPayload(payload, sourceDuration);

    const graph = this.buildGraph(cues);
    const outPath = path.join(config.paths.renderedDir, `vertical_${spike.id}.mp4`);

    try {
      await this.runFfmpeg(clip.rawVideoPath, graph, outPath);
      this.db.setRenderedPath(clip.id, outPath);
      console.log(`[editor] Rendered spike ${spike.id} -> ${outPath}`);
      return { clipId: clip.id, status: 'rendered', renderedVideoPath: outPath };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.db.recordError(clip.id, reason);
      console.error(`[editor] Render failed spike ${spike.id}: ${reason}`);
      return { clipId: clip.id, status: 'failed', reason };
    }
  }

  private parseKeywords(raw: string): string[] {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  private runFfmpeg(input: string, graph: string, outPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      ffmpeg(input)
        .complexFilter(graph)
        .outputOptions([
          '-map',
          '[vout]',
          '-map',
          '0:a?',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '20',
          '-pix_fmt',
          'yuv420p',
          '-c:a',
          'aac',
          '-b:a',
          '128k',
          '-movflags',
          '+faststart',
          '-shortest',
        ])
        .on('error', (err: Error) => reject(new Error(`ffmpeg render failed: ${err.message}`)))
        .on('end', () => resolve())
        .save(outPath);
    });
  }

  /** Render the whole download-completed queue. */
  async run(limit = 25): Promise<RenderOutcome[]> {
    const queue = this.db.getRenderQueue(limit);
    if (queue.length === 0) {
      console.log('[editor] Nothing to render.');
      return [];
    }
    console.log(`[editor] ${queue.length} clip(s) to render.`);
    const outcomes: RenderOutcome[] = [];
    for (const clip of queue) {
      outcomes.push(await this.renderOne(clip));
    }
    return outcomes;
  }
}
