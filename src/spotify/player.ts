import fs from 'node:fs';
import path from 'node:path';
import * as applescript from './applescript.ts';
import * as webPlayer from './web-player.ts';
import {
  isLibrespotInstalled,
  isDaemonRunning,
  startLibrespotDaemon,
  stopLibrespotDaemon,
  getDaemonStatus,
  getLibrespotCacheDir,
  startLibrespotInteractiveAuth,
  startLibrespotOAuth,
} from './daemon.ts';
import { getValidUserToken, startInteractiveOAuthLogin, loadSavedAuth, clearSavedAuth } from './oauth.ts';
import {
  resolveSpotifyUri,
  searchTracks,
  getSpotifyApiToken,
  parseSpotifyContextUri,
  resolveSpotifyContextTracks,
} from './search.ts';
import * as standalone from './standalone.ts';
import type { StandaloneTrackMeta } from './standalone.ts';
import { loadLastSession, saveLastSession, getHeadlessMode, loadConfig, saveConfig, type HeadlessMode } from '../config.ts';
import type { TrackInfo } from './types.ts';

export type PlaybackEngine = 'applescript' | 'headless';

export { getHeadlessMode };

export async function setHeadlessMode(mode: HeadlessMode): Promise<HeadlessMode> {
  saveConfig({ headlessMode: mode });
  if (mode === 'pseudo') {
    // Stop standalone ffplay daemon so Spotify minimized mode takes over cleanly
    await standalone.stopStandaloneDaemon();
  }
  return mode;
}

export interface PlayResult {
  success: boolean;
  state: 'already_playing' | 'resumed' | 'started' | 'no_track' | 'error';
  track?: TrackInfo | null;
  message: string;
}

export async function isSpotifyAppRunning(): Promise<boolean> {
  return applescript.isSpotifyRunning();
}

export const isSpotifyRunning = isSpotifyAppRunning;

/**
 * Checks whether headless playback is ready to stream without an interactive Spotify window.
 */
export function isHeadlessReady(): boolean {
  if (getHeadlessMode() === 'total') {
    if (standalone.isStandaloneSupported()) return true;
  } else if (process.platform === 'darwin') {
    return true;
  }

  if (standalone.isStandaloneSupported()) return true;

  const auth = loadSavedAuth();
  if (auth && (auth.accessToken || auth.refreshToken)) return true;

  const cacheDir = getLibrespotCacheDir();
  const credsFile = path.join(cacheDir, 'system', 'credentials.json');
  return fs.existsSync(credsFile);
}

async function syncIfSpotifyAppOpen(handoff = true): Promise<boolean> {
  if (standalone.isHandoffInProgress()) {
    if (!handoff) return false;
    await standalone.waitForHandoffCompletion(4500);
  }

  const presence = await applescript.getSpotifyAppPresence();
  if (!presence.running) return false;

  const { windowCount: winCount, launchedMinimized, appIsPlaying } = presence;
  const standaloneActive = await standalone.isStandaloneActive();

  // Prioritize the open Spotify Desktop App whenever:
  // 1) An interactive Spotify window is open (winCount > 0 or not launched --minimized), OR
  // 2) Spotify.app is actively playing audio, OR
  // 3) User is in pseudo mode and standalone isn't actively playing
  const shouldUseApp =
    winCount > 0 || !launchedMinimized || appIsPlaying || (getHeadlessMode() === 'pseudo' && !standaloneActive);

  if (!shouldUseApp) {
    return false;
  }

  const cfg = loadConfig();
  const session = loadLastSession();
  const standaloneRunning = standalone.isStandaloneRunning();
  const needsSessionHandoff = Boolean(session?.pendingAppSync && !appIsPlaying);

  if (standaloneRunning || needsSessionHandoff) {
    if (!standalone.acquireHandoffLock()) {
      if (!handoff) return false;
      await standalone.waitForHandoffCompletion(4500);
      return true;
    }

    try {
      const st = standaloneRunning ? await standalone.standaloneGetState() : null;
      if (standaloneRunning) {
        await standalone.stopStandaloneDaemon();
      } else {
        standalone.killOrphanedStandalonePlayers();
      }

      const activeCliTrack = st || (needsSessionHandoff && session
        ? {
            id: session.trackUri,
            name: session.trackName,
            artist: session.artist,
            album: session.album,
            durationMs: session.durationMs,
            positionSec: Math.floor((session.positionMs || 0) / 1000),
            state: 'paused' as const,
            volume: cfg.volume ?? 75,
            isShuffling: Boolean(cfg.isShuffling),
            isRepeating: Boolean(cfg.isRepeating),
          }
        : null);

      const cliActivelyPlaying = Boolean(st && st.state === 'playing');
      const shouldHandOffTrack = Boolean(activeCliTrack && (!appIsPlaying || cliActivelyPlaying));

      await applescript.handoffToSpotifyApp({
        ...(shouldHandOffTrack && activeCliTrack
          ? {
              trackUri: activeCliTrack.id,
              contextUri: st?.contextUri || session?.contextUri,
              trackName: activeCliTrack.name,
              artist: activeCliTrack.artist,
              album: activeCliTrack.album,
              durationMs: activeCliTrack.durationMs,
              positionSec: activeCliTrack.positionSec,
              shouldPlay: Boolean(st && st.state === 'playing'),
            }
          : {
              positionSec: 0,
              shouldPlay: false,
            }),
        volume: cfg.volume,
        volumeDirty: Boolean(cfg.volumeDirtyForApp),
        isShuffling: cfg.isShuffling,
        isRepeating: cfg.isRepeating,
        settingsDirty: Boolean(cfg.settingsDirtyForApp),
      });
    } finally {
      standalone.releaseHandoffLock();
    }
    return true;
  }

  if (handoff) {
    standalone.killOrphanedStandalonePlayers();
  }

  if (cfg.volumeDirtyForApp && typeof cfg.volume === 'number') {
    await applescript.setVolume(cfg.volume);
    saveConfig({ volumeDirtyForApp: false });
  }
  if (cfg.settingsDirtyForApp) {
    if (cfg.isShuffling !== undefined) await applescript.setShuffle(cfg.isShuffling).catch(() => {});
    if (cfg.isRepeating !== undefined) await applescript.setRepeat(cfg.isRepeating).catch(() => {});
    saveConfig({ settingsDirtyForApp: false });
  }

  return true;
}

/**
 * Determines the active playback engine.
 * - Whenever Spotify Desktop App is open (>0 windows) or playing, synchronizes with it ('applescript').
 * - Otherwise uses 'headless' ('total' standalone ffplay or 'pseudo' minimized Spotify).
 */
export async function getActivePlaybackEngine(): Promise<PlaybackEngine> {
  if (await syncIfSpotifyAppOpen(true)) {
    return 'applescript';
  }
  return 'headless';
}

export async function ensureHeadlessDaemonReady(): Promise<{ ready: boolean; error?: string }> {
  const mode = getHeadlessMode();
  if (mode === 'pseudo' && process.platform === 'darwin') {
    try {
      const isAppRunning = await applescript.isSpotifyRunning();
      if (!isAppRunning) {
        await applescript.launchSpotify(true);
      }
    } catch {}
    return { ready: true };
  }

  if (!standalone.isStandaloneSupported()) {
    return {
      ready: false,
      error: 'ffplay is required for total headless playback. Install it with: brew install ffmpeg',
    };
  }
  const info = await standalone.ensureStandaloneDaemon();
  if (!info) {
    return {
      ready: false,
      error: 'Failed to start standalone headless audio daemon.',
    };
  }
  return { ready: true };
}

async function resolveTrackMetaByUri(uri: string): Promise<StandaloneTrackMeta | null> {
  const trackIdMatch = uri.match(/(?:spotify:track:|open\.spotify\.com\/track\/)([a-zA-Z0-9]+)/);
  const trackId = trackIdMatch ? trackIdMatch[1] : null;
  if (!trackId) return null;

  const token = (await getSpotifyApiToken()) || (await getValidUserToken());
  if (token) {
    try {
      const res = await fetch(`https://api.spotify.com/v1/tracks/${trackId}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok) {
        const t: any = await res.json();
        return {
          id: t.uri || `spotify:track:${trackId}`,
          name: t.name || 'Unknown Track',
          artist: (t.artists || []).map((a: any) => a.name).join(', ') || 'Unknown Artist',
          album: t.album?.name || '',
          durationMs: t.duration_ms || 0,
          spotifyUrl: t.external_urls?.spotify || `https://open.spotify.com/track/${trackId}`,
          artworkUrl: t.album?.images?.[0]?.url,
        };
      }
    } catch {}
  }

  try {
    const res = await fetch(`https://open.spotify.com/oembed?url=https://open.spotify.com/track/${trackId}`, {
      signal: AbortSignal.timeout(3000),
    });
    if (res.ok) {
      const data: any = await res.json();
      const title = (data.title || '').trim();
      if (title) {
        const hits = await searchTracks(title, 3);
        const first = hits[0];
        return {
          id: `spotify:track:${trackId}`,
          name: first?.name || title,
          artist: first?.artist || '',
          album: first?.album || '',
          durationMs: first?.durationMs || 0,
          spotifyUrl: `https://open.spotify.com/track/${trackId}`,
          artworkUrl: data.thumbnail_url,
        };
      }
    }
  } catch {}

  return null;
}

async function resolveStandaloneQueueForContext(
  contextInput: string,
  currentTrack?: { uri: string; name: string; artist: string; album: string; durationMs: number }
): Promise<{ queue: StandaloneTrackMeta[]; queueIndex: number; primary: StandaloneTrackMeta } | null> {
  const ctx = await resolveSpotifyContextTracks(contextInput);
  if (!ctx || ctx.tracks.length === 0) return null;

  const queue: StandaloneTrackMeta[] = ctx.tracks.map((t) => ({
    id: t.uri || `standalone:${t.id}`,
    name: t.name,
    artist: t.artist,
    album: t.album,
    durationMs: t.durationMs,
    spotifyUrl: t.uri || undefined,
    contextUri: ctx.uri,
  }));

  let queueIndex = 0;
  if (!currentTrack && loadConfig().isShuffling && queue.length > 1) {
    queueIndex = Math.floor(Math.random() * queue.length);
  }
  if (currentTrack) {
    const idx = queue.findIndex(
      (q) =>
        (currentTrack.uri && q.id === currentTrack.uri) ||
        (q.name.toLowerCase() === currentTrack.name.toLowerCase() &&
          (!currentTrack.artist || q.artist.toLowerCase().includes(currentTrack.artist.toLowerCase())))
    );
    if (idx >= 0) {
      queueIndex = idx;
    } else if (currentTrack.name) {
      queue.unshift({
        id: currentTrack.uri,
        name: currentTrack.name,
        artist: currentTrack.artist,
        album: currentTrack.album,
        durationMs: currentTrack.durationMs,
        contextUri: ctx.uri,
      });
      queueIndex = 0;
    }
  }

  return { queue, queueIndex, primary: queue[queueIndex] };
}

export async function getTrackInfo(): Promise<TrackInfo | null> {
  if (standalone.isHandoffInProgress()) {
    return (await standalone.standaloneGetState()) || (await applescript.getTrackInfo({ skipSessionSave: true }));
  }
  if (await syncIfSpotifyAppOpen(false)) {
    const track = await applescript.getTrackInfo();
    if (track && (track.state === 'playing' || track.state === 'paused')) {
      await Promise.race([
        webPlayer.syncAppContextAndQueueFromWebApi(track.id, track.name),
        new Promise((r) => setTimeout(r, 1200)),
      ]).catch(() => {});
    }
    return track;
  }

  return standalone.standaloneGetState();
}

export async function play(uri?: string): Promise<PlayResult> {
  const engine = await getActivePlaybackEngine();

  // 1. Explicit URI requested: play it directly
  if (uri) {
    if (engine === 'applescript' || (getHeadlessMode() === 'pseudo' && process.platform === 'darwin')) {
      const hasOpenWindow = (await applescript.getSpotifyWindowCount()) > 0;
      await applescript.playUri(uri, !hasOpenWindow);
      await new Promise((r) => setTimeout(r, 400));
      const track = await applescript.getTrackInfo();
      return {
        success: true,
        state: 'started',
        track,
        message: track ? `Playing: ${track.name} by ${track.artist}` : `Playing track`,
      };
    }

    if (!isHeadlessReady()) {
      return {
        success: false,
        state: 'error',
        message: 'Headless mode requires Spotify Premium authentication. Run /auth or spotify auth.',
      };
    }

    const daemonStatus = await ensureHeadlessDaemonReady();
    if (!daemonStatus.ready) {
      return {
        success: false,
        state: 'error',
        message: daemonStatus.error || 'Failed to initialize headless audio daemon.',
      };
    }

    const ctxQueue = parseSpotifyContextUri(uri) ? await resolveStandaloneQueueForContext(uri) : null;
    if (ctxQueue) {
      const playRes = await standalone.standalonePlayTrack(ctxQueue.primary, {
        queue: ctxQueue.queue,
        queueIndex: ctxQueue.queueIndex,
      });
      return {
        success: playRes.success,
        state: playRes.success ? 'started' : 'error',
        track: playRes.track || null,
        message: playRes.success
          ? `Playing: ${ctxQueue.primary.name}${ctxQueue.primary.artist ? ' by ' + ctxQueue.primary.artist : ''}`
          : playRes.error || 'Failed to start standalone playlist playback.',
      };
    }

    const meta = await resolveTrackMetaByUri(uri);
    if (!meta) {
      return {
        success: false,
        state: 'error',
        message: `Could not resolve metadata for URI: ${uri}`,
      };
    }

    const playRes = await standalone.standalonePlayTrack(meta);
    return {
      success: playRes.success,
      state: playRes.success ? 'started' : 'error',
      track: playRes.track || null,
      message: playRes.success
        ? `Playing: ${meta.name}${meta.artist ? ' by ' + meta.artist : ''}`
        : playRes.error || 'Failed to start standalone playback.',
    };
  }

  // 2. No URI: smart resume
  // A. Check if track is currently playing
  const current = await getTrackInfo();
  if (current && current.state === 'playing') {
    return {
      success: true,
      state: 'already_playing',
      track: current,
      message: `Already playing: ${current.name} by ${current.artist}`,
    };
  }

  // B. Check if a track is currently paused in memory
  if (current && current.state === 'paused') {
    if (engine === 'applescript') {
      try {
        await applescript.play();
      } catch {}
    } else {
      await standalone.standaloneResume();
    }

    let after: TrackInfo | null = null;
    for (let i = 0; i < 4; i++) {
      await new Promise((r) => setTimeout(r, 150));
      after = await getTrackInfo();
      if (after && after.state === 'playing') break;
    }

    if (after && after.state === 'playing') {
      return {
        success: true,
        state: 'resumed',
        track: after,
        message: `Resumed: ${after.name} by ${after.artist}`,
      };
    }
  }

  // C. Restore from saved session (track + seek position)
  const session = loadLastSession();
  if (session && session.trackUri) {
    if (engine === 'applescript' || (getHeadlessMode() === 'pseudo' && process.platform === 'darwin')) {
      try {
        const positionSec = Math.floor(session.positionMs / 1000);
        await applescript.playInContext(session.trackUri, session.contextUri, positionSec, true);

        let after: TrackInfo | null = null;
        for (let i = 0; i < 4; i++) {
          await new Promise((r) => setTimeout(r, 200));
          after = await applescript.getTrackInfo();
          if (after && after.state === 'playing') break;
        }

        if (after && positionSec > 2 && Math.abs(after.positionSec - positionSec) > 3) {
          try {
            await applescript.seek(positionSec);
            after.positionSec = positionSec;
            after.positionFormatted = applescript.formatTime(positionSec);
          } catch {}
        }
        await applescript.dismissSpotifyWindowLoop(1500);

        return {
          success: true,
          state: 'resumed',
          track: after,
          message: `Resumed: ${session.trackName} by ${session.artist}`,
        };
      } catch {}
    } else if (session.trackName) {
      // Standalone 100% headless resume — preserve Spotify playlist/album context or saved queue
      const fallbackMeta: StandaloneTrackMeta = {
        id: session.trackUri,
        name: session.trackName,
        artist: session.artist,
        album: session.album,
        durationMs: session.durationMs,
        ...(session.contextUri ? { contextUri: session.contextUri } : {}),
      };
      let ctxQueue = session.contextUri
        ? await resolveStandaloneQueueForContext(session.contextUri, {
            uri: session.trackUri,
            name: session.trackName,
            artist: session.artist,
            album: session.album,
            durationMs: session.durationMs,
          }).catch(() => null)
        : null;

      if (!ctxQueue && Array.isArray(session.queueTracks) && session.queueTracks.length > 0) {
        const savedQueue: StandaloneTrackMeta[] = session.queueTracks.map((item) => ({
          id: item.id,
          name: item.name,
          artist: item.artist,
          album: item.album,
          durationMs: item.durationMs,
          spotifyUrl: item.id.startsWith('spotify:track:') ? item.id : undefined,
          contextUri: item.contextUri || session.contextUri,
        }));
        const idx = savedQueue.findIndex(
          (q) =>
            q.id === session.trackUri ||
            (q.name.toLowerCase() === session.trackName.toLowerCase() &&
              (!session.artist || q.artist.toLowerCase().includes(session.artist.toLowerCase())))
        );
        if (idx >= 0) {
          ctxQueue = { queue: savedQueue, queueIndex: idx, primary: savedQueue[idx] };
        } else {
          savedQueue.unshift(fallbackMeta);
          ctxQueue = { queue: savedQueue, queueIndex: 0, primary: savedQueue[0] };
        }
      }

      const playRes = await standalone.standalonePlayTrack(
        ctxQueue ? ctxQueue.primary : fallbackMeta,
        ctxQueue
          ? { positionMs: session.positionMs, queue: ctxQueue.queue, queueIndex: ctxQueue.queueIndex }
          : { positionMs: session.positionMs }
      );
      if (playRes.success) {
        return {
          success: true,
          state: 'resumed',
          track: playRes.track || null,
          message: `Resumed: ${session.trackName}${session.artist ? ' by ' + session.artist : ''}`,
        };
      }
      return {
        success: false,
        state: 'error',
        message: playRes.error || `Could not resume ${session.trackName}.`,
      };
    }
  }

  // D. No track or session to resume
  return {
    success: false,
    state: 'no_track',
    message: 'No previous track to resume. Use: /play <song title>',
  };
}

export async function pause(): Promise<boolean> {
  const engine = await getActivePlaybackEngine();
  if (engine === 'applescript') {
    await applescript.pause();
    standalone.killOrphanedStandalonePlayers();
    return true;
  }

  const ok = await standalone.standalonePause();
  if (!ok) {
    const killed = standalone.killOrphanedStandalonePlayers();
    return killed > 0;
  }
  return true;
}

export async function togglePlay(): Promise<boolean> {
  const engine = await getActivePlaybackEngine();
  if (engine === 'applescript') {
    await applescript.togglePlay();
    return true;
  }

  return standalone.standaloneTogglePlay();
}

export async function next(): Promise<boolean> {
  const engine = await getActivePlaybackEngine();
  if (engine === 'applescript') {
    await applescript.next();
    return true;
  }

  return standalone.standaloneNext();
}

export async function previous(): Promise<boolean> {
  const engine = await getActivePlaybackEngine();
  if (engine === 'applescript') {
    await applescript.previous();
    return true;
  }

  return standalone.standalonePrevious();
}

export async function setVolume(volume: number): Promise<number> {
  const engine = await getActivePlaybackEngine();
  if (engine === 'applescript') {
    return applescript.setVolume(volume);
  }

  return standalone.standaloneSetVolume(volume);
}

export async function adjustVolume(delta: number): Promise<number> {
  const engine = await getActivePlaybackEngine();
  if (engine === 'applescript') {
    return applescript.adjustVolume(delta);
  }

  return standalone.standaloneAdjustVolume(delta);
}

export async function seek(positionSec: number): Promise<applescript.SeekResult> {
  const engine = await getActivePlaybackEngine();
  if (engine === 'applescript') {
    return applescript.seek(positionSec);
  }

  return standalone.standaloneSeek(positionSec);
}

export async function seekRelative(deltaSec: number): Promise<applescript.SeekResult> {
  const engine = await getActivePlaybackEngine();
  if (engine === 'applescript') {
    return applescript.seekRelative(deltaSec);
  }

  return standalone.standaloneSeekRelative(deltaSec);
}

export async function setShuffle(enabled?: boolean): Promise<boolean> {
  const engine = await getActivePlaybackEngine();
  if (engine === 'applescript') {
    return applescript.setShuffle(enabled);
  }

  return standalone.standaloneSetShuffle(enabled);
}

export async function setRepeat(enabled?: boolean): Promise<boolean> {
  const engine = await getActivePlaybackEngine();
  if (engine === 'applescript') {
    return applescript.setRepeat(enabled);
  }

  return standalone.standaloneSetRepeat(enabled);
}

export async function playUriDetailed(
  uri: string,
  inBackground = true,
  smooth = true,
  trackHint?: Partial<StandaloneTrackMeta>
): Promise<{ success: boolean; error?: string }> {
  const engine = await getActivePlaybackEngine();
  if (engine === 'applescript' || (getHeadlessMode() === 'pseudo' && process.platform === 'darwin')) {
    const hasOpenWindow = (await applescript.getSpotifyWindowCount()) > 0;
    await applescript.playUri(uri, hasOpenWindow ? false : inBackground);
    return { success: true };
  }

  const ctxQueue = !trackHint && parseSpotifyContextUri(uri) ? await resolveStandaloneQueueForContext(uri) : null;
  if (ctxQueue) {
    const res = await standalone.standalonePlayTrack(ctxQueue.primary, {
      queue: ctxQueue.queue,
      queueIndex: ctxQueue.queueIndex,
    });
    return {
      success: res.success,
      error: res.error,
    };
  }

  const meta: StandaloneTrackMeta | null =
    trackHint && trackHint.name
      ? {
          id: uri,
          name: trackHint.name,
          artist: trackHint.artist || '',
          album: trackHint.album || '',
          durationMs: trackHint.durationMs || 0,
          spotifyUrl: trackHint.spotifyUrl || uri,
          artworkUrl: trackHint.artworkUrl,
        }
      : await resolveTrackMetaByUri(uri);

  if (!meta) {
    return {
      success: false,
      error: `Could not resolve track details for ${uri}.`,
    };
  }

  const res = await standalone.standalonePlayTrack(meta);
  return {
    success: res.success,
    error: res.error,
  };
}

export async function playUri(uri: string, inBackground = true, smooth = true): Promise<boolean> {
  const res = await playUriDetailed(uri, inBackground, smooth);
  return res.success;
}

export async function playSearch(
  query: string,
  inBackground = true
): Promise<{ trackName: string; hasDirectUri: boolean; success: boolean; track?: TrackInfo | null; error?: string }> {
  const engine = await getActivePlaybackEngine();
  if (engine === 'applescript' || (getHeadlessMode() === 'pseudo' && process.platform === 'darwin')) {
    const hasOpenWindow = (await applescript.getSpotifyWindowCount()) > 0;
    const hideWindow = hasOpenWindow ? false : inBackground;
    const res = await applescript.playSearch(query, hideWindow);
    let track: TrackInfo | null = null;
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 200));
      track = await applescript.getTrackInfo();
      if (track && track.state === 'playing') break;
    }
    if (hideWindow) {
      await applescript.dismissSpotifyWindowLoop(1500);
    }
    return {
      trackName: track ? `${track.name} by ${track.artist}` : res.trackName,
      hasDirectUri: res.hasDirectUri,
      success: res.success || res.hasDirectUri,
      track,
    };
  }

  // Standalone 100% headless playback ('total' mode): never opens Spotify.app
  if (parseSpotifyContextUri(query) || /(?:spotify:track:|open\.spotify\.com\/track\/)/i.test(query)) {
    const uriRes = await playUriDetailed(query, inBackground);
    return {
      trackName: query,
      hasDirectUri: true,
      success: uriRes.success,
      error: uriRes.error,
    };
  }

  const daemonStatus = await ensureHeadlessDaemonReady();
  if (!daemonStatus.ready) {
    return {
      trackName: query,
      hasDirectUri: false,
      success: false,
      error: daemonStatus.error || 'Standalone headless audio daemon failed to start.',
    };
  }

  const results = await searchTracks(query, 8, { skipUriResolution: true });
  const queue: StandaloneTrackMeta[] = results.map((item) => ({
    id: item.uri || `standalone:${item.id}`,
    name: item.name,
    artist: item.artist,
    album: item.album,
    durationMs: item.durationMs,
    spotifyUrl: item.uri || undefined,
  }));

  const primary: StandaloneTrackMeta = queue[0] || {
    id: `standalone:${query.toLowerCase().trim()}`,
    name: query.trim(),
    artist: '',
    album: '',
    durationMs: 0,
  };

  const playRes = await standalone.standalonePlayTrack(primary, {
    queue: queue.length > 0 ? queue : [primary],
    queueIndex: 0,
  });

  // Resolve real Spotify URI in background (0ms latency impact) so if Spotify.app opens later
  // it can hand off and synchronize seamlessly at the exact timestamp.
  if (playRes.success && !primary.id.startsWith('spotify:track:') && primary.name) {
    resolveSpotifyUri(primary.name, primary.artist)
      .then((resolvedUri) => {
        if (resolvedUri) {
          standalone.standaloneUpdateTrackUri(resolvedUri).catch(() => {});
        }
      })
      .catch(() => {});
  }

  return {
    trackName: playRes.track
      ? `${playRes.track.name}${playRes.track.artist ? ' by ' + playRes.track.artist : ''}`
      : primary.artist
      ? `${primary.name} by ${primary.artist}`
      : primary.name,
    hasDirectUri: true,
    success: playRes.success,
    track: playRes.track,
    error: playRes.error,
  };
}

// Re-exports of common utility helpers
export {
  parseVolumeInput,
  parseSeekInput,
  formatTime,
  launchSpotify,
  playInContext,
  dismissSpotifyWindow,
  getSpotifyWindowCount,
} from './applescript.ts';

export {
  isLibrespotInstalled,
  isDaemonRunning,
  startLibrespotDaemon,
  stopLibrespotDaemon,
  getDaemonStatus,
  getLibrespotCacheDir,
  startLibrespotInteractiveAuth,
  startLibrespotOAuth,
} from './daemon.ts';

export {
  getValidUserToken,
  startInteractiveOAuthLogin,
  loadSavedAuth,
  clearSavedAuth,
} from './oauth.ts';

export {
  getStandaloneStatus,
  ensureStandaloneDaemon,
  stopStandaloneDaemon,
  isStandaloneRunning,
  isStandaloneSupported,
} from './standalone.ts';

let shutdownPromise: Promise<{ stoppedStandalone: boolean; pausedSpotifyApp: boolean }> | null = null;

/**
 * Cleanly stops all CLI-managed audio/background processes (standalone worker,
 * ffplay, MediaBridge helper, librespot) and pauses Spotify Desktop App if open.
 */
export async function shutdownCliSession(): Promise<{ stoppedStandalone: boolean; pausedSpotifyApp: boolean }> {
  if (shutdownPromise) return shutdownPromise;

  shutdownPromise = (async () => {
    let stoppedStandalone = false;
    let pausedSpotifyApp = false;

    try {
      if (standalone.isStandaloneRunning()) {
        await standalone.stopStandaloneDaemon();
        stoppedStandalone = true;
      }
    } catch {}

    try {
      stopLibrespotDaemon();
    } catch {}

    try {
      const killed = standalone.killOrphanedStandalonePlayers();
      if (killed > 0) stoppedStandalone = true;
    } catch {}

    try {
      standalone.releaseHandoffLock();
    } catch {}

    try {
      if (await applescript.isSpotifyRunning()) {
        const track = await applescript.getTrackInfo();
        if (!track || track.state === 'playing') {
          await applescript.pause();
          pausedSpotifyApp = true;
        }
      }
    } catch {}

    return { stoppedStandalone, pausedSpotifyApp };
  })().finally(() => {
    shutdownPromise = null;
  });

  return shutdownPromise;
}

/**
 * Opens and brings the Spotify Desktop App to the foreground, handing off any active
 * CLI playback session cleanly so the current song, position, and volume sync over.
 */
export async function openSpotifyApp(): Promise<{
  opened: boolean;
  handedOff: boolean;
  track?: TrackInfo | null;
}> {
  await applescript.launchSpotify(false);
  await applescript.waitForSpotifyAppleScriptReady(6000);
  const handedOff = await syncIfSpotifyAppOpen(true);
  const track = await applescript.getTrackInfo({ skipSessionSave: false });
  return { opened: true, handedOff, track };
}
