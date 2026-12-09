import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, execSync, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { getConfigDir } from './daemon.ts';
import { loadConfig, saveConfig } from '../config.ts';
import type { TrackInfo } from './types.ts';
import type { SeekResult } from './applescript.ts';

/**
 * Converts a 0–100 UI/Spotify volume percentage into a linear DSP amplitude gain
 * matching Spotify Desktop's logarithmic loudness taper.
 */
export function toPerceptualGain(pct: number): number {
  const clamped = Math.max(0, Math.min(100, Math.round(pct)));
  if (clamped === 0) return 0;
  return Number(Math.pow(clamped / 100, 2.5).toFixed(4));
}

/**
 * Reads Spotify Desktop's saved prefs volume if Spotify exited after our last poll.
 */
export function syncVolumeFromSpotifyPrefsIfNewer(): number | undefined {
  const cfg = loadConfig();
  if (cfg.volumeDirtyForApp) return cfg.volume;
  try {
    const configPath = path.join(getConfigDir(), 'config.json');
    const configMtimeMs = fs.existsSync(configPath) ? fs.statSync(configPath).mtimeMs : 0;
    const usersDir = path.join(os.homedir(), 'Library', 'Application Support', 'Spotify', 'Users');
    if (!fs.existsSync(usersDir)) return cfg.volume;

    let newestMtime = configMtimeMs;
    let newestVol: number | undefined;
    for (const entry of fs.readdirSync(usersDir)) {
      const prefsFile = path.join(usersDir, entry, 'prefs');
      if (!fs.existsSync(prefsFile)) continue;
      const st = fs.statSync(prefsFile);
      if (st.mtimeMs <= newestMtime) continue;
      const text = fs.readFileSync(prefsFile, 'utf8');
      const match = text.match(/^app\.player\.volume=(\d+)/m);
      if (!match) continue;
      const pct = Math.max(0, Math.min(100, Math.round((parseInt(match[1], 10) / 65535) * 100)));
      newestMtime = st.mtimeMs;
      newestVol = pct;
    }

    if (typeof newestVol === 'number' && Math.abs(newestVol - (cfg.volume ?? 75)) >= 2) {
      saveConfig({ volume: newestVol, volumeDirtyForApp: false });
      return newestVol;
    }
  } catch {}
  return cfg.volume;
}

const execFileAsync = promisify(execFile);

export interface StandaloneTrackMeta {
  id: string;
  name: string;
  artist: string;
  album: string;
  durationMs: number;
  spotifyUrl?: string;
  artworkUrl?: string;
  streamUrl?: string;
}

export interface StandaloneDaemonInfo {
  pid: number;
  port: number;
  token: string;
}

export interface StandaloneStatus {
  running: boolean;
  pid: number | null;
  ffplayPath: string | null;
  ytdlpPath: string | null;
}

interface CachedStream {
  streamUrl: string;
  durationMs: number;
  expiresAt: number;
}

export function getStandaloneDir(): string {
  const dir = path.join(getConfigDir(), 'standalone');
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  } catch {}
  return dir;
}

function getDaemonInfoFile(): string {
  return path.join(getStandaloneDir(), 'daemon.json');
}

function getHandoffLockFile(): string {
  return path.join(getStandaloneDir(), 'handoff.lock');
}

export function isHandoffInProgress(): boolean {
  try {
    const file = getHandoffLockFile();
    if (!fs.existsSync(file)) return false;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw.ts !== 'number') return false;
    if (Date.now() - raw.ts > 12000) {
      fs.unlinkSync(file);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function acquireHandoffLock(): boolean {
  const file = getHandoffLockFile();
  const writeLock = () => {
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, ts: Date.now() }), { flag: 'wx' });
  };
  try {
    writeLock();
    return true;
  } catch {
    if (!isHandoffInProgress()) {
      try {
        if (fs.existsSync(file)) fs.unlinkSync(file);
        writeLock();
        return true;
      } catch {}
    }
    return false;
  }
}

export function releaseHandoffLock(): void {
  try {
    const file = getHandoffLockFile();
    if (!fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || raw.pid === process.pid || Date.now() - raw.ts > 12000) {
      fs.unlinkSync(file);
    }
  } catch {}
}

export async function waitForHandoffCompletion(maxWaitMs = 8000): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline && isHandoffInProgress()) {
    await new Promise((r) => setTimeout(r, 150));
  }
}

function getStreamCacheFile(): string {
  return path.join(getStandaloneDir(), 'stream_cache.json');
}

export function getFfplayPath(): string | null {
  const candidates = [
    '/opt/homebrew/bin/ffplay',
    '/usr/local/bin/ffplay',
    '/usr/bin/ffplay',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  try {
    const out = execSync('which ffplay 2>/dev/null', { encoding: 'utf8' }).trim();
    if (out && fs.existsSync(out)) return out;
  } catch {}
  return null;
}

export function getYtDlpPath(): string | null {
  // Prefer native/pip binaries over PyInstaller single-file yt-dlp_macos to avoid 1.2s unpack latency
  const candidates = [
    '/opt/homebrew/bin/yt-dlp',
    '/usr/local/bin/yt-dlp',
    '/opt/anaconda3/bin/yt-dlp',
    path.join(os.homedir(), '.config', 'spotify-cli', 'bin', 'yt-dlp'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  try {
    const out = execSync('which yt-dlp 2>/dev/null', { encoding: 'utf8' }).trim();
    if (out && fs.existsSync(out)) return out;
  } catch {}
  return null;
}

export function isStandaloneSupported(): boolean {
  return getFfplayPath() !== null;
}

export function formatStandaloneTime(seconds: number): string {
  const totalSecs = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export function readDaemonInfo(): StandaloneDaemonInfo | null {
  const file = getDaemonInfoFile();
  try {
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw.pid === 'number' && typeof raw.port === 'number' && typeof raw.token === 'string') {
      process.kill(raw.pid, 0);
      return raw as StandaloneDaemonInfo;
    }
  } catch {
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {}
  }
  return null;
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

function loadStreamCache(): Record<string, CachedStream> {
  try {
    const file = getStreamCacheFile();
    if (fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
  } catch {}
  return {};
}

function saveStreamCache(key: string, entry: CachedStream): void {
  try {
    const now = Date.now();
    const cache = loadStreamCache();
    // Prune expired entries
    for (const k of Object.keys(cache)) {
      if (!cache[k] || cache[k].expiresAt <= now) {
        delete cache[k];
      }
    }
    cache[key] = entry;
    fs.writeFileSync(getStreamCacheFile(), JSON.stringify(cache), 'utf8');
  } catch {}
}

export async function resolveAudioStream(
  title: string,
  artist = ''
): Promise<{ streamUrl: string; durationMs: number } | { error: string }> {
  const cacheKey = `${title.toLowerCase().trim()}::${artist.toLowerCase().trim()}`;
  const cached = loadStreamCache()[cacheKey];
  if (cached && cached.expiresAt > Date.now() + 60_000 && cached.streamUrl) {
    return { streamUrl: cached.streamUrl, durationMs: cached.durationMs };
  }

  const ytdlp = getYtDlpPath();
  if (!ytdlp) {
    return {
      error: 'yt-dlp is not installed. Install it with: brew install yt-dlp',
    };
  }

  const cleanTitle = title.replace(/\s*\(From\s+[^)]+\)/gi, '').trim();
  const baseQuery = `${cleanTitle} ${artist}`.trim();

  const trySearch = async (searchExpr: string) => {
    const { stdout } = await execFileAsync(
      ytdlp,
      [
        '--no-playlist',
        '--no-warnings',
        '--js-runtimes',
        `node:${process.execPath}`,
        '-f',
        'bestaudio[ext=m4a]/bestaudio/best',
        '--print',
        '%(id)s|||%(duration)s|||%(url)s',
        searchExpr,
      ],
      { timeout: 15000, maxBuffer: 4 * 1024 * 1024 }
    );
    const line = stdout.trim().split('\n').find((l) => l.includes('|||'));
    if (!line) return null;
    const parts = line.split('|||');
    const durSec = parseFloat(parts[1] || '0') || 0;
    const streamUrl = (parts.slice(2).join('|||') || '').trim();
    if (!streamUrl.startsWith('http')) return null;
    return {
      streamUrl,
      durationMs: Math.round(durSec * 1000),
    };
  };

  try {
    const result =
      (await trySearch(`ytsearch1:${baseQuery} audio`).catch(() => null)) ||
      (await trySearch(`ytsearch1:${baseQuery}`).catch(() => null));
    if (result) {
      saveStreamCache(cacheKey, {
        streamUrl: result.streamUrl,
        durationMs: result.durationMs,
        expiresAt: Date.now() + 4 * 3600 * 1000,
      });
      return result;
    }
    return { error: `Could not locate audio stream for "${baseQuery}".` };
  } catch (err: any) {
    return { error: err?.message || `Failed to resolve audio stream for "${baseQuery}".` };
  }
}

async function daemonRequest<T = any>(
  info: StandaloneDaemonInfo,
  method: string,
  route: string,
  body?: any,
  timeoutMs = 5000
): Promise<{ ok: boolean; status: number; data?: T }> {
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}${route}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-daemon-token': info.token,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data: any = undefined;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {}
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

export async function ensureStandaloneDaemon(): Promise<StandaloneDaemonInfo | null> {
  const existing = readDaemonInfo();
  if (existing) {
    const ping = await daemonRequest(existing, 'GET', '/state', undefined, 1000);
    if (ping.ok) return existing;
  }

  if (!isStandaloneSupported()) {
    return null;
  }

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
    return { success: true, message: 'Standalone headless player is not running.' };
  }

  await daemonRequest(info, 'POST', '/stop', {}, 1500);
  try {
    process.kill(info.pid, 'SIGTERM');
  } catch {}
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

  if (!streamUrl) {
    const resolved = await resolveAudioStream(track.name, track.artist);
    if ('error' in resolved) {
      return { success: false, error: resolved.error };
    }
    streamUrl = resolved.streamUrl;
    if (!durationMs && resolved.durationMs) {
      durationMs = resolved.durationMs;
    }
  }

  const daemon = await ensureStandaloneDaemon();
  if (!daemon) {
    return { success: false, error: 'Failed to start standalone headless audio daemon.' };
  }

  const meta: StandaloneTrackMeta = {
    ...track,
    durationMs,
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
  const info = readDaemonInfo();
  if (!info) return false;
  const res = await daemonRequest(info, 'POST', '/pause');
  return res.ok;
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
  const info = readDaemonInfo();
  if (!info) return false;
  const res = await daemonRequest(info, 'POST', '/toggle');
  return res.ok;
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
  const info = readDaemonInfo();
  if (!info) return false;
  const res = await daemonRequest(info, 'POST', '/next', {}, 15000);
  return res.ok;
}

export async function standalonePrevious(): Promise<boolean> {
  const info = readDaemonInfo();
  if (!info) return false;
  const res = await daemonRequest(info, 'POST', '/previous', {}, 15000);
  return res.ok;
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
  const info = readDaemonInfo();
  if (!info) return false;
  const res = await daemonRequest(info, 'POST', '/update-meta', {
    id: uri,
    spotifyUrl: uri,
  });
  return res.ok;
}
