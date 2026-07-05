/**
 * Isolated SQLite control module.
 *
 * Owns schema creation and every read/write the pipeline performs. Nothing
 * else in the codebase talks to `better-sqlite3` directly — this keeps the
 * consent gate (`is_authorized`) and attribution data behind one auditable API.
 *
 * SQLite stores no boolean type, so booleans live as INTEGER 0|1 on disk and
 * are converted at this boundary. Callers only ever see real booleans.
 */

import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import { config } from './config';
import type {
  ChatSpike,
  DownloadStatus,
  MonitoredChannel,
  Platform,
  ProcessedClip,
  PublicationStatus,
} from './types';

// ---- Raw row shapes (as they come back from SQLite, before conversion) ------

interface ChannelRow {
  id: number;
  channel: string;
  platform: string;
  is_authorized: number;
  is_active: number;
  attribution_links: string;
  display_name: string | null;
  created_at: string;
}

interface SpikeRow {
  id: number;
  channel: string;
  platform: string;
  timestamp: string;
  stream_offset_seconds: number;
  message_count_per_second: number;
  baseline_velocity: number;
  keywords: string;
  created_at: string;
}

interface ClipRow {
  id: number;
  spike_id: number;
  download_status: string;
  raw_video_path: string | null;
  rendered_video_path: string | null;
  stitched_video_path: string | null;
  duration_seconds: number | null;
  publication_status: string;
  youtube_video_id: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

// ---- Insert payloads --------------------------------------------------------

export interface NewSpike {
  channel: string;
  platform: Platform;
  timestamp: string;
  streamOffsetSeconds: number;
  messageCountPerSecond: number;
  baselineVelocity: number;
  keywords: string[];
}

export interface UpsertChannel {
  channel: string;
  platform: Platform;
  isAuthorized?: boolean;
  isActive?: boolean;
  attributionLinks?: string;
  displayName?: string | null;
}

// ---- Row → domain converters ------------------------------------------------

function toChannel(r: ChannelRow): MonitoredChannel {
  return {
    id: r.id,
    channel: r.channel,
    platform: r.platform as Platform,
    isAuthorized: r.is_authorized === 1,
    isActive: r.is_active === 1,
    attributionLinks: r.attribution_links,
    displayName: r.display_name,
    createdAt: r.created_at,
  };
}

function toSpike(r: SpikeRow): ChatSpike {
  return {
    id: r.id,
    channel: r.channel,
    platform: r.platform as Platform,
    timestamp: r.timestamp,
    streamOffsetSeconds: r.stream_offset_seconds,
    messageCountPerSecond: r.message_count_per_second,
    baselineVelocity: r.baseline_velocity,
    keywords: r.keywords,
    createdAt: r.created_at,
  };
}

function toClip(r: ClipRow): ProcessedClip {
  return {
    id: r.id,
    spikeId: r.spike_id,
    downloadStatus: r.download_status as DownloadStatus,
    rawVideoPath: r.raw_video_path,
    renderedVideoPath: r.rendered_video_path,
    stitchedVideoPath: r.stitched_video_path,
    durationSeconds: r.duration_seconds,
    publicationStatus: r.publication_status as PublicationStatus,
    youtubeVideoId: r.youtube_video_id,
    lastError: r.last_error,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/** Thin, synchronous data-access layer over a single SQLite file. */
export class DB {
  private readonly db: Database.Database;

  constructor(dbPath: string = config.db.path) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
  }

  /** Create every table if it does not already exist. Idempotent. */
  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS monitored_channels (
        id                INTEGER PRIMARY KEY AUTOINCREMENT,
        channel           TEXT    NOT NULL,
        platform          TEXT    NOT NULL CHECK (platform IN ('twitch','kick')),
        is_authorized     INTEGER NOT NULL DEFAULT 0 CHECK (is_authorized IN (0,1)),
        is_active         INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
        attribution_links TEXT    NOT NULL DEFAULT '',
        display_name      TEXT,
        created_at        TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        UNIQUE (channel, platform)
      );

      CREATE TABLE IF NOT EXISTS chat_spikes (
        id                       INTEGER PRIMARY KEY AUTOINCREMENT,
        channel                  TEXT    NOT NULL,
        platform                 TEXT    NOT NULL CHECK (platform IN ('twitch','kick')),
        timestamp                TEXT    NOT NULL,
        stream_offset_seconds    REAL    NOT NULL DEFAULT 0,
        message_count_per_second REAL    NOT NULL,
        baseline_velocity        REAL    NOT NULL,
        keywords                 TEXT    NOT NULL DEFAULT '[]',
        created_at               TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE INDEX IF NOT EXISTS idx_spikes_channel ON chat_spikes (channel, platform);

      CREATE TABLE IF NOT EXISTS processed_clips (
        id                  INTEGER PRIMARY KEY AUTOINCREMENT,
        spike_id            INTEGER NOT NULL UNIQUE
                              REFERENCES chat_spikes (id) ON DELETE CASCADE,
        download_status     TEXT    NOT NULL DEFAULT 'pending'
                              CHECK (download_status IN ('pending','downloading','completed','failed')),
        raw_video_path      TEXT,
        rendered_video_path TEXT,
        stitched_video_path TEXT,
        duration_seconds    REAL,
        publication_status  TEXT    NOT NULL DEFAULT 'pending'
                              CHECK (publication_status IN
                                ('pending','rendering','rendered','rejected_short','queued','published','failed')),
        youtube_video_id    TEXT,
        last_error          TEXT,
        created_at          TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
        updated_at          TEXT    NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
      );

      CREATE INDEX IF NOT EXISTS idx_clips_download ON processed_clips (download_status);
      CREATE INDEX IF NOT EXISTS idx_clips_publication ON processed_clips (publication_status);
    `);
  }

  // ---- monitored_channels ---------------------------------------------------

  /** Insert a channel or update its mutable fields, returning the row. */
  upsertChannel(input: UpsertChannel): MonitoredChannel {
    const existing = this.getChannel(input.channel, input.platform);
    if (existing) {
      this.db
        .prepare(
          `UPDATE monitored_channels
             SET is_authorized     = COALESCE(@is_authorized, is_authorized),
                 is_active         = COALESCE(@is_active, is_active),
                 attribution_links = COALESCE(@attribution_links, attribution_links),
                 display_name      = COALESCE(@display_name, display_name)
           WHERE id = @id`,
        )
        .run({
          id: existing.id,
          is_authorized: input.isAuthorized === undefined ? null : input.isAuthorized ? 1 : 0,
          is_active: input.isActive === undefined ? null : input.isActive ? 1 : 0,
          attribution_links: input.attributionLinks ?? null,
          display_name: input.displayName ?? null,
        });
    } else {
      this.db
        .prepare(
          `INSERT INTO monitored_channels
             (channel, platform, is_authorized, is_active, attribution_links, display_name)
           VALUES (@channel, @platform, @is_authorized, @is_active, @attribution_links, @display_name)`,
        )
        .run({
          channel: input.channel,
          platform: input.platform,
          is_authorized: input.isAuthorized ? 1 : 0,
          is_active: input.isActive === false ? 0 : 1,
          attribution_links: input.attributionLinks ?? '',
          display_name: input.displayName ?? null,
        });
    }
    const saved = this.getChannel(input.channel, input.platform);
    if (!saved) throw new Error(`Failed to upsert channel ${input.channel}/${input.platform}`);
    return saved;
  }

  getChannel(channel: string, platform: Platform): MonitoredChannel | null {
    const row = this.db
      .prepare('SELECT * FROM monitored_channels WHERE channel = ? AND platform = ?')
      .get(channel, platform) as ChannelRow | undefined;
    return row ? toChannel(row) : null;
  }

  /** Channels that are BOTH active AND authorized — the only ones we may touch. */
  getAuthorizedActiveChannels(): MonitoredChannel[] {
    const rows = this.db
      .prepare('SELECT * FROM monitored_channels WHERE is_authorized = 1 AND is_active = 1 ORDER BY channel')
      .all() as ChannelRow[];
    return rows.map(toChannel);
  }

  listChannels(): MonitoredChannel[] {
    const rows = this.db.prepare('SELECT * FROM monitored_channels ORDER BY platform, channel').all() as ChannelRow[];
    return rows.map(toChannel);
  }

  setAuthorization(channel: string, platform: Platform, authorized: boolean): void {
    this.db
      .prepare('UPDATE monitored_channels SET is_authorized = ? WHERE channel = ? AND platform = ?')
      .run(authorized ? 1 : 0, channel, platform);
  }

  // ---- chat_spikes ----------------------------------------------------------

  /**
   * Record a spike and immediately create its pending clip row. Wrapped in a
   * transaction so a spike never exists without a clip to track it.
   */
  insertSpike(spike: NewSpike): ChatSpike {
    const tx = this.db.transaction((s: NewSpike): number => {
      const info = this.db
        .prepare(
          `INSERT INTO chat_spikes
             (channel, platform, timestamp, stream_offset_seconds,
              message_count_per_second, baseline_velocity, keywords)
           VALUES (@channel, @platform, @timestamp, @stream_offset_seconds,
                   @message_count_per_second, @baseline_velocity, @keywords)`,
        )
        .run({
          channel: s.channel,
          platform: s.platform,
          timestamp: s.timestamp,
          stream_offset_seconds: s.streamOffsetSeconds,
          message_count_per_second: s.messageCountPerSecond,
          baseline_velocity: s.baselineVelocity,
          keywords: JSON.stringify(s.keywords),
        });
      const spikeId = Number(info.lastInsertRowid);
      this.db.prepare('INSERT INTO processed_clips (spike_id) VALUES (?)').run(spikeId);
      return spikeId;
    });
    const id = tx(spike);
    const row = this.db.prepare('SELECT * FROM chat_spikes WHERE id = ?').get(id) as SpikeRow;
    return toSpike(row);
  }

  /** Most recent spike timestamp (epoch ms) for a channel, for debounce logic. */
  lastSpikeEpochMs(channel: string, platform: Platform): number | null {
    const row = this.db
      .prepare('SELECT timestamp FROM chat_spikes WHERE channel = ? AND platform = ? ORDER BY id DESC LIMIT 1')
      .get(channel, platform) as { timestamp: string } | undefined;
    if (!row) return null;
    const ms = Date.parse(row.timestamp);
    return Number.isNaN(ms) ? null : ms;
  }

  getSpike(id: number): ChatSpike | null {
    const row = this.db.prepare('SELECT * FROM chat_spikes WHERE id = ?').get(id) as SpikeRow | undefined;
    return row ? toSpike(row) : null;
  }

  // ---- processed_clips ------------------------------------------------------

  getClip(id: number): ProcessedClip | null {
    const row = this.db.prepare('SELECT * FROM processed_clips WHERE id = ?').get(id) as ClipRow | undefined;
    return row ? toClip(row) : null;
  }

  getClipBySpike(spikeId: number): ProcessedClip | null {
    const row = this.db.prepare('SELECT * FROM processed_clips WHERE spike_id = ?').get(spikeId) as
      | ClipRow
      | undefined;
    return row ? toClip(row) : null;
  }

  /** Clips whose source has not been downloaded yet. */
  getPendingDownloads(limit = 25): ProcessedClip[] {
    const rows = this.db
      .prepare(`SELECT * FROM processed_clips WHERE download_status = 'pending' ORDER BY id ASC LIMIT ?`)
      .all(limit) as ClipRow[];
    return rows.map(toClip);
  }

  /** Downloaded clips that still need rendering + publishing. */
  getRenderQueue(limit = 25): ProcessedClip[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM processed_clips
          WHERE download_status = 'completed'
            AND publication_status IN ('pending','rendering')
          ORDER BY id ASC LIMIT ?`,
      )
      .all(limit) as ClipRow[];
    return rows.map(toClip);
  }

  /** Rendered clips awaiting the final stitch + publish step. */
  getPublishQueue(limit = 25): ProcessedClip[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM processed_clips
          WHERE publication_status IN ('rendered','queued')
          ORDER BY id ASC LIMIT ?`,
      )
      .all(limit) as ClipRow[];
    return rows.map(toClip);
  }

  setDownloadStatus(clipId: number, status: DownloadStatus, rawVideoPath?: string | null): void {
    this.db
      .prepare(
        `UPDATE processed_clips
           SET download_status = @status,
               raw_video_path  = COALESCE(@raw_video_path, raw_video_path),
               updated_at      = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = @id`,
      )
      .run({ id: clipId, status, raw_video_path: rawVideoPath ?? null });
  }

  setPublicationStatus(clipId: number, status: PublicationStatus): void {
    this.db
      .prepare(
        `UPDATE processed_clips
           SET publication_status = @status,
               updated_at         = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = @id`,
      )
      .run({ id: clipId, status });
  }

  setRenderedPath(clipId: number, renderedVideoPath: string): void {
    this.db
      .prepare(
        `UPDATE processed_clips
           SET rendered_video_path = @path,
               publication_status  = 'rendered',
               updated_at          = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = @id`,
      )
      .run({ id: clipId, path: renderedVideoPath });
  }

  setStitchResult(clipId: number, stitchedVideoPath: string, durationSeconds: number): void {
    this.db
      .prepare(
        `UPDATE processed_clips
           SET stitched_video_path = @path,
               duration_seconds    = @duration,
               updated_at          = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = @id`,
      )
      .run({ id: clipId, path: stitchedVideoPath, duration: durationSeconds });
  }

  markPublished(clipId: number, youtubeVideoId: string): void {
    this.db
      .prepare(
        `UPDATE processed_clips
           SET publication_status = 'published',
               youtube_video_id   = @vid,
               last_error         = NULL,
               updated_at         = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = @id`,
      )
      .run({ id: clipId, vid: youtubeVideoId });
  }

  /** Record a failure. `rejectedShort` maps to the dedicated rejection state. */
  recordError(clipId: number, message: string, rejectedShort = false): void {
    this.db
      .prepare(
        `UPDATE processed_clips
           SET publication_status = @status,
               last_error         = @message,
               updated_at         = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = @id`,
      )
      .run({ id: clipId, status: rejectedShort ? 'rejected_short' : 'failed', message });
  }

  /** Aggregate counts for the `status` command / health check. */
  stats(): {
    channelsTotal: number;
    channelsAuthorized: number;
    spikesTotal: number;
    clipsByPublicationStatus: Record<string, number>;
    lastSpikeTimestamp: string | null;
  } {
    const channelsTotal = (
      this.db.prepare('SELECT COUNT(*) AS n FROM monitored_channels').get() as { n: number }
    ).n;
    const channelsAuthorized = (
      this.db.prepare('SELECT COUNT(*) AS n FROM monitored_channels WHERE is_authorized = 1').get() as {
        n: number;
      }
    ).n;
    const spikesTotal = (this.db.prepare('SELECT COUNT(*) AS n FROM chat_spikes').get() as { n: number }).n;

    const clipRows = this.db
      .prepare('SELECT publication_status AS status, COUNT(*) AS n FROM processed_clips GROUP BY publication_status')
      .all() as Array<{ status: string; n: number }>;
    const clipsByPublicationStatus: Record<string, number> = {};
    for (const row of clipRows) clipsByPublicationStatus[row.status] = row.n;

    const last = this.db.prepare('SELECT timestamp FROM chat_spikes ORDER BY id DESC LIMIT 1').get() as
      | { timestamp: string }
      | undefined;

    return {
      channelsTotal,
      channelsAuthorized,
      spikesTotal,
      clipsByPublicationStatus,
      lastSpikeTimestamp: last?.timestamp ?? null,
    };
  }

  close(): void {
    this.db.close();
  }
}
