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
 * Computes the next queue index for forward (+1) or backward (-1) navigation while
 * preserving exact playback history across shuffled and sequential queues.
 */
export function stepQueueIndex(
  queueLength: number,
  currentIndex: number,
  delta: number,
  isShuffling: boolean,
  historyStack: number[],
  forwardStack: number[],
  preferredShuffleNext?: number | null
): number {
  if (queueLength <= 0) return 0;
  if (queueLength === 1) return 0;

  if (delta < 0) {
    if (historyStack.length > 0) {
      const prevIdx = historyStack.pop()!;
      if (prevIdx >= 0 && prevIdx < queueLength) {
        forwardStack.push(currentIndex);
        if (forwardStack.length > 100) forwardStack.shift();
        return prevIdx;
      }
    }
    forwardStack.push(currentIndex);
    if (forwardStack.length > 100) forwardStack.shift();
    return (currentIndex - 1 + queueLength) % queueLength;
  }

  historyStack.push(currentIndex);
  if (historyStack.length > 100) historyStack.shift();

  if (forwardStack.length > 0) {
    const fwdIdx = forwardStack.pop()!;
    if (fwdIdx >= 0 && fwdIdx < queueLength) {
      return fwdIdx;
    }
  }

  if (isShuffling) {
    if (
      typeof preferredShuffleNext === 'number' &&
      preferredShuffleNext >= 0 &&
      preferredShuffleNext < queueLength &&
      preferredShuffleNext !== currentIndex
    ) {
      return preferredShuffleNext;
    }
    let nextIdx = currentIndex;
    for (let i = 0; i < 4 && nextIdx === currentIndex; i++) {
      nextIdx = Math.floor(Math.random() * queueLength);
    }
    return nextIdx;
  }

  return (currentIndex + delta + queueLength) % queueLength;
}

export function isNaturalTrackEnd(
  code: number | null,
  exitedAtMs: number,
  durationMs: number,
  hadStreamError: boolean
): boolean {
  if (code !== 0) return false;
  if (durationMs > 15_000) {
    // If ffplay reached within 8s of the track's known duration, any earlier
    // transient TLS/HTTP warning was already recovered by -reconnect.
    if (exitedAtMs >= durationMs - 8_000) return true;
    return false;
  }
  return !hadStreamError;
}

export function buildFfplayArgs(streamUrl: string, posSec: number, volumePct: number): string[] {
  const audioFilter = `loudnorm=I=-14:TP=-1.5:LRA=11,volume=${toPerceptualGain(volumePct)}`;
  const args: string[] = [];
  if (/^https?:\/\//i.test(streamUrl)) {
    args.push(
      '-reconnect',
      '1',
      '-reconnect_streamed',
      '1',
      '-reconnect_on_network_error',
      '1',
      '-reconnect_on_http_error',
      '4xx,5xx',
      '-reconnect_delay_max',
      '3'
    );
  }
  args.push('-nodisp', '-autoexit', '-loglevel', 'error', '-af', audioFilter);
  if (posSec > 0) {
    args.push('-ss', posSec.toString());
  }
  args.push(streamUrl);
  return args;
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
  contextUri?: string;
}

export interface YouTubeCandidate {
  id: string;
  title: string;
  channel: string;
  uploader?: string;
  durationSec: number;
}

export interface StandaloneDaemonInfo {
  pid: number;
  port: number;
  token: string;
  version?: string;
}

export function getStandaloneWorkerVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = ['standalone-worker.ts', 'standalone.ts', 'media-bridge.ts'];
    return files
      .map((f) => {
        const p = path.join(dir, f);
        const st = fs.existsSync(p) ? fs.statSync(p) : null;
        return st ? `${f}:${Math.floor(st.mtimeMs)}:${st.size}` : f;
      })
      .join('|');
  } catch {
    return '1';
  }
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
  v?: number;
}

const STREAM_CACHE_VERSION = 3;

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
    if (typeof raw.pid === 'number') {
      try {
        process.kill(raw.pid, 0);
      } catch {
        fs.unlinkSync(file);
        return false;
      }
    }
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

function streamCacheKey(title: string, artist = ''): string {
  return `${title.toLowerCase().trim()}::${artist.toLowerCase().trim()}`;
}

export function invalidateStreamCache(title: string, artist = ''): void {
  try {
    const file = getStreamCacheFile();
    if (!fs.existsSync(file)) return;
    const cache = loadStreamCache();
    const key = streamCacheKey(title, artist);
    if (key in cache) {
      delete cache[key];
      fs.writeFileSync(file, JSON.stringify(cache), 'utf8');
    }
  } catch {}
}

function computeStreamExpiryMs(streamUrl: string): number {
  const defaultExpiry = Date.now() + 90 * 60 * 1000;
  try {
    const expParam = new URL(streamUrl).searchParams.get('expire');
    if (expParam) {
      const urlExpireMs = parseInt(expParam, 10) * 1000;
      if (Number.isFinite(urlExpireMs) && urlExpireMs > Date.now()) {
        return Math.min(defaultExpiry, urlExpireMs - 5 * 60_000);
      }
    }
  } catch {}
  return defaultExpiry;
}

function parseDurationLabelSec(label?: string): number {
  if (!label) return 0;
  const parts = label.trim().split(':').map((p) => parseInt(p, 10));
  if (parts.some((n) => Number.isNaN(n))) return 0;
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts.length === 1 ? parts[0] : 0;
}

function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

function containsWholeWord(haystack: string, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, 'iu').test(haystack);
}

const PENALTY_MODIFIERS = [
  'film version',
  'sped up',
  'nightcore',
  'reprise',
  'female',
  'male version',
  'cover',
  'slowed',
  'reverb',
  'lofi',
  'lo-fi',
  '8d',
  'karaoke',
  'instrumental',
  'reaction',
  'teaser',
  'trailer',
  'episode',
  'preview',
  'remix',
  'mashup',
  'unplugged',
  'acoustic',
  'live',
  'ringtone',
  'status',
];

function containsPhraseOrWord(haystack: string, phrase: string): boolean {
  if (phrase.includes(' ')) {
    return haystack.includes(phrase);
  }
  return containsWholeWord(haystack, phrase);
}

export function selectBestYouTubeCandidate(
  candidates: YouTubeCandidate[],
  title: string,
  artist = '',
  expectedDurationMs = 0
): YouTubeCandidate | null {
  if (candidates.length === 0) return null;

  const cleanTitle = title.replace(/\s*\(From\s+[^)]+\)/gi, '').trim();
  const titleTokens = tokenizeWords(cleanTitle);
  const artistList = artist
    .split(/,|&|\bfeat\.?\b|\bft\.?\b/i)
    .map((a) => a.trim())
    .filter(Boolean);
  const artistTokens = tokenizeWords(artistList.join(' '));
  const queryCombinedLower = `${cleanTitle} ${artist}`.toLowerCase();
  const expectedSec = expectedDurationMs > 0 ? expectedDurationMs / 1000 : 0;

  let best: YouTubeCandidate | null = null;
  let bestScore = -Infinity;

  for (const cand of candidates) {
    const cTitle = (cand.title || '').toLowerCase();
    const cChannel = `${cand.channel || ''} ${cand.uploader || ''}`.toLowerCase();
    let score = 0;

    // 1. Mandatory title overlap (never pick an artist's unrelated song over exact title)
    if (titleTokens.length > 0) {
      const matched = titleTokens.filter((w) => containsWholeWord(cTitle, w)).length;
      const ratio = matched / titleTokens.length;
      if (ratio === 0) score -= 300;
      else if (ratio < 0.5) score -= 100;
      score += ratio * 65;
    }
    if (cleanTitle.length >= 3 && cTitle.includes(cleanTitle.toLowerCase())) {
      score += 35;
    }

    // 2. Artist verification against both channel/uploader and title
    if (artistTokens.length > 0) {
      const channelFullMatch = artistList.some((a) => {
        const al = a.toLowerCase();
        return al.length >= 2 && (containsWholeWord(cChannel, al) || cChannel.includes(`${al} - topic`));
      });
      const titleArtistHits = artistTokens.filter((w) => containsWholeWord(cTitle, w)).length;
      const channelArtistHits = artistTokens.filter((w) => containsWholeWord(cChannel, w)).length;

      if (channelFullMatch) score += 110;
      else if (channelArtistHits > 0) score += (channelArtistHits / artistTokens.length) * 80;

      if (titleArtistHits > 0) score += (titleArtistHits / artistTokens.length) * 75;

      if (!channelFullMatch && channelArtistHits === 0 && titleArtistHits === 0) {
        score -= 85;
      }
    }

    // 3. Tight duration consistency
    if (expectedSec > 0 && cand.durationSec > 0) {
      const diff = Math.abs(cand.durationSec - expectedSec);
      if (cand.durationSec < 30 && expectedSec > 60) score -= 220;
      else if (cand.durationSec > expectedSec * 1.8 && cand.durationSec > 600) score -= 150;
      else if (diff <= 3) score += 65;
      else if (diff <= 8) score += 35;
      else if (diff <= 15) score += 15;
      else if (diff > 60) score -= 120;
      else if (diff > 25) score -= 60;
    }

    // 4. Penalize alternate versions, covers, remixes, and clips unless requested
    for (const mod of PENALTY_MODIFIERS) {
      if (!queryCombinedLower.includes(mod) && containsPhraseOrWord(cTitle, mod)) {
        score -= 80;
      }
    }
    if (
      !/\b(feat|ft)\b/i.test(queryCombinedLower) &&
      /\b(feat|ft)\./i.test(cTitle)
    ) {
      score -= 45;
    }

    // 5. Prefer studio audio / Topic uploads over music videos (which often add intro dialogue/skits)
    if (
      cChannel.includes('- topic') ||
      cTitle.includes('official audio') ||
      cTitle.includes('full audio') ||
      cTitle.includes('audio song')
    ) {
      score += 30;
    } else if (cTitle.includes('music video') || cTitle.includes('video song')) {
      score -= 12;
    }

    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }

  return best;
}

async function fetchYouTubeSearchCandidates(searchQuery: string): Promise<YouTubeCandidate[]> {
  try {
    const res = await fetch(`https://www.youtube.com/results?search_query=${encodeURIComponent(searchQuery)}`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        Cookie: 'CONSENT=YES+cb; SOCS=CAI',
      },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return [];
    const html = await res.text();
    const match = html.match(/var ytInitialData = (\{.*?\});<\/script>/);
    if (!match) return [];
    const data = JSON.parse(match[1]);
    const contents =
      data.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    const out: YouTubeCandidate[] = [];
    for (const sec of contents) {
      for (const item of sec.itemSectionRenderer?.contents || []) {
        const v = item.videoRenderer;
        if (!v?.videoId) continue;
        out.push({
          id: v.videoId,
          title: v.title?.runs?.map((r: any) => r.text).join('') || '',
          channel: v.ownerText?.runs?.map((r: any) => r.text).join('') || '',
          durationSec: parseDurationLabelSec(v.lengthText?.simpleText),
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

export async function resolveAudioStream(
  title: string,
  artist = '',
  options?: { forceRefresh?: boolean; durationMs?: number }
): Promise<{ streamUrl: string; durationMs: number } | { error: string }> {
  const cacheKey = streamCacheKey(title, artist);
  if (!options?.forceRefresh) {
    const cached = loadStreamCache()[cacheKey];
    if (cached && cached.v === STREAM_CACHE_VERSION && cached.expiresAt > Date.now() + 60_000 && cached.streamUrl) {
      return { streamUrl: cached.streamUrl, durationMs: cached.durationMs };
    }
  }

  const ytdlp = getYtDlpPath();
  if (!ytdlp) {
    return {
      error: 'yt-dlp is not installed. Install it with: brew install yt-dlp',
    };
  }

  const cleanTitle = title.replace(/\s*\(From\s+[^)]+\)/gi, '').trim();
  const baseQuery = artist ? `${artist.trim()} - ${cleanTitle}` : cleanTitle;

  const extractByTarget = async (target: string) => {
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
        target,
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

  const searchFlatViaYtDlp = async (searchExpr: string): Promise<YouTubeCandidate[]> => {
    try {
      const { stdout } = await execFileAsync(
        ytdlp,
        [
          '--flat-playlist',
          '--no-warnings',
          '--print',
          '%(id)s|||%(title)s|||%(channel)s|||%(uploader)s|||%(duration)s',
          searchExpr,
        ],
        { timeout: 12000, maxBuffer: 4 * 1024 * 1024 }
      );
      return stdout
        .trim()
        .split('\n')
        .map((line) => line.split('|||'))
        .filter((parts) => parts.length >= 5 && parts[0])
        .map((parts) => ({
          id: parts[0].trim(),
          title: parts[1]?.trim() || '',
          channel: parts[2]?.trim() || '',
          uploader: parts[3]?.trim() || '',
          durationSec: parseFloat(parts[4] || '0') || 0,
        }));
    } catch {
      return [];
    }
  };

  try {
    let result: { streamUrl: string; durationMs: number } | null = null;

    const audioQuery = artist ? `${cleanTitle} ${artist} official audio` : `${cleanTitle} official audio`;
    const [artistCands, audioCands] = await Promise.all([
      fetchYouTubeSearchCandidates(baseQuery),
      fetchYouTubeSearchCandidates(audioQuery),
    ]);
    const seenIds = new Set<string>();
    let candidates: YouTubeCandidate[] = [];
    for (const c of [...audioCands, ...artistCands]) {
      if (c.id && !seenIds.has(c.id)) {
        seenIds.add(c.id);
        candidates.push(c);
      }
    }
    if (candidates.length === 0) {
      candidates = await searchFlatViaYtDlp(`ytsearch5:${baseQuery}`);
    }

    const best = selectBestYouTubeCandidate(candidates, cleanTitle, artist, options?.durationMs || 0);
    if (best?.id) {
      result = await extractByTarget(`https://www.youtube.com/watch?v=${best.id}`).catch(() => null);
    }

    if (!result) {
      result =
        (await extractByTarget(`ytsearch1:${baseQuery} audio`).catch(() => null)) ||
        (await extractByTarget(`ytsearch1:${cleanTitle} ${artist}`.trim()).catch(() => null));
    }

    if (result) {
      saveStreamCache(cacheKey, {
        streamUrl: result.streamUrl,
        durationMs: result.durationMs,
        expiresAt: computeStreamExpiryMs(result.streamUrl),
        v: STREAM_CACHE_VERSION,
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

/**
 * Returns the kill signal for a CLI-owned process entry if it is orphaned,
 * or null if it belongs to the active worker/caller or is unrelated.
 */
export function shouldKillOrphanedProcess(
  pid: number,
  ppid: number,
  cmd: string,
  excludeWorkerPid?: number,
  extraExcludePids?: number[],
  selfPid = process.pid
): 'SIGKILL' | 'SIGTERM' | null {
  if (!Number.isFinite(pid) || pid <= 0 || pid === selfPid) return null;
  if (typeof excludeWorkerPid === 'number' && excludeWorkerPid > 0 && pid === excludeWorkerPid) {
    return null;
  }
  if (extraExcludePids && extraExcludePids.includes(pid)) {
    return null;
  }

  const isWorker = cmd.includes('standalone-worker.ts');
  const isCliFfplay = cmd.includes('ffplay') && cmd.includes('loudnorm=I=-14:TP=-1.5:LRA=11');
  const isMediaBridge = cmd.includes('spotify-cli-media');

  // Never kill an active worker's own MediaBridge helper child process
  if (typeof excludeWorkerPid === 'number' && excludeWorkerPid > 0 && ppid === excludeWorkerPid && isMediaBridge) {
    return null;
  }

  if (isCliFfplay) return 'SIGKILL';
  if (isWorker || isMediaBridge) return 'SIGTERM';
  return null;
}

/**
 * Terminates any stray standalone-worker or orphaned CLI ffplay processes
 * so two tracks can never play simultaneously in total headless mode.
 */
export function killOrphanedStandalonePlayers(excludeWorkerPid?: number, extraExcludePids?: number[]): number {
  let killed = 0;
  try {
    const out = execSync('ps -ax -o pid=,ppid=,command=', { encoding: 'utf8' });
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^(\d+)\s+(\d+)\s+(.*)$/);
      if (!match) continue;
      const pid = parseInt(match[1], 10);
      const ppid = parseInt(match[2], 10);
      const signal = shouldKillOrphanedProcess(pid, ppid, match[3], excludeWorkerPid, extraExcludePids);
      if (signal) {
        try {
          process.kill(pid, 'SIGCONT');
        } catch {}
        try {
          process.kill(pid, signal);
          killed++;
        } catch {}
      }
    }
  } catch {}
  return killed;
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

  // Clear any unresponsive/stale workers or stray ffplay children before spawning a fresh worker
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

  if (!streamUrl) {
    const resolved = await resolveAudioStream(track.name, track.artist, { durationMs: track.durationMs });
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
