/**
 * Runtime environment preflight checks.
 *
 * The pipeline shells out to external binaries (ffmpeg, ffprobe, yt-dlp). This
 * module probes for them so failures surface as clear, actionable messages at
 * startup rather than cryptic spawn errors deep inside a stage.
 */

import { spawnSync } from 'child_process';
import { config } from './config';

export interface BinaryStatus {
  /** Friendly name, e.g. "ffmpeg". */
  name: string;
  /** The command/path actually probed. */
  command: string;
  available: boolean;
  /** First line of `--version` output, when available. */
  version: string | null;
}

function probe(name: string, command: string, versionArg: string): BinaryStatus {
  try {
    const res = spawnSync(command, [versionArg], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    });
    if (res.error || res.status !== 0) {
      return { name, command, available: false, version: null };
    }
    const firstLine = (res.stdout || res.stderr || '').split(/\r?\n/, 1)[0]?.trim() ?? null;
    return { name, command, available: true, version: firstLine };
  } catch {
    return { name, command, available: false, version: null };
  }
}

export function checkFfmpeg(): BinaryStatus {
  return probe('ffmpeg', config.ffmpegPath, '-version');
}

export function checkFfprobe(): BinaryStatus {
  // fluent-ffmpeg resolves ffprobe from PATH; probe the bare name.
  return probe('ffprobe', 'ffprobe', '-version');
}

export function checkYtDlp(): BinaryStatus {
  return probe('yt-dlp', config.downloader.ytdlpPath, '--version');
}

/** All external binaries the pipeline can use. */
export function checkAll(): BinaryStatus[] {
  return [checkFfmpeg(), checkFfprobe(), checkYtDlp()];
}

/**
 * Assert that the binaries a given stage needs are present. Throws a clear
 * error listing what is missing and how to install it. `monitor` needs none;
 * download needs yt-dlp; render/publish need ffmpeg + ffprobe.
 */
export function assertBinariesFor(stage: 'monitor' | 'download' | 'render' | 'publish' | 'process'): void {
  const missing: string[] = [];

  const needsFfmpeg = stage === 'render' || stage === 'publish' || stage === 'process';
  const needsYtDlp = stage === 'download' || stage === 'process';

  if (needsFfmpeg) {
    if (!checkFfmpeg().available) missing.push('ffmpeg');
    if (!checkFfprobe().available) missing.push('ffprobe');
  }
  if (needsYtDlp && !checkYtDlp().available) {
    missing.push('yt-dlp');
  }

  if (missing.length > 0) {
    throw new Error(
      `Missing required binaries for "${stage}": ${missing.join(', ')}.\n` +
        '  Install on Ubuntu: sudo apt-get install -y ffmpeg  (ffmpeg + ffprobe)\n' +
        '  Install yt-dlp:    sudo curl -L https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp -o /usr/local/bin/yt-dlp && sudo chmod a+rx /usr/local/bin/yt-dlp\n' +
        '  Or point FFMPEG_PATH / YTDLP_PATH in .env at the correct executables.',
    );
  }
}
