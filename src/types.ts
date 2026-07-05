/**
 * Shared domain types for the Authorized Creator Agency Network pipeline.
 *
 * Column-mapped row shapes mirror the SQLite schema declared in `database.ts`.
 * SQLite has no native boolean; booleans are persisted as integers (0 | 1) and
 * exposed to the rest of the app as real booleans through the database layer.
 */

export type Platform = 'twitch' | 'kick';

export type DownloadStatus = 'pending' | 'downloading' | 'completed' | 'failed';

export type PublicationStatus =
  | 'pending'
  | 'rendering'
  | 'rendered'
  | 'rejected_short'
  | 'queued'
  | 'published'
  | 'failed';

/** A channel the agency may monitor. Traffic is ignored unless authorized. */
export interface MonitoredChannel {
  id: number;
  channel: string;
  platform: Platform;
  /** Master consent gate. The monitor ignores all traffic unless this is true. */
  isAuthorized: boolean;
  isActive: boolean;
  /**
   * Newline-separated attribution/credit links for the original streamer,
   * baked verbatim into published video descriptions.
   */
  attributionLinks: string;
  displayName: string | null;
  createdAt: string;
}

/** A detected burst of chat activity on an authorized channel. */
export interface ChatSpike {
  id: number;
  channel: string;
  platform: Platform;
  /** ISO-8601 wall-clock timestamp of the spike peak. */
  timestamp: string;
  /** Seconds since the monitor connected to the stream (VOD offset anchor). */
  streamOffsetSeconds: number;
  messageCountPerSecond: number;
  baselineVelocity: number;
  /** JSON array (as text) of excitement markers/emotes seen during the spike. */
  keywords: string;
  createdAt: string;
}

/** A clip derived from a spike as it moves through download → render → publish. */
export interface ProcessedClip {
  id: number;
  spikeId: number;
  downloadStatus: DownloadStatus;
  rawVideoPath: string | null;
  renderedVideoPath: string | null;
  stitchedVideoPath: string | null;
  durationSeconds: number | null;
  publicationStatus: PublicationStatus;
  youtubeVideoId: string | null;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

/** Normalized (0..1) crop rectangle relative to the source frame. */
export interface CropRegion {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** One caption cue for the mock subtitle burn-in (Whisper-JSON shaped). */
export interface SubtitleCue {
  /** Seconds from clip start. */
  start: number;
  /** Seconds from clip start. */
  end: number;
  text: string;
}

/** Metadata assembled for a YouTube upload payload. */
export interface VideoMetadata {
  title: string;
  description: string;
  tags: string[];
  categoryId: string;
  privacyStatus: 'private' | 'unlisted' | 'public';
}
