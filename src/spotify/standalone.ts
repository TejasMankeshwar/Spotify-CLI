import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { TrackInfo } from './types.ts';
import type { SeekResult } from './applescript.ts';
import {
  formatStandaloneTime,
  getFfplayPath,
  getYtDlpPath,
  resolveAudioStream,
  syncVolumeFromSpotifyPrefsIfNewer,
  type StandaloneTrackMeta,
} from './standalone-audio.ts';
import {
  daemonRequest,
  getDaemonInfoFile,
  getStandaloneDir,
  getStandaloneWorkerVersion,
  killOrphanedStandalonePlayers,
  readDaemonInfo,
  type StandaloneDaemonInfo,
} from './standalone-process.ts';

export * from './standalone-audio.ts';
export * from './standalone-process.ts';

export interface StandaloneStatus {
  running: boolean;
  pid: number | null;
  ffplayPath: string | null;
  ytdlpPath: string | null;
}

export function isStandaloneSupported(): boolean {
  return getFfplayPath() !== null;
}

export function isStandaloneRunning(): boolean {
  return readDaemonInfo() !== null;
}

export function getStandaloneStatus(): StandaloneStatus {
  const info = readDaemonInfo();
  return {
    running: info !== null,
    pid: info?.pid ?? null,
    ffplayPath: getFfplayPath(),
    ytdlpPath: getYtDlpPath(),
  };
}

async function sendDaemonCommand(route: string, body: any = {}, timeoutMs = 5000): Promise<boolean> {
  const info = readDaemonInfo();
  if (!info) return false;
  const res = await daemonRequest(info, 'POST', route, body, timeoutMs);
  return res.ok;
}

export async function ensureStandaloneDaemon(): Promise<StandaloneDaemonInfo | null> {
  const existing = readDaemonInfo();
  const expectedVer = getStandaloneWorkerVersion();
  if (existing && existing.version === expectedVer) {
    const ping = await daemonRequest(existing, 'GET', '/state', undefined, 1500);
    if (ping.ok) return existing;
  } else if (existing) {
    await stopStandaloneDaemon();
  }

  if (!isStandaloneSupported()) {
    return null;
  }

  killOrphanedStandalonePlayers();

  const dir = getStandaloneDir();
  const logFile = path.join(dir, 'daemon.log');
  const workerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'standalone-worker.ts');

  try {
    const outFd = fs.openSync(logFile, 'a');
    const child = spawn(process.execPath, [workerPath], {
      detached: true,
      stdio: ['ignore', outFd, outFd],
    });
    child.unref();
    try {
      fs.closeSync(outFd);
    } catch {}
  } catch {
    return null;
  }

  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const info = readDaemonInfo();
    if (info) {
      const ping = await daemonRequest(info, 'GET', '/state', undefined, 800);
      if (ping.ok) return info;
    }
  }

  return null;
}

export async function stopStandaloneDaemon(): Promise<{ success: boolean; message: string }> {
  const info = readDaemonInfo();
  if (!info) {
    killOrphanedStandalonePlayers();
    return { success: true, message: 'Standalone headless player is not running.' };
  }

  await daemonRequest(info, 'POST', '/stop', {}, 1500);
  try {
    process.kill(info.pid, 'SIGTERM');
  } catch {}
  killOrphanedStandalonePlayers();
  try {
    const file = getDaemonInfoFile();
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {}
  return { success: true, message: `Stopped standalone headless player (PID: ${info.pid}).` };
}

export async function standaloneGetState(): Promise<TrackInfo | null> {
  const info = readDaemonInfo();
  if (!info) return null;
  const res = await daemonRequest<{ track: TrackInfo | null }>(info, 'GET', '/state', undefined, 1500);
  if (!res.ok || !res.data?.track) return null;
  return res.data.track;
}

export async function isStandaloneActive(): Promise<boolean> {
  const track = await standaloneGetState();
  return Boolean(track && (track.state === 'playing' || track.state === 'paused'));
}

export async function standalonePlayTrack(
  track: StandaloneTrackMeta,
  options?: { positionMs?: number; queue?: StandaloneTrackMeta[]; queueIndex?: number }
): Promise<{ success: boolean; track?: TrackInfo | null; error?: string }> {
  if (!isStandaloneSupported()) {
    return {
      success: false,
      error: 'ffplay is not installed. Install ffmpeg with: brew install ffmpeg',
    };
  }

  let streamUrl = track.streamUrl;
  let durationMs = track.durationMs;
  let streamDurationMs = track.streamDurationMs;

  if (!streamUrl) {
    const resolved = await resolveAudioStream(track.name, track.artist, { durationMs: track.durationMs });
    if ('error' in resolved) {
      return { success: false, error: resolved.error };
    }
    streamUrl = resolved.streamUrl;
    if (resolved.durationMs) {
      streamDurationMs = resolved.durationMs;
      if (!durationMs) {
        durationMs = resolved.durationMs;
      }
    }
  }

  const daemon = await ensureStandaloneDaemon();
  if (!daemon) {
    return { success: false, error: 'Failed to start standalone headless audio daemon.' };
  }

  const meta: StandaloneTrackMeta = {
    ...track,
    durationMs,
    ...(streamDurationMs ? { streamDurationMs } : {}),
    streamUrl,
  };

  const targetVolume = syncVolumeFromSpotifyPrefsIfNewer();

  const res = await daemonRequest<{ success: boolean; track?: TrackInfo; error?: string }>(
    daemon,
    'POST',
    '/play',
    {
      track: meta,
      positionMs: options?.positionMs ?? 0,
      queue: options?.queue,
      queueIndex: options?.queueIndex,
      volume: targetVolume,
    },
    6000
  );

  if (!res.ok || !res.data?.success) {
    return {
      success: false,
      error: res.data?.error || 'Failed to start standalone playback.',
    };
  }

  return { success: true, track: res.data.track || null };
}

export async function standalonePause(): Promise<boolean> {
  return sendDaemonCommand('/pause');
}

export async function standaloneResume(): Promise<{ success: boolean; track?: TrackInfo | null }> {
  const info = readDaemonInfo();
  if (!info) return { success: false };
  const targetVolume = syncVolumeFromSpotifyPrefsIfNewer();
  const res = await daemonRequest<{ success: boolean; track?: TrackInfo }>(info, 'POST', '/resume', {
    volume: targetVolume,
  });
  return { success: Boolean(res.ok && res.data?.success), track: res.data?.track || null };
}

export async function standaloneTogglePlay(): Promise<boolean> {
  return sendDaemonCommand('/toggle');
}

export async function standaloneSeek(positionSec: number): Promise<SeekResult> {
  const info = readDaemonInfo();
  if (!info) {
    return {
      positionSec: 0,
      durationSec: 0,
      positionFormatted: '00:00',
      durationFormatted: '00:00',
    };
  }
  const res = await daemonRequest<{ track?: TrackInfo }>(info, 'POST', '/seek', { positionSec });
  const t = res.data?.track;
  const pos = t?.positionSec ?? Math.max(0, Math.round(positionSec));
  const dur = t ? Math.floor(t.durationMs / 1000) : 0;
  return {
    positionSec: pos,
    durationSec: dur,
    positionFormatted: formatStandaloneTime(pos),
    durationFormatted: formatStandaloneTime(dur),
  };
}

export async function standaloneSeekRelative(deltaSec: number): Promise<SeekResult> {
  const current = await standaloneGetState();
  const curPos = current?.positionSec ?? 0;
  const durSec = current ? Math.floor(current.durationMs / 1000) : 0;
  const target = durSec > 0 ? Math.max(0, Math.min(durSec, curPos + deltaSec)) : Math.max(0, curPos + deltaSec);
  return standaloneSeek(target);
}

export async function standaloneSetVolume(volume: number): Promise<number> {
  const clamped = Math.max(0, Math.min(100, Math.round(volume)));
  const info = readDaemonInfo();
  if (!info) return clamped;
  const res = await daemonRequest<{ volume?: number }>(info, 'POST', '/volume', { volume: clamped });
  return res.data?.volume ?? clamped;
}

export async function standaloneAdjustVolume(delta: number): Promise<number> {
  const current = await standaloneGetState();
  const curVol = current?.volume ?? 75;
  return standaloneSetVolume(curVol + delta);
}

export async function standaloneNext(): Promise<boolean> {
  return sendDaemonCommand('/next', {}, 15000);
}

export async function standalonePrevious(): Promise<boolean> {
  return sendDaemonCommand('/previous', {}, 15000);
}

export async function standaloneSetShuffle(enabled?: boolean): Promise<boolean> {
  const info = readDaemonInfo();
  if (!info) return Boolean(enabled);
  const res = await daemonRequest<{ isShuffling?: boolean }>(info, 'POST', '/shuffle', { enabled });
  return Boolean(res.data?.isShuffling);
}

export async function standaloneSetRepeat(enabled?: boolean): Promise<boolean> {
  const info = readDaemonInfo();
  if (!info) return Boolean(enabled);
  const res = await daemonRequest<{ isRepeating?: boolean }>(info, 'POST', '/repeat', { enabled });
  return Boolean(res.data?.isRepeating);
}

export async function standaloneUpdateTrackUri(uri: string): Promise<boolean> {
  return sendDaemonCommand('/update-meta', { id: uri, spotifyUrl: uri });
}
