/**
 * CLI entry point for the Authorized Creator Agency Network pipeline.
 *
 * Commands:
 *   monitor                         Connect to authorized channels and log spikes (long-running).
 *   process                         Run the full offline batch: download → render → publish.
 *   download | render | publish     Run a single stage of the offline batch.
 *   status                          Health snapshot: binaries, config, DB counts (also: doctor, health).
 *   channels                        List all known channels and their authorization state.
 *   add <platform> <channel>        Register a channel (UNAUTHORIZED by default).
 *   authorize <platform> <channel> [--links "url1\nurl2"]
 *                                   Grant consent + set attribution links.
 *   deauthorize <platform> <channel>
 *   seed                            Import TWITCH_SEED_CHANNELS / KICK_SEED_CHANNELS (unauthorized).
 */

import * as fs from 'fs';
import { config } from './config';
import { DB } from './database';
import { ChatMonitor } from './monitor';
import { Downloader } from './downloader';
import { Editor } from './editor';
import { Publisher } from './publisher';
import { assertBinariesFor, checkAll } from './preflight';
import type { Platform } from './types';

function ensureDirs(): void {
  for (const dir of [
    config.paths.rawDir,
    config.paths.renderedDir,
    config.paths.assetsDir,
    config.paths.logDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function parsePlatform(value: string | undefined): Platform {
  if (value === 'twitch' || value === 'kick') return value;
  throw new Error(`Platform must be "twitch" or "kick" (got "${value ?? ''}")`);
}

/** Pull a `--flag value` pair out of an argv slice. */
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined;
}

function seedChannels(db: DB): void {
  if (config.seedChannels.length === 0) {
    console.log('[seed] No seed channels configured (TWITCH_SEED_CHANNELS / KICK_SEED_CHANNELS).');
    return;
  }
  for (const s of config.seedChannels) {
    const existing = db.getChannel(s.channel, s.platform);
    if (existing) continue;
    db.upsertChannel({ channel: s.channel, platform: s.platform, isAuthorized: false, isActive: true });
    console.log(`[seed] Added ${s.platform}/${s.channel} (UNAUTHORIZED — grant consent with "authorize").`);
  }
}

function printChannels(db: DB): void {
  const channels = db.listChannels();
  if (channels.length === 0) {
    console.log('No channels registered. Add one with: add <twitch|kick> <channel>');
    return;
  }
  console.log('Registered channels:');
  for (const c of channels) {
    const auth = c.isAuthorized ? 'AUTHORIZED' : 'unauthorized';
    const active = c.isActive ? 'active' : 'inactive';
    const links = c.attributionLinks ? ` links=[${c.attributionLinks.replace(/\r?\n/g, ' | ')}]` : '';
    console.log(`  ${c.platform}/${c.channel}  [${auth}, ${active}]${links}`);
  }
}

async function runMonitor(db: DB): Promise<void> {
  seedChannels(db);
  const monitor = new ChatMonitor(db);
  monitor.on('spike', (spike) => {
    // Hook point: could trigger an immediate download here. The default flow
    // batches downloads via the `process` command after the stream ends.
    void spike;
  });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log('\n[main] Shutting down monitor…');
    await monitor.stop();
    db.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());

  await monitor.start();
  console.log('[main] Monitor running. Press Ctrl+C to stop.');
  // Keep the process alive.
  await new Promise<void>(() => {});
}

async function runProcess(db: DB, stage: 'download' | 'render' | 'publish' | 'all'): Promise<void> {
  // Fail fast with a clear message if the external binaries this stage needs
  // are not installed, rather than dying mid-pipeline on a spawn error.
  assertBinariesFor(stage === 'all' ? 'process' : stage);

  if (stage === 'download' || stage === 'all') {
    await new Downloader(db).run();
  }
  if (stage === 'render' || stage === 'all') {
    await new Editor(db).run();
  }
  if (stage === 'publish' || stage === 'all') {
    await new Publisher(db).run();
  }
}

/** Print a human-readable health snapshot. Doubles as the "is it alive" check. */
function printStatus(db: DB): void {
  const bins = checkAll();
  const s = db.stats();

  console.log('Stream Clipper Bot — status');
  console.log('');
  console.log(`  node env        : ${config.nodeEnv}`);
  console.log(`  database        : ${config.db.path}`);
  console.log(`  clip output dir : ${config.paths.renderedDir}`);
  console.log(`  raw slice dir   : ${config.paths.rawDir}`);
  console.log(`  youtube dry-run : ${config.youtube.dryRun}`);
  console.log(`  publish window  : ${config.publish.minSeconds}-${config.publish.maxSeconds}s`);
  console.log('');
  console.log('  external binaries:');
  for (const b of bins) {
    const mark = b.available ? 'OK ' : 'MISSING';
    console.log(`    [${mark}] ${b.name}${b.version ? ` — ${b.version}` : ''}`);
  }
  console.log('');
  console.log('  data:');
  console.log(`    channels        : ${s.channelsAuthorized} authorized / ${s.channelsTotal} total`);
  console.log(`    spikes recorded : ${s.spikesTotal}`);
  console.log(`    last spike      : ${s.lastSpikeTimestamp ?? '(none yet)'}`);
  const clipStatuses = Object.entries(s.clipsByPublicationStatus);
  if (clipStatuses.length === 0) {
    console.log('    clips           : (none yet)');
  } else {
    console.log('    clips by status :');
    for (const [status, n] of clipStatuses) console.log(`      ${status.padEnd(16)} ${n}`);
  }
  console.log('');
  console.log('  Bot alive? When running under PM2, confirm with:');
  console.log('    pm2 status stream-clipper-bot   # process state + uptime');
  console.log('    pm2 logs stream-clipper-bot     # live log stream ("[monitor] Running.")');
}

async function main(): Promise<void> {
  ensureDirs();
  const [, , command = 'help', ...rest] = process.argv;
  const db = new DB();

  try {
    switch (command) {
      case 'monitor':
        await runMonitor(db);
        return; // runMonitor never resolves; it owns shutdown.

      case 'process':
        await runProcess(db, 'all');
        break;
      case 'download':
        await runProcess(db, 'download');
        break;
      case 'render':
        await runProcess(db, 'render');
        break;
      case 'publish':
        await runProcess(db, 'publish');
        break;

      case 'status':
      case 'doctor':
      case 'health':
        printStatus(db);
        break;

      case 'channels':
      case 'list':
        printChannels(db);
        break;

      case 'add': {
        const platform = parsePlatform(rest[0]);
        const channel = (rest[1] ?? '').toLowerCase();
        if (!channel) throw new Error('Usage: add <twitch|kick> <channel>');
        db.upsertChannel({ channel, platform, isAuthorized: false, isActive: true });
        console.log(`Added ${platform}/${channel} (unauthorized). Grant consent with: authorize ${platform} ${channel}`);
        break;
      }

      case 'authorize': {
        const platform = parsePlatform(rest[0]);
        const channel = (rest[1] ?? '').toLowerCase();
        if (!channel) throw new Error('Usage: authorize <twitch|kick> <channel> [--links "url1\\nurl2"]');
        const links = flag(rest, '--links');
        // Accept newline, literal "\n", or "|" as separators so the command is
        // robust across shells (some mangle backslashes in quoted args).
        const normalizedLinks =
          links === undefined
            ? undefined
            : links
                .replace(/\\n/g, '\n')
                .replace(/\|/g, '\n')
                .split(/\r?\n/)
                .map((l) => l.trim())
                .filter(Boolean)
                .join('\n');
        db.upsertChannel({
          channel,
          platform,
          isAuthorized: true,
          isActive: true,
          ...(normalizedLinks !== undefined ? { attributionLinks: normalizedLinks } : {}),
        });
        console.log(`AUTHORIZED ${platform}/${channel}.` + (links ? ' Attribution links saved.' : ''));
        if (!links) {
          console.warn('  Note: no attribution links set. Publisher will fall back to the channel URL for credit.');
        }
        break;
      }

      case 'deauthorize': {
        const platform = parsePlatform(rest[0]);
        const channel = (rest[1] ?? '').toLowerCase();
        if (!channel) throw new Error('Usage: deauthorize <twitch|kick> <channel>');
        db.setAuthorization(channel, platform, false);
        console.log(`Deauthorized ${platform}/${channel}. Monitoring and processing will now skip it.`);
        break;
      }

      case 'seed':
        seedChannels(db);
        break;

      case 'help':
      default:
        console.log(
          [
            'Stream Clipper Bot — Authorized Creator Agency Network',
            '',
            'Usage: node dist/index.js <command> [args]',
            '',
            'Commands:',
            '  monitor                              Connect to authorized channels; log spikes (Ctrl+C to stop)',
            '  process                              Full offline batch: download -> render -> publish',
            '  download | render | publish          Run a single batch stage',
            '  status                               Health snapshot: binaries, config, DB counts',
            '  channels                             List channels + authorization state',
            '  add <twitch|kick> <channel>          Register a channel (unauthorized)',
            '  authorize <twitch|kick> <channel> [--links "url1\\nurl2"]',
            '  deauthorize <twitch|kick> <channel>',
            '  seed                                 Import seed channels from .env (unauthorized)',
          ].join('\n'),
        );
        break;
    }
  } finally {
    if (command !== 'monitor') db.close();
  }
}

main().catch((err) => {
  console.error('[fatal]', err instanceof Error ? err.message : err);
  process.exit(1);
});
