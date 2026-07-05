/**
 * Live chat monitor.
 *
 * Connects to Twitch (tmi.js / IRC) and optionally Kick (WebSocket) and detects
 * chat "spikes" using a rolling message-velocity window measured against a
 * 5-minute moving-average baseline with a standard-deviation trigger.
 *
 * CONSENT GATE: a message is only ever fed to a detector if its channel is in
 * the authorized+active set loaded from the database. Unauthorized traffic is
 * dropped before any measurement happens — the monitor cannot spike on a
 * channel that has not granted permission.
 */

import { EventEmitter } from 'events';
import tmi from 'tmi.js';
import { config } from './config';
import { DB } from './database';
import type { ChatSpike, MonitoredChannel, Platform } from './types';

interface DetectorResult {
  mps: number;
  baseline: number;
  keywords: string[];
}

/**
 * Per-channel rolling-window spike detector.
 *
 * `recordMessage` is called on every chat line; `tick` is called once per
 * second by the monitor's single shared timer (one global timer, not one per
 * channel — this is what keeps reconnect cycles from leaking timers).
 */
class SpikeDetector {
  /** Epoch-ms of messages still inside the instantaneous window. */
  private readonly windowMsgs: number[] = [];
  /** Excitement marker -> most recent epoch-ms seen. */
  private readonly recentKeywords = new Map<string, number>();
  /** One MPS sample per second, capped at `baselineSeconds` entries. */
  private readonly baselineSamples: number[] = [];

  private readonly windowMs: number;
  private readonly baselineCap: number;
  private lastSpikeMs = 0;

  constructor(
    readonly channel: string,
    readonly platform: Platform,
    readonly connectedAtMs: number,
  ) {
    this.windowMs = config.spike.windowSeconds * 1000;
    this.baselineCap = Math.max(1, Math.round(config.spike.baselineSeconds));
  }

  recordMessage(text: string, nowMs: number): void {
    this.windowMsgs.push(nowMs);
    const upper = text.toUpperCase();
    for (const kw of config.spike.keywords) {
      if (upper.includes(kw)) this.recentKeywords.set(kw, nowMs);
    }
  }

  /** Drop messages/keywords that have fallen outside the instantaneous window. */
  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    while (this.windowMsgs.length > 0 && (this.windowMsgs[0] as number) < cutoff) {
      this.windowMsgs.shift();
    }
    for (const [kw, seen] of this.recentKeywords) {
      if (seen < cutoff) this.recentKeywords.delete(kw);
    }
  }

  /**
   * Advance one second. Returns a DetectorResult when a spike fires, else null.
   * The current sample is compared against the trailing baseline, THEN folded
   * into the baseline ring — so a channel cannot out-run its own baseline in a
   * single tick.
   */
  tick(nowMs: number): DetectorResult | null {
    this.prune(nowMs);
    const mps = this.windowMsgs.length / config.spike.windowSeconds;

    const { mean, stdDev } = this.baselineStats();
    this.pushBaseline(mps);

    const threshold = mean + config.spike.stdDevMultiplier * stdDev;
    const keywords = [...this.recentKeywords.keys()];

    const cooldownMs = config.spike.cooldownSeconds * 1000;
    const cooledDown = nowMs - this.lastSpikeMs >= cooldownMs;

    const spiked =
      this.baselineSamples.length >= config.spike.windowSeconds &&
      mps >= config.spike.minMps &&
      mps > threshold &&
      keywords.length > 0 &&
      cooledDown;

    if (!spiked) return null;

    this.lastSpikeMs = nowMs;
    return { mps, baseline: mean, keywords };
  }

  private pushBaseline(sample: number): void {
    this.baselineSamples.push(sample);
    if (this.baselineSamples.length > this.baselineCap) this.baselineSamples.shift();
  }

  private baselineStats(): { mean: number; stdDev: number } {
    const n = this.baselineSamples.length;
    if (n === 0) return { mean: 0, stdDev: 0 };
    const mean = this.baselineSamples.reduce((a, b) => a + b, 0) / n;
    const variance = this.baselineSamples.reduce((a, b) => a + (b - mean) ** 2, 0) / n;
    return { mean, stdDev: Math.sqrt(variance) };
  }

  streamOffsetSeconds(nowMs: number): number {
    return Math.max(0, (nowMs - this.connectedAtMs) / 1000);
  }
}

/**
 * Orchestrates connections and per-channel detectors.
 *
 * Emits `'spike'` with the persisted {@link ChatSpike} whenever one is detected,
 * and `'error'` on transport failures.
 */
export class ChatMonitor extends EventEmitter {
  private readonly db: DB;
  private readonly detectors = new Map<string, SpikeDetector>();
  private readonly authorized = new Map<string, MonitoredChannel>();
  private twitchClient: tmi.Client | null = null;
  private tick: NodeJS.Timeout | null = null;
  private running = false;

  constructor(db: DB) {
    super();
    this.db = db;
  }

  private key(channel: string, platform: Platform): string {
    return `${platform}:${channel.toLowerCase()}`;
  }

  /** Load the authorized+active channel set. Only these are ever connected. */
  private loadAuthorized(): MonitoredChannel[] {
    this.authorized.clear();
    const channels = this.db.getAuthorizedActiveChannels();
    for (const ch of channels) this.authorized.set(this.key(ch.channel, ch.platform), ch);
    return channels;
  }

  /** True only if the channel is present in the authorized+active set. */
  private isAuthorized(channel: string, platform: Platform): boolean {
    return this.authorized.has(this.key(channel, platform));
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;

    const channels = this.loadAuthorized();
    const twitch = channels.filter((c) => c.platform === 'twitch');
    const kick = channels.filter((c) => c.platform === 'kick');

    if (channels.length === 0) {
      console.warn(
        '[monitor] No authorized+active channels found. Nothing to monitor. ' +
          'Authorize a channel first (see `npm run start -- authorize`).',
      );
    }

    if (twitch.length > 0) await this.startTwitch(twitch);
    if (kick.length > 0) this.startKick(kick);

    // Single shared 1s timer drives every detector — survives reconnects and
    // never accumulates per-channel timers.
    this.tick = setInterval(() => this.onTick(), 1000);
    this.tick.unref?.();

    console.log(
      `[monitor] Running. Authorized channels: ${twitch.length} Twitch, ${kick.length} Kick. ` +
        `Trigger: MPS > baseline + ${config.spike.stdDevMultiplier}σ (min ${config.spike.minMps} MPS).`,
    );
  }

  private async startTwitch(channels: MonitoredChannel[]): Promise<void> {
    const options: tmi.Options = {
      options: { skipUpdatingEmotesets: true },
      connection: { reconnect: true, secure: true },
      channels: channels.map((c) => `#${c.channel.toLowerCase()}`),
    };
    if (config.twitch.username && config.twitch.oauthToken) {
      options.identity = { username: config.twitch.username, password: config.twitch.oauthToken };
    }

    const client = new tmi.Client(options);
    this.twitchClient = client;

    client.on('message', (channel, _tags, message, self) => {
      if (self) return;
      const name = channel.replace(/^#/, '').toLowerCase();
      this.ingest(name, 'twitch', message);
    });

    client.on('connected', (addr, port) => {
      console.log(`[monitor:twitch] Connected to ${addr}:${port}`);
      // Reset the connection anchor so stream-offset is measured from (re)connect.
      const now = Date.now();
      for (const ch of channels) {
        this.detectors.set(this.key(ch.channel, 'twitch'), new SpikeDetector(ch.channel, 'twitch', now));
      }
    });

    client.on('disconnected', (reason) => {
      console.warn(`[monitor:twitch] Disconnected: ${reason}. tmi.js will auto-reconnect.`);
    });

    await client.connect();
  }

  /**
   * Kick has no public IRC gateway; production deployments attach a WebSocket
   * scraper here. Left as an explicit, safe stub so unauthorized scraping is
   * never performed silently. Feed messages via {@link ingest} once wired.
   */
  private startKick(channels: MonitoredChannel[]): void {
    const now = Date.now();
    for (const ch of channels) {
      this.detectors.set(this.key(ch.channel, 'kick'), new SpikeDetector(ch.channel, 'kick', now));
    }
    console.warn(
      `[monitor:kick] ${channels.length} authorized Kick channel(s) registered, but the Kick ` +
        'WebSocket transport is not wired in this build. No Kick traffic will be ingested until ' +
        'you connect a compliant source and call ingest().',
    );
  }

  /**
   * Public entry point for any transport to submit a chat line. Enforces the
   * consent gate and lazily creates a detector if one is missing.
   */
  ingest(channel: string, platform: Platform, message: string): void {
    if (!this.isAuthorized(channel, platform)) return; // hard consent gate
    const k = this.key(channel, platform);
    let detector = this.detectors.get(k);
    if (!detector) {
      detector = new SpikeDetector(channel, platform, Date.now());
      this.detectors.set(k, detector);
    }
    detector.recordMessage(message, Date.now());
  }

  private onTick(): void {
    const now = Date.now();
    for (const detector of this.detectors.values()) {
      // Defense in depth: never emit for a channel that lost authorization.
      if (!this.isAuthorized(detector.channel, detector.platform)) continue;
      const result = detector.tick(now);
      if (result) this.persistSpike(detector, result, now);
    }
  }

  private persistSpike(detector: SpikeDetector, result: DetectorResult, nowMs: number): void {
    const spike: ChatSpike = this.db.insertSpike({
      channel: detector.channel,
      platform: detector.platform,
      timestamp: new Date(nowMs).toISOString(),
      streamOffsetSeconds: detector.streamOffsetSeconds(nowMs),
      messageCountPerSecond: Number(result.mps.toFixed(3)),
      baselineVelocity: Number(result.baseline.toFixed(3)),
      keywords: result.keywords,
    });
    console.log(
      `[monitor] SPIKE ${detector.platform}/${detector.channel} ` +
        `MPS=${spike.messageCountPerSecond} baseline=${spike.baselineVelocity} ` +
        `markers=[${result.keywords.join(',')}] spikeId=${spike.id}`,
    );
    this.emit('spike', spike);
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.tick) {
      clearInterval(this.tick);
      this.tick = null;
    }
    if (this.twitchClient) {
      try {
        await this.twitchClient.disconnect();
      } catch {
        /* already closed */
      }
      this.twitchClient = null;
    }
    this.detectors.clear();
    console.log('[monitor] Stopped.');
  }
}
