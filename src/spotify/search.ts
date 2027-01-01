import { loadConfig, saveConfig, loadTrackCache, saveTrackCacheItem, findInTrackCache } from '../config.ts';
import { getValidUserToken } from './oauth.ts';

export interface SearchResultItem {
  id: string;
  name: string;
  artist: string;
  album: string;
  durationMs: number;
  durationFormatted: string;
  uri: string;
  previewUrl?: string;
  source: 'spotify' | 'deezer' | 'itunes';
  isrc?: string;
}

let cachedSpotifyToken: { token: string; expiresAt: number } | null = null;

export async function getSpotifyApiToken(clientId?: string, clientSecret?: string): Promise<string | null> {
  const config = loadConfig();
  const cId = clientId || config.spotifyClientId || process.env.SPOTIFY_CLIENT_ID;
  const cSec = clientSecret || config.spotifyClientSecret || process.env.SPOTIFY_CLIENT_SECRET;

  if (!cId || !cSec) {
    return null;
  }

  const now = Date.now();
  if (cachedSpotifyToken && cachedSpotifyToken.expiresAt > now + 60000) {
    return cachedSpotifyToken.token;
  }

  try {
    const creds = Buffer.from(`${cId}:${cSec}`).toString('base64');
    const res = await fetch('https://accounts.spotify.com/api/token', {
      method: 'POST',
      headers: {
        'Authorization': `Basic ${creds}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'grant_type=client_credentials',
      signal: AbortSignal.timeout(4000),
    });

    if (!res.ok) {
      return null;
    }

    const data: any = await res.json();
    if (data.access_token) {
      cachedSpotifyToken = {
        token: data.access_token,
        expiresAt: now + (data.expires_in || 3600) * 1000,
      };
      return data.access_token;
    }
    return null;
  } catch {
    return null;
  }
}

export function formatTime(seconds: number): string {
  const totalSecs = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(totalSecs / 60);
  const secs = totalSecs % 60;
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

// 1. Official Spotify Web API Search (Works with User OAuth or Developer Client ID/Secret)
async function searchSpotifyApi(query: string, limit = 8): Promise<SearchResultItem[]> {
  const token = (await getSpotifyApiToken()) || (await getValidUserToken());
  if (!token) return [];

  try {
    const params = new URLSearchParams({
      q: query,
      type: 'track',
      limit: limit.toString(),
    });

    const res = await fetch(`https://api.spotify.com/v1/search?${params.toString()}`, {
      headers: {
        'Authorization': `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(4000),
    });

    if (!res.ok) return [];

    const data: any = await res.json();
    const tracks = data.tracks?.items || [];

    return tracks.map((t: any) => ({
      id: t.id,
      name: t.name,
      artist: t.artists?.map((a: any) => a.name).join(', ') || 'Unknown Artist',
      album: t.album?.name || 'Unknown Album',
      durationMs: t.duration_ms,
      durationFormatted: formatTime((t.duration_ms || 0) / 1000),
      uri: t.uri || `spotify:track:${t.id}`,
      previewUrl: t.preview_url || undefined,
      source: 'spotify' as const,
    }));
  } catch {
    return [];
  }
}

// 2. Free Open Deezer Catalog Search (Zero credentials, fast, 30s previews + ISRC)
async function searchDeezerApi(query: string, limit = 8): Promise<SearchResultItem[]> {
  try {
    const res = await fetch(`https://api.deezer.com/search?q=${encodeURIComponent(query)}&limit=${limit}`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return [];

    const data: any = await res.json();
    const items = data.data || [];
    const cache = loadTrackCache();

    return items.map((t: any) => {
      const cachedUri = findInTrackCache(t.title) || findInTrackCache(`${t.title} ${t.artist?.name || ''}`) || (t.isrc ? findInTrackCache(t.isrc) : '') || '';

      return {
        id: t.id ? t.id.toString() : t.title,
        name: t.title,
        artist: t.artist?.name || 'Unknown Artist',
        album: t.album?.title || 'Single',
        durationMs: (t.duration || 0) * 1000,
        durationFormatted: formatTime(t.duration || 0),
        uri: cachedUri,
        previewUrl: t.preview,
        source: 'deezer' as const,
        isrc: t.isrc,
      };
    });
  } catch {
    return [];
  }
}

// 3. Free Open iTunes Catalog Search (Zero credentials, high quality previews)
async function searchItunesApi(query: string, limit = 8, country?: string): Promise<SearchResultItem[]> {
  try {
    const params = new URLSearchParams({
      term: query,
      entity: 'song',
      limit: limit.toString(),
      ...(country ? { country } : {}),
    });

    const res = await fetch(`https://itunes.apple.com/search?${params.toString()}`, {
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return [];

    const data: any = await res.json();
    const results = data.results || [];
    const cache = loadTrackCache();

    return results.map((item: any) => {
      const cachedUri = findInTrackCache(item.trackName || '') || findInTrackCache(`${item.trackName || ''} ${item.artistName || ''}`) || '';

      return {
        id: item.trackId ? item.trackId.toString() : item.trackName,
        name: item.trackName || 'Unknown Title',
        artist: item.artistName || 'Unknown Artist',
        album: item.collectionName || 'Single',
        durationMs: item.trackTimeMillis || 0,
        durationFormatted: formatTime((item.trackTimeMillis || 0) / 1000),
        uri: cachedUri,
        previewUrl: item.previewUrl,
        source: 'itunes' as const,
      };
    });
  } catch {
    return [];
  }
}

// Open resolver via Genius metadata (0 credentials, fast, 100% free)
async function resolveViaGenius(query: string): Promise<string | null> {
  try {
    const sRes = await fetch(`https://genius.com/api/search/multi?q=${encodeURIComponent(query)}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(3000),
    });
    if (!sRes.ok) return null;
    const sData: any = await sRes.json();
    const hit = sData.response?.sections?.flatMap((s: any) => s.hits)?.find((h: any) => h.type === 'song')?.result;
    if (!hit?.id) return null;

    const songRes = await fetch(`https://genius.com/api/songs/${hit.id}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(3000),
    });
    if (!songRes.ok) return null;
    const songData: any = await songRes.json();
    const song = songData.response?.song;
    if (!song) return null;

    // Check media array
    const spMedia = song.media?.find((m: any) => m.provider === 'spotify');
    if (spMedia?.url) {
      const match = spMedia.url.match(/spotify\.com\/track\/([a-zA-Z0-9]+)/);
      if (match) return `spotify:track:${match[1]}`;
    }

    // Check spotify_uuid
    if (song.spotify_uuid) {
      return `spotify:track:${song.spotify_uuid}`;
    }

    // Check full serialized JSON string for any spotify track pattern
    const str = JSON.stringify(song);
    const m = str.match(/spotify:track:([a-zA-Z0-9]+)/) || str.match(/spotify\.com\/track\/([a-zA-Z0-9]+)/);
    if (m) return `spotify:track:${m[1]}`;

    return null;
  } catch {
    return null;
  }
}

async function getTrackUriFromAlbum(albumId: string): Promise<string> {
  try {
    const res = await fetch(`https://open.spotify.com/embed/album/${albumId}`, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      const text = await res.text();
      const match = text.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
      if (match) {
        const d = JSON.parse(match[1]);
        const trackUri = d.props?.pageProps?.state?.data?.entity?.trackList?.[0]?.uri;
        if (trackUri && trackUri.startsWith('spotify:track:')) {
          return trackUri;
        }
      }
    }
  } catch {}
  return `spotify:album:${albumId}`;
}

// Universal Spotify Track URI Resolver (Fast cache + Genius + MusicBrainz/ISRC + Spotify API)
export async function resolveSpotifyUri(title: string, artist = '', isrc?: string): Promise<string | null> {
  const normTitle = title.toLowerCase().trim();
  const normFull = `${normTitle} ${artist.toLowerCase().trim()}`.trim();

  // 1. Check persistent local cache first (0ms)
  const cached = findInTrackCache(normTitle) || findInTrackCache(normFull) || (isrc ? findInTrackCache(isrc) : null);
  if (cached) return cached;

  // 2. Try official Spotify API if configured or authenticated
  try {
    const token = (await getSpotifyApiToken()) || (await getValidUserToken());
    if (token) {
      const q = isrc ? `isrc:${isrc}` : `track:${title} artist:${artist}`;
      const res = await fetch(`https://api.spotify.com/v1/search?q=${encodeURIComponent(q)}&type=track&limit=1`, {
        headers: { 'Authorization': `Bearer ${token}` },
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const data: any = await res.json();
        const first = data.tracks?.items?.[0];
        if (first?.uri) {
          saveTrackCacheItem(normTitle, first.uri);
          saveTrackCacheItem(normFull, first.uri);
          return first.uri;
        }
      }
    }
  } catch {}

  // 3. Try open Genius metadata resolver (fast, free, comprehensive)
  try {
    const geniusUri = (await resolveViaGenius(normFull)) || (await resolveViaGenius(normTitle));
    if (geniusUri) {
      saveTrackCacheItem(normTitle, geniusUri);
      saveTrackCacheItem(normFull, geniusUri);
      if (isrc) saveTrackCacheItem(isrc.toLowerCase(), geniusUri);
      return geniusUri;
    }
  } catch {}

  // 4. Try MusicBrainz by ISRC (100% free open catalog with release album/track discovery)
  if (isrc) {
    try {
      const mbRes = await fetch(`https://musicbrainz.org/ws/2/recording?query=isrc:${encodeURIComponent(isrc)}&limit=3&fmt=json`, {
        headers: { 'User-Agent': 'SpotifyTerminalCLI/1.0.0 (https://github.com/developer/spotify-cli)' },
        signal: AbortSignal.timeout(3500),
      });
      if (mbRes.ok) {
        const mbData: any = await mbRes.json();
        const recordings = mbData.recordings || [];
        for (const rec of recordings) {
          if (rec.releases) {
            for (const rel of rec.releases) {
              if (rel.id) {
                const relRes = await fetch(`https://musicbrainz.org/ws/2/release/${rel.id}?inc=url-rels&fmt=json`, {
                  headers: { 'User-Agent': 'SpotifyTerminalCLI/1.0.0 (https://github.com/developer/spotify-cli)' },
                  signal: AbortSignal.timeout(3500),
                });
                if (relRes.ok) {
                  const relData: any = await relRes.json();
                  for (const r of (relData.relations || [])) {
                    const u = r.url?.resource || '';
                    const tm = u.match(/spotify\.com\/track\/([a-zA-Z0-9]+)/);
                    if (tm) {
                      const uri = `spotify:track:${tm[1]}`;
                      saveTrackCacheItem(normTitle, uri);
                      saveTrackCacheItem(normFull, uri);
                      saveTrackCacheItem(isrc.toLowerCase(), uri);
                      return uri;
                    }
                    const am = u.match(/spotify\.com\/album\/([a-zA-Z0-9]+)/);
                    if (am) {
                      const uri = await getTrackUriFromAlbum(am[1]);
                      saveTrackCacheItem(normTitle, uri);
                      saveTrackCacheItem(normFull, uri);
                      saveTrackCacheItem(isrc.toLowerCase(), uri);
                      return uri;
                    }
                  }
                }
              }
            }
          }
        }
      }
    } catch {}
  }

  // 5. Try MusicBrainz recording query by title & artist
  try {
    const mbQ = artist ? `recording:${title} AND artist:${artist}` : `recording:${title}`;
    const mbRes = await fetch(`https://musicbrainz.org/ws/2/recording?query=${encodeURIComponent(mbQ)}&limit=3&fmt=json`, {
      headers: { 'User-Agent': 'SpotifyTerminalCLI/1.0.0 (https://github.com/developer/spotify-cli)' },
      signal: AbortSignal.timeout(3500),
    });
    if (mbRes.ok) {
      const mbData: any = await mbRes.json();
      const recordings = mbData.recordings || [];
      for (const rec of recordings) {
        if (rec.releases) {
          for (const rel of rec.releases) {
            if (rel.id) {
              const relRes = await fetch(`https://musicbrainz.org/ws/2/release/${rel.id}?inc=url-rels&fmt=json`, {
                headers: { 'User-Agent': 'SpotifyTerminalCLI/1.0.0 (https://github.com/developer/spotify-cli)' },
                signal: AbortSignal.timeout(3500),
              });
              if (relRes.ok) {
                const relData: any = await relRes.json();
                for (const r of (relData.relations || [])) {
                  const u = r.url?.resource || '';
                  const tm = u.match(/spotify\.com\/track\/([a-zA-Z0-9]+)/);
                  if (tm) {
                    const uri = `spotify:track:${tm[1]}`;
                    saveTrackCacheItem(normTitle, uri);
                    saveTrackCacheItem(normFull, uri);
                    return uri;
                  }
                  const am = u.match(/spotify\.com\/album\/([a-zA-Z0-9]+)/);
                  if (am) {
                    const uri = await getTrackUriFromAlbum(am[1]);
                    saveTrackCacheItem(normTitle, uri);
                    saveTrackCacheItem(normFull, uri);
                    return uri;
                  }
                }
              }
            }
          }
        }
      }
    }
  } catch {}

  return null;
}

export interface SpotifyContextRef {
  kind: 'playlist' | 'album' | 'collection';
  id: string;
  uri: string;
}

export function parseSpotifyContextUri(input: string): SpotifyContextRef | null {
  const trimmed = input.trim();
  const collectionMatch = trimmed.match(/^spotify:user:([^:]+):collection(?::tracks)?$/i);
  if (collectionMatch || trimmed.toLowerCase() === 'spotify:collection') {
    return {
      kind: 'collection',
      id: 'me',
      uri: trimmed,
    };
  }
  const m = trimmed.match(/(?:spotify:(playlist|album):|open\.spotify\.com\/(playlist|album)\/)([a-zA-Z0-9]+)/i);
  if (!m) return null;
  const kind = (m[1] || m[2]).toLowerCase() as 'playlist' | 'album';
  const id = m[3];
  return { kind, id, uri: `spotify:${kind}:${id}` };
}

function mapSpotifyApiTrackItems(rawItems: any[], fallbackAlbum = ''): SearchResultItem[] {
  return rawItems
    .filter((t: any) => t && t.name)
    .map((t: any) => ({
      id: t.id || t.uri || t.name,
      name: t.name,
      artist: (t.artists || []).map((a: any) => a.name).join(', ') || 'Unknown Artist',
      album: t.album?.name || fallbackAlbum,
      durationMs: t.duration_ms || 0,
      durationFormatted: formatTime((t.duration_ms || 0) / 1000),
      uri: t.uri || (t.id ? `spotify:track:${t.id}` : ''),
      source: 'spotify' as const,
    }));
}

/**
 * Resolves tracks from a Spotify playlist, album, or Liked Songs collection URI/URL
 * (via Web API when authorized, or Spotify's public embed metadata otherwise) for headless queue playback.
 */
export async function resolveSpotifyContextTracks(
  input: string
): Promise<{ kind: 'playlist' | 'album' | 'collection'; uri: string; tracks: SearchResultItem[] } | null> {
  const ctx = parseSpotifyContextUri(input);
  if (!ctx) return null;

  try {
    const token = (await getValidUserToken()) || (await getSpotifyApiToken());
    if (token) {
      const apiUrls =
        ctx.kind === 'collection'
          ? ['https://api.spotify.com/v1/me/tracks?limit=50']
          : ctx.kind === 'playlist'
          ? [
              `https://api.spotify.com/v1/playlists/${ctx.id}/tracks?limit=100`,
              `https://api.spotify.com/v1/playlists/${ctx.id}/items?limit=100`,
            ]
          : [`https://api.spotify.com/v1/albums/${ctx.id}`];

      for (const apiUrl of apiUrls) {
        const collected: any[] = [];
        let nextUrl: string | null = apiUrl;
        let albumName = '';
        let pages = 0;

        while (nextUrl && pages < 3) {
          const res = await fetch(nextUrl, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(4000),
          });
          if (!res.ok) break;
          const data: any = await res.json();
          if (ctx.kind === 'album') {
            albumName = data.name || 'Album';
            collected.push(...(data.tracks?.items || []));
            nextUrl = data.tracks?.next || null;
          } else {
            collected.push(...(data.items || []).map((it: any) => it?.track || it?.item).filter(Boolean));
            nextUrl = data.next || null;
          }
          pages++;
        }

        const tracks = mapSpotifyApiTrackItems(collected, albumName);
        if (tracks.length > 0) {
          return { kind: ctx.kind, uri: ctx.uri, tracks };
        }
      }
    }
  } catch {}

  if (ctx.kind === 'collection') {
    return null;
  }

  try {
    const res = await fetch(`https://open.spotify.com/embed/${ctx.kind}/${ctx.id}`, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(3500),
    });
    if (res.ok) {
      const html = await res.text();
      const match = html.match(/<script id="__NEXT_DATA__"[^>]*>([^<]+)<\/script>/);
      if (match) {
        const d = JSON.parse(match[1]);
        const entity = d.props?.pageProps?.state?.data?.entity;
        const rawList: any[] = entity?.trackList || [];
        const tracks: SearchResultItem[] = rawList
          .filter((t: any) => t && t.title)
          .map((t: any) => ({
            id: t.uri || t.uid || t.title,
            name: t.title,
            artist: t.subtitle || 'Unknown Artist',
            album: entity?.name || '',
            durationMs: t.duration || 0,
            durationFormatted: formatTime((t.duration || 0) / 1000),
            uri: t.uri || '',
            source: 'spotify' as const,
          }));
        if (tracks.length > 0) {
          return { kind: ctx.kind, uri: ctx.uri, tracks };
        }
      }
    }
  } catch {}

  return null;
}

export async function searchTracks(
  query: string,
  limit = 8,
  options?: { skipUriResolution?: boolean }
): Promise<SearchResultItem[]> {
  // 1. Try official Spotify Web API if client credentials exist
  const spotifyResults = await searchSpotifyApi(query, limit);
  if (spotifyResults.length > 0) {
    return spotifyResults;
  }

  // 2. Query Deezer API (fast, open, includes preview audio + ISRC)
  let results = await searchDeezerApi(query, limit);

  // Check if Deezer results are relevant (contains at least one query keyword)
  const queryWords = query.toLowerCase().split(/\s+/).filter(w => w.length > 2);
  const deezerMatchesQuery = results.length > 0 && queryWords.some(w =>
    results[0].name.toLowerCase().includes(w) || results[0].artist.toLowerCase().includes(w)
  );

  // 3. Fallback to iTunes API if Deezer returned nothing or had poor relevance
  if (results.length === 0 || !deezerMatchesQuery) {
    const itunesResults = await searchItunesApi(query, limit);
    if (itunesResults.length > 0) {
      results = itunesResults;
    } else {
      // Try regional iTunes (e.g. India catalog for regional/Bollywood hits)
      const regionalResults = await searchItunesApi(query, limit, 'IN');
      if (regionalResults.length > 0) {
        results = regionalResults;
      }
    }
  }

  if (results.length === 0) {
    return [];
  }

  // Check persistent cache for instant URI assignment
  const cache = loadTrackCache();
  for (const item of results) {
    if (!item.uri) {
      const normName = item.name.toLowerCase().trim();
      const normFull = `${normName} ${item.artist.toLowerCase().trim()}`.trim();
      if (cache[normName]) item.uri = cache[normName];
      else if (cache[normFull]) item.uri = cache[normFull];
      else if (item.isrc && cache[item.isrc.toLowerCase()]) item.uri = cache[item.isrc.toLowerCase()];
    }
  }

  // Eagerly resolve the top result's URI if not cached (skipped in standalone mode for 0ms search)
  if (!options?.skipUriResolution && !results[0].uri) {
    try {
      const resolved = await resolveSpotifyUri(results[0].name, results[0].artist, results[0].isrc);
      if (resolved) {
        results[0].uri = resolved;
      }
    } catch {}
  }

  // Asynchronously resolve remaining results in background
  if (!options?.skipUriResolution) {
    (async () => {
      for (let i = 1; i < results.length; i++) {
        if (!results[i].uri) {
          try {
            const res = await resolveSpotifyUri(results[i].name, results[i].artist, results[i].isrc);
            if (res) results[i].uri = res;
          } catch {}
        }
      }
    })().catch(() => {});
  }

  return results;
}

export interface UserPlaylistItem {
  id: string;
  name: string;
  owner: string;
  trackCount: number;
  uri: string;
  isLikedSongs?: boolean;
  isPinned?: boolean;
}

/**
 * Reorders playlists so entries matching `pinnedOrder` (case-insensitive name or URI/ID)
 * appear first in the exact configured order, followed by the remaining playlists.
 */
export function applyPinnedPlaylists(
  playlists: UserPlaylistItem[],
  pinnedOrder: string[] = []
): UserPlaylistItem[] {
  if (!Array.isArray(pinnedOrder) || pinnedOrder.length === 0 || playlists.length === 0) {
    return playlists;
  }

  const remaining = [...playlists];
  const pinned: UserPlaylistItem[] = [];

  for (const rawPin of pinnedOrder) {
    const q = (rawPin || '').toLowerCase().trim();
    if (!q) continue;

    let idx = remaining.findIndex(
      (p) => p.uri.toLowerCase() === q || p.id.toLowerCase() === q
    );
    if (idx === -1) {
      idx = remaining.findIndex((p) => p.name.toLowerCase().trim() === q);
    }
    if (idx === -1) {
      idx = remaining.findIndex((p) => p.name.toLowerCase().trim().startsWith(q));
    }
    if (idx === -1) {
      idx = remaining.findIndex((p) => p.name.toLowerCase().trim().includes(q));
    }

    if (idx !== -1) {
      const [match] = remaining.splice(idx, 1);
      pinned.push({ ...match, isPinned: true });
    }
  }

  return [...pinned, ...remaining];
}

/**
 * Fetches the authenticated user's Liked Songs collection plus saved/created Spotify playlists.
 * Returns null if not authenticated with a valid Spotify user token.
 */
export async function getUserPlaylists(): Promise<UserPlaylistItem[] | null> {
  const token = await getValidUserToken();
  if (!token) return null;

  const headers = { Authorization: `Bearer ${token}` };
  const playlists: UserPlaylistItem[] = [];

  try {
    const [meRes, likedRes, firstPlRes] = await Promise.all([
      fetch('https://api.spotify.com/v1/me', { headers, signal: AbortSignal.timeout(4000) }).catch(() => null),
      fetch('https://api.spotify.com/v1/me/tracks?limit=1', { headers, signal: AbortSignal.timeout(4000) }).catch(() => null),
      fetch('https://api.spotify.com/v1/me/playlists?limit=50', { headers, signal: AbortSignal.timeout(5000) }).catch(() => null),
    ]);

    let userId = 'me';
    let userName = 'You';
    if (meRes && meRes.ok) {
      const me: any = await meRes.json().catch(() => null);
      if (me?.id) userId = me.id;
      if (me?.display_name) userName = me.display_name;
    }

    if (likedRes && likedRes.ok) {
      const liked: any = await likedRes.json().catch(() => null);
      const totalLiked = typeof liked?.total === 'number' ? liked.total : 0;
      if (totalLiked > 0) {
        playlists.push({
          id: 'liked-songs',
          name: 'Liked Songs',
          owner: userName,
          trackCount: totalLiked,
          uri: `spotify:user:${userId}:collection`,
          isLikedSongs: true,
        });
      }
    }

    let nextUrl: string | null = null;
    if (firstPlRes) {
      if (firstPlRes.status === 401) return null;
      if (firstPlRes.ok) {
        const firstData: any = await firstPlRes.json().catch(() => null);
        const pushItems = (items: any[]) => {
          for (const p of items || []) {
            if (!p || !p.id || !p.name) continue;
            const total =
              typeof p.tracks?.total === 'number'
                ? p.tracks.total
                : typeof p.items?.total === 'number'
                ? p.items.total
                : 0;
            playlists.push({
              id: p.id,
              name: p.name,
              owner: p.owner?.display_name || p.owner?.id || 'Spotify',
              trackCount: total,
              uri: p.uri || `spotify:playlist:${p.id}`,
            });
          }
        };
        pushItems(firstData?.items || []);
        nextUrl = firstData?.next || null;

        let pages = 1;
        while (nextUrl && pages < 4) {
          const pageRes = await fetch(nextUrl, { headers, signal: AbortSignal.timeout(4000) }).catch(() => null);
          if (!pageRes || !pageRes.ok) break;
          const pageData: any = await pageRes.json().catch(() => null);
          pushItems(pageData?.items || []);
          nextUrl = pageData?.next || null;
          pages++;
        }
      }
    }

    return applyPinnedPlaylists(playlists, loadConfig().pinnedPlaylists || []);
  } catch {
    return null;
  }
}

export function matchUserPlaylist(playlists: UserPlaylistItem[], query: string): UserPlaylistItem | null {
  const q = query.toLowerCase().trim();
  if (!q || playlists.length === 0) return null;

  const exact = playlists.find((p) => p.name.toLowerCase().trim() === q);
  if (exact) return exact;

  if (q === 'liked' || q === 'liked songs' || q === 'favorites' || q === 'fav') {
    const liked = playlists.find((p) => p.isLikedSongs);
    if (liked) return liked;
  }

  const startsWith = playlists.find((p) => p.name.toLowerCase().startsWith(q));
  if (startsWith) return startsWith;

  return playlists.find((p) => p.name.toLowerCase().includes(q)) || null;
}

/**
 * Resolves a 30s preview audio URL from iTunes or Deezer when Spotify Web API
 * returns `preview_url: null`.
 */
export async function resolvePreviewUrl(title: string, artist = ''): Promise<string | null> {
  const primaryArtist = artist.split(',')[0].trim();
  const cleanTitle = title.replace(/\s*\([^)]*\)/g, '').trim() || title.trim();
  const query = `${cleanTitle} ${primaryArtist}`.trim();
  if (!query) return null;

  try {
    const [itunes, deezer] = await Promise.all([
      searchItunesApi(query, 4),
      searchDeezerApi(query, 4),
    ]);
    const combined = [...itunes, ...deezer].filter((item) => Boolean(item.previewUrl));
    if (combined.length === 0) return null;

    const titleWord = cleanTitle.toLowerCase().split(/\s+/).find((w) => w.length >= 3);
    if (titleWord) {
      const matched = combined.find((c) => c.name.toLowerCase().includes(titleWord));
      if (matched?.previewUrl) return matched.previewUrl;
    }
    return combined[0]?.previewUrl || null;
  } catch {
    return null;
  }
}


