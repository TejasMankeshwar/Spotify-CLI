import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile, execSync } from 'node:child_process';
import { promisify } from 'node:util';
import { getConfigDir } from './daemon.ts';
import { loadConfig, saveConfig } from '../config.ts';

const execFileAsync = promisify(execFile);

export interface StandaloneTrackMeta {
  id: string;
  name: string;
  artist: string;
  album: string;
  durationMs: number;
  streamDurationMs?: number;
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

interface CachedStream {
  streamUrl: string;
  durationMs: number;
  expiresAt: number;
  v?: number;
}

const STREAM_CACHE_VERSION = 5;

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
  'lyrical',
  'lyric video',
  'official video',
  'official music video',
  'full video',
  'dubbed',
  'telugu version',
  'tamil version',
  'kannada version',
  'malayalam version',
];

function getStandaloneDirPath(): string {
  const dir = path.join(getConfigDir(), 'standalone');
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  } catch {}
  return dir;
}

function getStreamCacheFile(): string {
  return path.join(getStandaloneDirPath(), 'stream_cache.json');
}

function findBinary(name: string, extraCandidates: string[]): string | null {
  for (const p of extraCandidates) {
    if (fs.existsSync(p)) return p;
  }
  try {
    const out = execSync(`which ${name} 2>/dev/null`, { encoding: 'utf8' }).trim();
    if (out && fs.existsSync(out)) return out;
  } catch {}
  return null;
}

export function getFfplayPath(): string | null {
  return findBinary('ffplay', ['/opt/homebrew/bin/ffplay', '/usr/local/bin/ffplay', '/usr/bin/ffplay']);
}

export function getFfmpegPath(): string | null {
  const ffplay = getFfplayPath();
  const candidates = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'];
  if (ffplay) {
    candidates.unshift(path.join(path.dirname(ffplay), 'ffmpeg'));
  }
  return findBinary('ffmpeg', candidates);
}

export function getYtDlpPath(): string | null {
  // Prefer native/pip binaries over PyInstaller single-file yt-dlp_macos to avoid 1.2s unpack latency
  return findBinary('yt-dlp', [
    '/opt/homebrew/bin/yt-dlp',
    '/usr/local/bin/yt-dlp',
    '/opt/anaconda3/bin/yt-dlp',
    path.join(os.homedir(), '.config', 'spotify-cli', 'bin', 'yt-dlp'),
  ]);
}

export function formatStandaloneTime(seconds: number): string {
  const totalSecs = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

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
  if (queueLength <= 0 || queueLength === 1) return 0;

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
  hadStreamError: boolean,
  streamDurationMs?: number
): boolean {
  if (code !== 0) return false;
  const effectiveDurationMs =
    streamDurationMs && streamDurationMs > 15_000
      ? durationMs > 15_000
        ? Math.min(durationMs, streamDurationMs)
        : streamDurationMs
      : durationMs;
  if (effectiveDurationMs > 15_000) {
    const toleranceMs = hadStreamError ? 2_000 : 4_000;
    return exitedAtMs >= effectiveDurationMs - toleranceMs;
  }
  return !hadStreamError;
}

/**
 * Parses the latest playback timestamp in seconds from `ffplay -stats` stderr output.
 * Ignores `nan` warm-up lines and clamps pre-zero startup `-0.01` values to `0`.
 */
export function parseFfplayClockSec(chunk: string): number | null {
  const regex = /(?:^|[\r\n])\s*(-?\d+(?:\.\d+)?)\s+(?:M-A|A-V):[^\r\n]*\bfd=/g;
  let lastMatch: number | null = null;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(chunk)) !== null) {
    const val = parseFloat(m[1]);
    if (Number.isFinite(val)) {
      lastMatch = Math.max(0, val);
    }
  }
  return lastMatch;
}

function buildReconnectArgs(streamUrl: string): string[] {
  if (!/^https?:\/\//i.test(streamUrl)) return [];
  return [
    '-reconnect',
    '1',
    '-reconnect_streamed',
    '1',
    '-reconnect_on_network_error',
    '1',
    '-reconnect_on_http_error',
    '4xx,5xx',
    '-reconnect_delay_max',
    '3',
  ];
}

export function buildFfmpegDecoderArgs(streamUrl: string, posSec: number, volumePct: number): string[] {
  const audioFilter = `loudnorm=I=-14:TP=-1.5:LRA=11,volume=${toPerceptualGain(volumePct)}`;
  const args: string[] = ['-hide_banner', '-loglevel', 'error', ...buildReconnectArgs(streamUrl)];
  if (posSec > 0) {
    args.push('-ss', posSec.toString());
  }
  args.push('-i', streamUrl, '-vn', '-af', audioFilter, '-f', 'wav', 'pipe:1');
  return args;
}

export function buildFfplayPipeArgs(): string[] {
  return ['-nodisp', '-autoexit', '-stats', '-loglevel', 'error', '-window_title', 'spotify-cli-player', '-i', 'pipe:0'];
}

export function buildFfplayArgs(streamUrl: string, posSec: number, volumePct: number): string[] {
  const audioFilter = `loudnorm=I=-14:TP=-1.5:LRA=11,volume=${toPerceptualGain(volumePct)}`;
  const args: string[] = [
    ...buildReconnectArgs(streamUrl),
    '-nodisp',
    '-autoexit',
    '-stats',
    '-loglevel',
    'error',
    '-window_title',
    'spotify-cli-player',
    '-af',
    audioFilter,
  ];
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

function containsPhraseOrWord(haystack: string, phrase: string): boolean {
  if (phrase.includes(' ')) {
    return haystack.includes(phrase);
  }
  return containsWholeWord(haystack, phrase);
}

function normalizePhoneticWord(word: string): string {
  return word.length >= 4
    ? word.replace(/aa+/g, 'a').replace(/ee+/g, 'i').replace(/oo+/g, 'u')
    : word;
}

function matchesTitleToken(cTitle: string, cTitleWords: string[], token: string): boolean {
  if (containsWholeWord(cTitle, token)) return true;
  if (token.length < 4) return false;
  const normTok = normalizePhoneticWord(token);
  return cTitleWords.some((cw) => cw.length >= 4 && normalizePhoneticWord(cw) === normTok);
}

export function selectBestYouTubeCandidate(
  candidates: YouTubeCandidate[],
  title: string,
  artist = '',
  expectedDurationMs = 0
): YouTubeCandidate | null {
  if (candidates.length === 0) return null;

  const cleanTitle = title.replace(/\s*\(From\s+[^)]+\)/gi, '').trim();
  const primaryPart = cleanTitle.replace(/\s*[\(\[][^\)\]]*[\)\]]\s*/g, ' ').trim();
  const primaryTokens = tokenizeWords(primaryPart);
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
    const cTitleWords = tokenizeWords(cTitle);
    const cChannel = `${cand.channel || ''} ${cand.uploader || ''}`.toLowerCase();
    let score = 0;

    if (titleTokens.length > 0) {
      const matched = titleTokens.filter((w) => matchesTitleToken(cTitle, cTitleWords, w)).length;
      const ratio = matched / titleTokens.length;
      if (ratio === 0) score -= 300;
      else if (ratio < 0.5) score -= 100;
      score += ratio * 65;
    }

    // Require primary song title (before parenthetical subtitles) so dubbed/alternate tracks
    // sharing only a subtitle (e.g. "Stand By Me (O' Praanamaa)") cannot win over the true song.
    if (primaryTokens.length > 0 && primaryTokens.length < titleTokens.length) {
      const primaryMatched = primaryTokens.filter((w) => matchesTitleToken(cTitle, cTitleWords, w)).length;
      const primaryRatio = primaryMatched / primaryTokens.length;
      if (primaryMatched === 0) score -= 450;
      else if (primaryRatio < 0.5) score -= 180;
      else if (primaryRatio === 1) score += 55;
    }

    if (cleanTitle.length >= 3 && cTitle.includes(cleanTitle.toLowerCase())) {
      score += 35;
    }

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

    if (expectedSec > 0 && cand.durationSec > 0) {
      const diff = Math.abs(cand.durationSec - expectedSec);
      if (cand.durationSec < 30 && expectedSec > 60) score -= 220;
      else if (cand.durationSec > expectedSec * 1.8 && cand.durationSec > 600) score -= 150;
      else if (diff <= 2) score += 90;
      else if (diff <= 4) score += 55;
      else if (diff <= 8) score += 15;
      else if (diff <= 20) score -= 45;
      else if (diff > 60) score -= 140;
      else score -= 100;
    }

    for (const mod of PENALTY_MODIFIERS) {
      if (!queryCombinedLower.includes(mod) && containsPhraseOrWord(cTitle, mod)) {
        score -= 80;
      }
    }
    if (!/\b(feat|ft)\b/i.test(queryCombinedLower) && /\b(feat|ft)\./i.test(cTitle)) {
      score -= 45;
    }

    if (
      cChannel.includes('- topic') ||
      cTitle.includes('official audio') ||
      cTitle.includes('full audio') ||
      cTitle.includes('audio song')
    ) {
      score += 55;
    } else if (cTitle.includes('music video') || cTitle.includes('video song')) {
      score -= 40;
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
    return { error: 'yt-dlp is not installed. Install it with: brew install yt-dlp' };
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
    const primaryTitle = cleanTitle.replace(/\s*[\(\[][^\)\]]*[\)\]]\s*/g, ' ').trim();
    const artistNames = artist
      .split(',')
      .map((a) => a.trim())
      .filter(Boolean);
    const primaryArtists = artistNames.slice(0, 2).join(' ');
    const audioQuery = primaryArtists ? `${cleanTitle} ${primaryArtists} official audio` : `${cleanTitle} official audio`;
    const searches: Promise<YouTubeCandidate[]>[] = [
      fetchYouTubeSearchCandidates(baseQuery),
      fetchYouTubeSearchCandidates(audioQuery),
    ];
    if (artistNames.length > 1 && primaryTitle) {
      searches.push(fetchYouTubeSearchCandidates(`${primaryTitle} ${artistNames[1]} audio`));
    }
    const searchBatches = await Promise.all(searches);

    const seenIds = new Set<string>();
    let candidates: YouTubeCandidate[] = [];
    for (const batch of searchBatches) {
      for (const c of batch) {
        if (c.id && !seenIds.has(c.id)) {
          seenIds.add(c.id);
          candidates.push(c);
        }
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
