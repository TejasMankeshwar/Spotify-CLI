import type { LyricsResult, LyricLine } from './types.ts';
import { transliterateLyrics, containsIndic, containsUrdu } from './transliterate.ts';

const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

export function cleanTrackTitle(title: string): string {
  return title
    .replace(/\s*\(From\s+["']?[^)"']+["']?\)/gi, '')
    .replace(/\s*\(feat\.[^)]+\)/gi, '')
    .replace(/\s*\[feat\.[^\]]+\]/gi, '')
    .replace(/\s*-\s*Remaster(ed)?(\s*\d+)?/gi, '')
    .replace(/\s*-\s*Deluxe(\s*Edition)?/gi, '')
    .replace(/\s*-\s*Bonus\s*Track/gi, '')
    .replace(/\s*\(with\s+[^)]+\)/gi, '')
    .replace(/\s*\(Remaster(ed)?\)/gi, '')
    .replace(/\s*-\s*Single/gi, '')
    .replace(/\s*-\s*Original\s*Motion\s*Picture\s*Soundtrack/gi, '')
    .replace(/\s*\(Original\s*Motion\s*Picture\s*Soundtrack\)/gi, '')
    .trim();
}

export function cleanArtistName(artist: string): string {
  // Take primary artist before comma, slash, or feat
  return artist.split(',')[0].split('/')[0].split(' feat.')[0].trim();
}

// 1. LRCLIB (Open synced and plain lyrics database)
function parseSyncedLrc(rawLrc: string): LyricLine[] {
  const lines: LyricLine[] = [];
  const timeRegex = /^\[(\d{2}):(\d{2})\.(\d{2,3})\](.*)$/;

  for (const line of rawLrc.split('\n')) {
    const match = line.match(timeRegex);
    if (match) {
      const mins = parseInt(match[1], 10);
      const secs = parseInt(match[2], 10);
      const text = match[4].trim();
      lines.push({
        timeSec: mins * 60 + secs,
        timeFormatted: `${match[1]}:${match[2]}`,
        text,
      });
    }
  }

  return lines;
}

function isRomanScriptLyrics(text: string): boolean {
  return /[a-zA-Z]/.test(text) && !containsUrdu(text) && !containsIndic(text);
}

async function findLrclibRomanMatch(
  track: string,
  artist: string,
  expectedDuration?: number,
  requireSynced = false
): Promise<any | null> {
  try {
    const params = new URLSearchParams({
      track_name: track,
      artist_name: artist,
    });
    const res = await fetch(`https://lrclib.net/api/search?${params.toString()}`, {
      headers: {
        'User-Agent': 'Spotify-CLI (https://github.com/developer/spotify-cli)',
      },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;

    const list: any[] = await res.json();
    if (!Array.isArray(list)) return null;

    for (const item of list) {
      if (
        typeof expectedDuration === 'number' &&
        typeof item.duration === 'number' &&
        Math.abs(item.duration - expectedDuration) > 4
      ) {
        continue;
      }
      if (item.syncedLyrics && isRomanScriptLyrics(item.syncedLyrics)) {
        return item;
      }
    }

    if (!requireSynced) {
      for (const item of list) {
        if (
          typeof expectedDuration === 'number' &&
          typeof item.duration === 'number' &&
          Math.abs(item.duration - expectedDuration) > 4
        ) {
          continue;
        }
        if (item.plainLyrics && isRomanScriptLyrics(item.plainLyrics)) {
          return item;
        }
      }
    }

    return null;
  } catch {
    return null;
  }
}

async function tryLrclib(track: string, artist: string): Promise<LyricsResult | null> {
  try {
    const params = new URLSearchParams({
      track_name: track,
      artist_name: artist,
    });

    const res = await fetch(`https://lrclib.net/api/get?${params.toString()}`, {
      headers: {
        'User-Agent': 'Spotify-CLI (https://github.com/developer/spotify-cli)',
      },
      signal: AbortSignal.timeout(3500),
    });

    if (!res.ok) return null;

    let data: any = await res.json();
    const rawText = data.syncedLyrics || data.plainLyrics || '';

    // If LRCLIB's top match is in Urdu or Indic script, check if a human-authored
    // Roman-script version exists in LRCLIB search with matching duration.
    if (rawText && (containsUrdu(rawText) || containsIndic(rawText))) {
      const romanMatch = await findLrclibRomanMatch(
        track,
        artist,
        data.duration,
        Boolean(data.syncedLyrics)
      );
      if (romanMatch) {
        data = romanMatch;
      }
    }

    const lines: LyricLine[] = [];

    if (data.syncedLyrics) {
      lines.push(...parseSyncedLrc(data.syncedLyrics));

      return {
        trackName: data.trackName || track,
        artistName: data.artistName || artist,
        synced: true,
        lines,
      };
    } else if (data.plainLyrics) {
      const rawLines = data.plainLyrics.split('\n');
      for (const line of rawLines) {
        lines.push({
          timeSec: 0,
          timeFormatted: '--:--',
          text: line,
        });
      }

      return {
        trackName: data.trackName || track,
        artistName: data.artistName || artist,
        synced: false,
        lines,
      };
    }

    return null;
  } catch {
    return null;
  }
}

// 2. NetEase Cloud Music (High quality synced timestamped lyrics for global catalog)
async function tryNetEase(track: string, artist: string): Promise<LyricsResult | null> {
  try {
    const q = encodeURIComponent(`${track} ${artist}`.trim());
    const sRes = await fetch(`https://music.163.com/api/search/get?s=${q}&type=1&limit=3`, {
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(3500),
    });
    if (!sRes.ok) return null;
    const sData: any = await sRes.json();
    const song = sData.result?.songs?.[0];
    if (!song?.id) return null;

    const lRes = await fetch(`https://music.163.com/api/song/lyric?id=${song.id}&lv=1&kv=1&tv=-1`, {
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(3500),
    });
    if (!lRes.ok) return null;
    const lData: any = await lRes.json();
    const rawLrc = lData.lrc?.lyric;
    if (!rawLrc) return null;

    const rawLines = rawLrc.split('\n');
    const timeRegex = /^\[(\d{2}):(\d{2})\.(\d{2,3})\](.*)$/;
    const lines: LyricLine[] = [];

    for (const line of rawLines) {
      const match = line.match(timeRegex);
      if (match) {
        const mins = parseInt(match[1], 10);
        const secs = parseInt(match[2], 10);
        const text = match[4].trim();
        // Skip metadata header lines like 作词 / 制作人
        if (text && !text.startsWith('作词') && !text.startsWith('作曲') && !text.startsWith('制作人')) {
          lines.push({
            timeSec: mins * 60 + secs,
            timeFormatted: `${match[1]}:${match[2]}`,
            text,
          });
        }
      }
    }

    if (lines.length === 0) return null;

    return {
      trackName: song.name || track,
      artistName: song.artists?.[0]?.name || artist,
      synced: true,
      lines,
    };
  } catch {
    return null;
  }
}

function extractGeniusContainers(html: string): string[] {
  const searchStr = 'data-lyrics-container="true"';
  const results: string[] = [];
  let pos = 0;

  while (true) {
    const startIdx = html.indexOf(searchStr, pos);
    if (startIdx === -1) break;

    const openCloseIdx = html.indexOf('>', startIdx);
    if (openCloseIdx === -1) break;

    let depth = 1;
    let i = openCloseIdx + 1;
    const contentStart = openCloseIdx + 1;

    while (i < html.length && depth > 0) {
      if (html.slice(i, i + 4).toLowerCase() === '<div') {
        depth++;
        i += 4;
      } else if (html.slice(i, i + 6).toLowerCase() === '</div>') {
        depth--;
        if (depth === 0) {
          results.push(html.slice(contentStart, i));
          pos = i + 6;
          break;
        }
        i += 6;
      } else {
        i++;
      }
    }
    if (depth > 0) break;
  }

  // Fallback for older Genius layout
  if (results.length === 0) {
    const oldMatch = html.match(/class="lyrics"[^>]*>([\s\S]*?)<\/div>/);
    if (oldMatch) results.push(oldMatch[1]);
  }

  return results;
}

// 3. Genius (World's largest lyrics catalog: Bollywood, Indian, indie, regional, international)
async function tryGenius(track: string, artist: string): Promise<LyricsResult | null> {
  try {
    const q = encodeURIComponent(`${track} ${artist}`.trim());
    const res = await fetch(`https://genius.com/api/search/multi?q=${q}`, {
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const d: any = await res.json();
    const hits = d.response?.sections?.flatMap((s: any) => s.hits) || [];
    const songHit = hits.find((h: any) => h.type === 'song')?.result;
    if (!songHit?.path) return null;

    const pageRes = await fetch(`https://genius.com${songHit.path}`, {
      headers: { 'User-Agent': BROWSER_UA },
      signal: AbortSignal.timeout(4000),
    });
    if (!pageRes.ok) return null;
    const html = await pageRes.text();

    const containers = extractGeniusContainers(html);
    if (containers.length === 0) return null;

    const allLines: LyricLine[] = [];

    for (const c of containers) {
      const clean = c
        .replace(/<div data-exclude-from-selection="true"[\s\S]*?<\/div>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&#x27;/g, '\x27')
        .replace(/&#39;/g, '\x27')
        .replace(/&quot;/g, '"')
        .replace(/&amp;/g, '&')
        .replace(/&nbsp;/g, ' ');

      const rawLines = clean.split('\n');
      for (const rawLine of rawLines) {
        const line = rawLine
          .replace(/^\s*\d+\s+Contributors.*$/i, '')
          .replace(/\d+Embed$/i, '')
          .replace(/^.*?Lyrics\s*(?=\[|$)/i, '')
          .trim();

        if (
          line.length > 0 &&
          !line.includes('ContributorsTranslations') &&
          !line.toLowerCase().endsWith('lyrics')
        ) {
          allLines.push({
            timeSec: 0,
            timeFormatted: '--:--',
            text: line,
          });
        }
      }
    }

    if (allLines.length === 0) return null;

    return {
      trackName: songHit.title || track,
      artistName: songHit.primary_artist?.name || artist,
      synced: false,
      lines: allLines,
    };
  } catch {
    return null;
  }
}

// 4. lyrics.ovh (Fallback plain lyrics provider)
async function tryLyricsOvh(track: string, artist: string): Promise<LyricsResult | null> {
  try {
    const encArtist = encodeURIComponent(artist);
    const encTrack = encodeURIComponent(track);
    const res = await fetch(`https://api.lyrics.ovh/v1/${encArtist}/${encTrack}`, {
      signal: AbortSignal.timeout(3500),
    });

    if (!res.ok) return null;

    const data: any = await res.json();
    if (!data.lyrics) return null;

    const rawLines = data.lyrics.split('\n');
    const lines: LyricLine[] = rawLines.map((line: string) => ({
      timeSec: 0,
      timeFormatted: '--:--',
      text: line,
    }));

    return {
      trackName: track,
      artistName: artist,
      synced: false,
      lines,
    };
  } catch {
    return null;
  }
}

const LYRICS_CACHE_MAX = 100;
const lyricsMemoryCache = new Map<string, LyricsResult | null>();

function lyricsCacheKey(trackName: string, artistName: string): string {
  return `${trackName.toLowerCase().trim()}::${artistName.toLowerCase().trim()}`;
}

async function fetchRawLyrics(trackName: string, artistName: string): Promise<LyricsResult | null> {
  const cleanTrack = cleanTrackTitle(trackName);
  const cleanArtist = cleanArtistName(artistName);
  const hasCleanedVariant = cleanTrack !== trackName || cleanArtist !== artistName;

  // Strategy 1: Check LRCLIB (clean + raw in parallel when different) for synced time-coded lyrics
  const lrclibResults = await Promise.all([
    tryLrclib(cleanTrack, cleanArtist),
    hasCleanedVariant ? tryLrclib(trackName, artistName) : Promise.resolve(null),
  ]);
  const lrclibSynced = lrclibResults.find((r) => r && r.synced && r.lines.length > 0);
  if (lrclibSynced) return lrclibSynced;
  const lrclibPlain = lrclibResults.find((r) => r && r.lines.length > 0) || null;

  // Strategy 2 & 3: Query NetEase (synced) and Genius (rich catalog fallback) in parallel
  const [netEaseClean, netEaseRaw, geniusCleanArtist, geniusCleanTitle] = await Promise.all([
    tryNetEase(cleanTrack, cleanArtist),
    hasCleanedVariant ? tryNetEase(trackName, artistName) : Promise.resolve(null),
    tryGenius(cleanTrack, cleanArtist),
    tryGenius(cleanTrack, ''),
  ]);

  const netEase =
    (netEaseClean && netEaseClean.synced && netEaseClean.lines.length > 0 ? netEaseClean : null) ||
    (netEaseRaw && netEaseRaw.synced && netEaseRaw.lines.length > 0 ? netEaseRaw : null);
  if (netEase) return netEase;

  const genius =
    (geniusCleanArtist && geniusCleanArtist.lines.length > 0 ? geniusCleanArtist : null) ||
    (geniusCleanTitle && geniusCleanTitle.lines.length > 0 ? geniusCleanTitle : null) ||
    (hasCleanedVariant ? await tryGenius(trackName, artistName) : null);
  if (genius && genius.lines.length > 0) return genius;

  // Strategy 4: Fallback to LRCLIB plain lyrics if found earlier
  if (lrclibPlain) return lrclibPlain;

  // Strategy 5: Fallback to lyrics.ovh
  const [ovhClean, ovhRaw] = await Promise.all([
    tryLyricsOvh(cleanTrack, cleanArtist),
    hasCleanedVariant ? tryLyricsOvh(trackName, artistName) : Promise.resolve(null),
  ]);
  const ovh = (ovhClean && ovhClean.lines.length > 0 ? ovhClean : null) || (ovhRaw && ovhRaw.lines.length > 0 ? ovhRaw : null);
  if (ovh) return ovh;

  return null;
}

export async function fetchLyrics(trackName: string, artistName: string): Promise<LyricsResult | null> {
  const key = lyricsCacheKey(trackName, artistName);
  if (lyricsMemoryCache.has(key)) {
    return lyricsMemoryCache.get(key) ?? null;
  }

  const raw = await fetchRawLyrics(trackName, artistName);
  const result = raw ? transliterateLyrics(raw) : null;

  if (lyricsMemoryCache.size >= LYRICS_CACHE_MAX) {
    const oldestKey = lyricsMemoryCache.keys().next().value;
    if (oldestKey !== undefined) lyricsMemoryCache.delete(oldestKey);
  }
  lyricsMemoryCache.set(key, result);
  return result;
}

export type LyricsMode = 'full' | 'dynamic';

export function parseLyricsMode(input?: string): LyricsMode {
  const trimmed = input?.trim().toLowerCase() || '';
  if (
    trimmed === '-d' ||
    trimmed === '--dynamic' ||
    trimmed === 'dynamic' ||
    trimmed === '-l' ||
    trimmed === '--live' ||
    trimmed.startsWith('-d ') ||
    trimmed.startsWith('--dynamic ')
  ) {
    return 'dynamic';
  }
  // Default to full lyrics when running 'lyrics', 'lyrics -f', etc.
  return 'full';
}
