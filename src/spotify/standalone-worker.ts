import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import {
  getFfplayPath,
  getFfmpegPath,
  getStandaloneDir,
  formatStandaloneTime,
  resolveAudioStream,
  invalidateStreamCache,
  buildFfplayArgs,
  buildFfmpegDecoderArgs,
  buildFfplayPipeArgs,
  parseFfplayClockSec,
  isNaturalTrackEnd,
  stepQueueIndex,
  getStandaloneWorkerVersion,
  killOrphanedStandalonePlayers,
  acquireHandoffLock,
  releaseHandoffLock,
  type StandaloneTrackMeta,
} from './standalone.ts';
import {
  getSpotifyAppPresence,
  handoffToSpotifyApp,
} from './applescript.ts';
import { resolveSpotifyUri } from './search.ts';
import { MacMediaBridge, ensureMediaBridgeBinary, type MediaBridgeCommand } from './media-bridge.ts';
import { saveLastSession, loadConfig, saveConfig, getHeadlessMode, type RepeatMode } from '../config.ts';
import type { PlayerState, TrackInfo } from './types.ts';

const token = crypto.randomBytes(16).toString('hex');
const daemonInfoFile = path.join(getStandaloneDir(), 'daemon.json');

let ffplayChild: ChildProcess | null = null;
let ffmpegChild: ChildProcess | null = null;
let intentionalKill = false;
let playerState: PlayerState = 'stopped';
let currentTrack: StandaloneTrackMeta | null = null;
let queue: StandaloneTrackMeta[] = [];
let queueIndex = 0;
let historyStack: number[] = [];
let forwardStack: number[] = [];
let plannedShuffleNextIndex: number | null = null;
const prewarmingTracks = new WeakSet<StandaloneTrackMeta>();
let basePosMs = 0;
let seekOriginMs = 0;
let startedAtMs = 0;
let pausedAtMs = 0;
let lastAudioClockSec: number | null = null;
let lastAudioClockAtMs = 0;
let recoveryAttempts = 0;
let playbackGeneration = 0;
const cfgInit = loadConfig();
let volume = typeof cfgInit.volume === 'number' ? Math.max(0, Math.min(100, cfgInit.volume)) : 75;
let isShuffling = Boolean(cfgInit.isShuffling);
let isRepeating = Boolean(cfgInit.isRepeating);
let repeatMode: RepeatMode = cfgInit.repeatMode || (isRepeating ? 'context' : 'off');

function syncMediaBridge(): void {
  if (!currentTrack || playerState === 'stopped' || watcherStopped || isHandingOff) {
    mediaBridge.update({ state: 'stopped' }).catch(() => {});
    return;
  }
  mediaBridge
    .update({
      state: playerState === 'playing' ? 'playing' : 'paused',
      title: currentTrack.name,
      artist: currentTrack.artist,
      album: currentTrack.album,
      durationSec: currentTrack.durationMs > 0 ? currentTrack.durationMs / 1000 : 0,
      positionSec: getCurrentPositionMs() / 1000,
    })
    .catch(() => {});
}

const handleMediaBridgeCommand = async (action: MediaBridgeCommand): Promise<void> => {
  if (watcherStopped || isHandingOff) return;
  switch (action.cmd) {
    case 'toggle':
      await toggleCurrentTrack();
      break;
    case 'play':
      if (playerState !== 'playing' && currentTrack) {
        await resumeCurrentTrack();
      }
      break;
    case 'pause':
      pauseCurrentTrack();
      break;
    case 'next':
      await advanceQueue(1);
      break;
    case 'prev':
      await previousTrack();
      break;
    case 'seek':
      await seekToPositionSec(action.positionSec);
      break;
  }
};

const mediaBridge = new MacMediaBridge((action) => {
  handleMediaBridgeCommand(action).catch(() => {});
});

function getCurrentPositionMs(): number {
  if (!currentTrack) return 0;
  let pos: number;
  if (lastAudioClockSec !== null) {
    const liveDeltaMs =
      playerState === 'playing' && lastAudioClockAtMs > 0
        ? Math.min(350, Math.max(0, Date.now() - lastAudioClockAtMs))
        : 0;
    pos = seekOriginMs + Math.round(lastAudioClockSec * 1000) + liveDeltaMs;
  } else {
    // Hold at basePosMs until ffplay actually begins outputting CoreAudio samples
    pos = basePosMs;
  }
  if (currentTrack.durationMs > 0 && pos > currentTrack.durationMs) {
    pos = currentTrack.durationMs;
  }
  return Math.max(0, Math.floor(pos));
}

function buildTrackInfo(): TrackInfo | null {
  if (!currentTrack) return null;
  const durationMs = currentTrack.durationMs || 0;
  const posMs = getCurrentPositionMs();
  const positionSec = Math.floor(posMs / 1000);
  const durationSec = Math.floor(durationMs / 1000);
  const progressPercent = durationMs > 0 ? Math.min(100, (posMs / durationMs) * 100) : 0;

  return {
    id: currentTrack.id,
    name: currentTrack.name,
    artist: currentTrack.artist,
    album: currentTrack.album,
    durationMs,
    durationFormatted: formatStandaloneTime(durationSec),
    positionSec,
    positionMs: posMs,
    positionFormatted: formatStandaloneTime(positionSec),
    progressPercent,
    volume,
    state: playerState,
    isRepeating,
    isShuffling,
    spotifyUrl: currentTrack.spotifyUrl || currentTrack.id,
    artworkUrl: currentTrack.artworkUrl,
    contextUri: currentTrack.contextUri,
  };
}

function persistSession(): void {
  if (!currentTrack) return;
  saveLastSession({
    trackUri: currentTrack.id,
    trackName: currentTrack.name,
    artist: currentTrack.artist,
    album: currentTrack.album,
    positionMs: getCurrentPositionMs(),
    durationMs: currentTrack.durationMs,
    ...(currentTrack.contextUri ? { contextUri: currentTrack.contextUri } : {}),
    source: 'standalone',
    pendingAppSync: true,
  });
}

function killFfplay(): void {
  if (!ffplayChild && !ffmpegChild) return;
  intentionalKill = true;
  const play = ffplayChild;
  const dec = ffmpegChild;
  ffplayChild = null;
  ffmpegChild = null;
  if (dec) {
    try {
      dec.kill('SIGCONT');
    } catch {}
    try {
      dec.kill('SIGKILL');
    } catch {}
  }
  if (play) {
    try {
      play.kill('SIGCONT');
    } catch {}
    try {
      play.kill('SIGKILL');
    } catch {}
  }
}

function prewarmTrackStream(item: StandaloneTrackMeta | undefined): void {
  if (!item || item.streamUrl || prewarmingTracks.has(item)) return;
  prewarmingTracks.add(item);
  resolveAudioStream(item.name, item.artist, { durationMs: item.durationMs })
    .then((res) => {
      if (!('error' in res)) {
        item.streamUrl = res.streamUrl;
        if (res.durationMs) {
          item.streamDurationMs = res.durationMs;
          if (!item.durationMs) {
            item.durationMs = res.durationMs;
          }
        }
      }
    })
    .catch(() => {})
    .finally(() => {
      prewarmingTracks.delete(item);
    });
}

function getOrPlanNextIndex(): number {
  if (queue.length <= 1) return 0;
  if (forwardStack.length > 0) {
    return forwardStack[forwardStack.length - 1];
  }
  if (isShuffling) {
    if (
      plannedShuffleNextIndex === null ||
      plannedShuffleNextIndex < 0 ||
      plannedShuffleNextIndex >= queue.length ||
      plannedShuffleNextIndex === queueIndex
    ) {
      let pick = queueIndex;
      for (let i = 0; i < 4 && pick === queueIndex; i++) {
        pick = Math.floor(Math.random() * queue.length);
      }
      plannedShuffleNextIndex = pick;
    }
    return plannedShuffleNextIndex;
  }
  return (queueIndex + 1) % queue.length;
}

async function startFfplayAt(
  positionMs: number,
  options?: { preserveRecoveryCount?: boolean; generation?: number }
): Promise<boolean> {
  if (!currentTrack || !currentTrack.streamUrl) return false;
  if (typeof options?.generation === 'number' && options.generation !== playbackGeneration) {
    return false;
  }
  const ffplay = getFfplayPath();
  if (!ffplay) return false;

  if (!options?.preserveRecoveryCount) {
    recoveryAttempts = 0;
  }

  const gen = typeof options?.generation === 'number' ? options.generation : ++playbackGeneration;
  killFfplay();
  const bridgePid = mediaBridge.getPid();
  killOrphanedStandalonePlayers(process.pid, bridgePid ? [bridgePid] : undefined);
  basePosMs = Math.max(0, positionMs);
  const posSec = basePosMs > 0 ? Number((basePosMs / 1000).toFixed(2)) : 0;
  seekOriginMs = Math.round(posSec * 1000);
  pausedAtMs = 0;
  lastAudioClockSec = null;
  lastAudioClockAtMs = 0;

  let hadStreamError = false;
  let hadHttp403 = false;
  intentionalKill = false;
  const spawnedAtMs = Date.now();
  const handleStreamStderr = (tag: string, chunk: Buffer) => {
    const msg = chunk.toString().trim();
    if (!msg) return;
    console.error(tag, msg);
    if (/403|forbidden|partial file|connection reset|invalid data|error in the pull|ends prematurely|i\/o error|io error|timed out/i.test(msg)) {
      hadStreamError = true;
    }
    if (/403|forbidden/i.test(msg)) {
      hadHttp403 = true;
    }
  };

  const ffmpeg = getFfmpegPath();
  let dec: ChildProcess | null = null;
  let child: ChildProcess;

  if (ffmpeg) {
    // Decode + loudnorm in ffmpeg piped to WAV so ffplay plays 100% to true EOF (never drops loudnorm's 3s tail buffer)
    dec = spawn(ffmpeg, buildFfmpegDecoderArgs(currentTrack.streamUrl, posSec, volume), {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    dec.stderr?.on('data', (chunk) => handleStreamStderr('[ffmpeg]', chunk));
    dec.on('error', () => {
      hadStreamError = true;
    });
    dec.on('exit', (decCode) => {
      if (ffmpegChild === dec) ffmpegChild = null;
      if (!intentionalKill && decCode !== 0 && decCode !== null) {
        hadStreamError = true;
      }
    });
    ffmpegChild = dec;
    child = spawn(ffplay, buildFfplayPipeArgs(), {
      stdio: [dec.stdout ?? 'ignore', 'ignore', 'pipe'],
    });
    dec.stdout?.on('error', () => {});
  } else {
    const args = buildFfplayArgs(currentTrack.streamUrl, posSec, volume);
    child = spawn(ffplay, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
  }

  child.stderr?.on('data', (chunk) => {
    const raw = chunk.toString();
    const clockSec = parseFfplayClockSec(raw);
    if (clockSec !== null && !intentionalKill && ffplayChild === child) {
      const wasUnset = lastAudioClockSec === null;
      lastAudioClockSec = clockSec;
      lastAudioClockAtMs = Date.now();
      if (wasUnset) {
        syncMediaBridge();
      }
      return;
    }
    // Ignore benign stats-only carriage-return frames
    if (/^\s*(?:nan|\-?\d+\.\d+)\s+(?:M-A|A-V|:)/.test(raw)) return;
    handleStreamStderr('[ffplay]', chunk);
  });
  ffplayChild = child;
  playerState = 'playing';
  startedAtMs = spawnedAtMs;
  persistSession();
  syncMediaBridge();

  // Pre-warm upcoming next and previous tracks in background for instant skipping
  if (queue.length > 1) {
    prewarmTrackStream(queue[getOrPlanNextIndex()]);
    if (historyStack.length > 0) {
      prewarmTrackStream(queue[historyStack[historyStack.length - 1]]);
    }
  }

  child.on('exit', async (code) => {
    if (ffplayChild !== child) return;
    ffplayChild = null;
    if (dec && ffmpegChild === dec) {
      ffmpegChild = null;
      try {
        dec.kill('SIGKILL');
      } catch {}
    }
    if (intentionalKill) {
      intentionalKill = false;
      return;
    }

    const exitedAtMs = getCurrentPositionMs();
    const durMs = currentTrack?.durationMs || 0;
    const streamDurMs = currentTrack?.streamDurationMs;
    const survivedMs = Date.now() - spawnedAtMs;
    if (survivedMs > 15_000 && !hadStreamError) {
      recoveryAttempts = 0;
    }

    if (isNaturalTrackEnd(code, exitedAtMs, durMs, hadStreamError, streamDurMs)) {
      recoveryAttempts = 0;
      if (repeatMode === 'track' && currentTrack) {
        await startFfplayAt(0);
      } else if (queue.length > 1) {
        if (repeatMode === 'off' && !isShuffling && queueIndex >= queue.length - 1) {
          playerState = 'stopped';
          basePosMs = 0;
          startedAtMs = 0;
          persistSession();
        } else {
          await advanceQueue(1);
        }
      } else {
        playerState = 'stopped';
        basePosMs = 0;
        startedAtMs = 0;
        persistSession();
        syncMediaBridge();
      }
      return;
    }

    // Premature stream disconnect/error: recover from exact cutoff position instead of restarting from 0
    if (currentTrack && recoveryAttempts < 3) {
      recoveryAttempts++;
      basePosMs = exitedAtMs;
      startedAtMs = 0;
      const trackSnapshot = currentTrack;
      if (hadHttp403 || recoveryAttempts >= 2) {
        invalidateStreamCache(trackSnapshot.name, trackSnapshot.artist);
        const refreshed = await resolveAudioStream(trackSnapshot.name, trackSnapshot.artist, {
          forceRefresh: true,
          durationMs: trackSnapshot.durationMs,
        }).catch(() => null);
        if (currentTrack !== trackSnapshot) return;
        if (refreshed && !('error' in refreshed)) {
          trackSnapshot.streamUrl = refreshed.streamUrl;
          if (!trackSnapshot.durationMs && refreshed.durationMs) {
            trackSnapshot.durationMs = refreshed.durationMs;
          }
        }
      }
      await new Promise((r) => setTimeout(r, 350 * recoveryAttempts));
      if (
        gen !== playbackGeneration ||
        watcherStopped ||
        isHandingOff ||
        playerState === 'paused' ||
        currentTrack !== trackSnapshot ||
        ffplayChild
      ) {
        return;
      }
      await startFfplayAt(exitedAtMs, { preserveRecoveryCount: true, generation: gen });
      return;
    }

    playerState = 'paused';
    basePosMs = exitedAtMs;
    startedAtMs = 0;
    persistSession();
    syncMediaBridge();
  });

  return true;
}

function pauseCurrentTrack(): void {
  ++playbackGeneration;
  if (playerState === 'playing') {
    basePosMs = getCurrentPositionMs();
    seekOriginMs = basePosMs;
    startedAtMs = 0;
    pausedAtMs = Date.now();
    lastAudioClockSec = null;
    lastAudioClockAtMs = 0;
    playerState = 'paused';
    // Cleanly tear down ffmpeg/ffplay instead of SIGSTOP so long pauses never cause
    // stale CoreAudio silence or av_gettime_relative() clock jumps that rush lyrics.
    killFfplay();
    persistSession();
    syncMediaBridge();
  }
}

async function resumeCurrentTrack(requestedVolume?: unknown): Promise<boolean> {
  const nextVol =
    typeof requestedVolume === 'number'
      ? Math.max(0, Math.min(100, Math.round(requestedVolume)))
      : (() => {
          const latestCfg = loadConfig();
          return typeof latestCfg.volume === 'number' && !latestCfg.volumeDirtyForApp
            ? Math.max(0, Math.min(100, Math.round(latestCfg.volume)))
            : volume;
        })();
  volume = nextVol;
  if (!currentTrack) return false;

  const pausedDurationMs = pausedAtMs > 0 ? Date.now() - pausedAtMs : 0;
  pausedAtMs = 0;
  const shouldRefreshStream = !currentTrack.streamUrl || pausedDurationMs >= 10 * 60_000;

  if (shouldRefreshStream) {
    if (pausedDurationMs >= 10 * 60_000) {
      invalidateStreamCache(currentTrack.name, currentTrack.artist);
    }
    const trackSnapshot = currentTrack;
    const refreshed = await resolveAudioStream(trackSnapshot.name, trackSnapshot.artist, {
      forceRefresh: pausedDurationMs >= 10 * 60_000,
      durationMs: trackSnapshot.durationMs,
    }).catch(() => null);
    if (currentTrack !== trackSnapshot) return false;
    if (refreshed && !('error' in refreshed)) {
      trackSnapshot.streamUrl = refreshed.streamUrl;
      if (refreshed.durationMs) {
        trackSnapshot.streamDurationMs = refreshed.durationMs;
        if (!trackSnapshot.durationMs) {
          trackSnapshot.durationMs = refreshed.durationMs;
        }
      }
    }
  }

  return startFfplayAt(basePosMs);
}

async function toggleCurrentTrack(): Promise<boolean> {
  if (playerState === 'playing') {
    pauseCurrentTrack();
    return true;
  }
  if (currentTrack) {
    return resumeCurrentTrack();
  }
  return false;
}

async function seekToPositionSec(targetSec: number): Promise<void> {
  const clampedSec = Math.max(0, Number(targetSec) || 0);
  const targetMs = clampedSec * 1000;
  const clampedMs =
    currentTrack && currentTrack.durationMs > 0
      ? Math.min(currentTrack.durationMs, targetMs)
      : targetMs;

  if (playerState === 'playing') {
    await startFfplayAt(clampedMs);
  } else {
    killFfplay();
    basePosMs = clampedMs;
    seekOriginMs = clampedMs;
    startedAtMs = 0;
    lastAudioClockSec = null;
    lastAudioClockAtMs = 0;
    persistSession();
    syncMediaBridge();
  }
}

async function previousTrack(): Promise<boolean> {
  if (getCurrentPositionMs() > 3500 && currentTrack) {
    return startFfplayAt(0);
  }
  return advanceQueue(-1);
}

async function advanceQueue(delta: number): Promise<boolean> {
  if (queue.length === 0) return false;
  const gen = ++playbackGeneration;
  const preferredShuffle = delta > 0 ? plannedShuffleNextIndex : null;
  plannedShuffleNextIndex = null;
  queueIndex = stepQueueIndex(
    queue.length,
    queueIndex,
    delta,
    isShuffling,
    historyStack,
    forwardStack,
    preferredShuffle
  );

  const nextMeta = queue[queueIndex];
  if (!nextMeta) return false;

  if (!nextMeta.streamUrl) {
    const resolved = await resolveAudioStream(nextMeta.name, nextMeta.artist, {
      durationMs: nextMeta.durationMs,
    });
    if (gen !== playbackGeneration || 'error' in resolved) return false;
    nextMeta.streamUrl = resolved.streamUrl;
    if (resolved.durationMs) {
      nextMeta.streamDurationMs = resolved.durationMs;
      if (!nextMeta.durationMs) {
        nextMeta.durationMs = resolved.durationMs;
      }
    }
  }

  if (gen !== playbackGeneration) return false;
  currentTrack = nextMeta;

  // Ensure real Spotify URI is resolved for accurate handoff if user opens Spotify.app later
  if (!nextMeta.id.startsWith('spotify:track:') && nextMeta.name) {
    resolveSpotifyUri(nextMeta.name, nextMeta.artist)
      .then((resolvedUri) => {
        if (resolvedUri && nextMeta === currentTrack) {
          nextMeta.id = resolvedUri;
          nextMeta.spotifyUrl = resolvedUri;
          persistSession();
        }
      })
      .catch(() => {});
  }

  return startFfplayAt(0, { generation: gen });
}

function readJsonBody(req: http.IncomingMessage): Promise<any> {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    });
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: any): void {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  if (req.headers['x-daemon-token'] !== token) {
    return sendJson(res, 403, { error: 'Forbidden' });
  }

  const url = req.url || '/';

  if (req.method === 'GET' && url === '/state') {
    return sendJson(res, 200, {
      running: true,
      track: buildTrackInfo(),
      queueLength: queue.length,
      queueIndex,
    });
  }

  if (req.method === 'POST' && url === '/play') {
    const body = await readJsonBody(req);
    const meta: StandaloneTrackMeta | undefined = body.track;
    if (!meta || !meta.streamUrl) {
      return sendJson(res, 400, { success: false, error: 'Missing track or streamUrl' });
    }
    currentTrack = meta;
    historyStack = [];
    forwardStack = [];
    plannedShuffleNextIndex = null;
    if (Array.isArray(body.queue) && body.queue.length > 0) {
      queue = body.queue;
      const idx = queue.findIndex((item) => item.id === meta.id || (item.name === meta.name && item.artist === meta.artist));
      queueIndex = typeof body.queueIndex === 'number' ? body.queueIndex : Math.max(0, idx);
    } else {
      queue = [meta];
      queueIndex = 0;
    }
    const latestCfg = loadConfig();
    if (!latestCfg.settingsDirtyForApp) {
      isShuffling = Boolean(latestCfg.isShuffling);
      isRepeating = Boolean(latestCfg.isRepeating);
      repeatMode = latestCfg.repeatMode || (isRepeating ? 'context' : 'off');
    }
    if (typeof body.volume === 'number') {
      volume = Math.max(0, Math.min(100, Math.round(body.volume)));
    } else if (typeof latestCfg.volume === 'number') {
      volume = Math.max(0, Math.min(100, Math.round(latestCfg.volume)));
    }
    const ok = await startFfplayAt(body.positionMs || 0);
    return sendJson(res, ok ? 200 : 500, { success: ok, track: buildTrackInfo() });
  }

  if (req.method === 'POST' && url === '/pause') {
    pauseCurrentTrack();
    return sendJson(res, 200, { success: true, track: buildTrackInfo() });
  }

  if (req.method === 'POST' && url === '/resume') {
    const body = await readJsonBody(req);
    if (playerState === 'playing') {
      return sendJson(res, 200, { success: true, track: buildTrackInfo() });
    }
    if (currentTrack) {
      const ok = await resumeCurrentTrack(body.volume);
      return sendJson(res, ok ? 200 : 500, { success: ok, track: buildTrackInfo() });
    }
    return sendJson(res, 404, { success: false, error: 'No active track' });
  }

  if (req.method === 'POST' && url === '/toggle') {
    if (playerState === 'playing' || currentTrack) {
      const ok = await toggleCurrentTrack();
      return sendJson(res, ok ? 200 : 500, { success: ok, track: buildTrackInfo() });
    }
    return sendJson(res, 404, { success: false });
  }

  if (req.method === 'POST' && url === '/seek') {
    const body = await readJsonBody(req);
    await seekToPositionSec(Number(body.positionSec) || 0);
    return sendJson(res, 200, { success: true, track: buildTrackInfo() });
  }

  if (req.method === 'POST' && url === '/volume') {
    const body = await readJsonBody(req);
    const newVol = Math.max(0, Math.min(100, Math.round(Number(body.volume) || 0)));
    volume = newVol;
    saveConfig({ volume: newVol, volumeDirtyForApp: true });
    if (playerState === 'playing' && currentTrack) {
      const curPos = getCurrentPositionMs();
      await startFfplayAt(curPos);
    }
    return sendJson(res, 200, { success: true, volume, track: buildTrackInfo() });
  }

  if (req.method === 'POST' && url === '/update-meta') {
    const body = await readJsonBody(req);
    if (currentTrack && body.id) {
      currentTrack.id = body.id;
      if (body.spotifyUrl) currentTrack.spotifyUrl = body.spotifyUrl;
      persistSession();
    }
    return sendJson(res, 200, { success: true });
  }

  if (req.method === 'POST' && url === '/next') {
    const ok = await advanceQueue(1);
    return sendJson(res, ok ? 200 : 400, { success: ok, track: buildTrackInfo() });
  }

  if (req.method === 'POST' && url === '/previous') {
    const ok = await previousTrack();
    return sendJson(res, ok ? 200 : 400, { success: ok, track: buildTrackInfo() });
  }

  if (req.method === 'POST' && url === '/shuffle') {
    const body = await readJsonBody(req);
    isShuffling = body.enabled !== undefined ? Boolean(body.enabled) : !isShuffling;
    plannedShuffleNextIndex = null;
    if (queue.length > 1) {
      prewarmTrackStream(queue[getOrPlanNextIndex()]);
    }
    saveConfig({ isShuffling, settingsDirtyForApp: true });
    return sendJson(res, 200, { success: true, isShuffling });
  }

  if (req.method === 'POST' && url === '/repeat') {
    const body = await readJsonBody(req);
    isRepeating = body.enabled !== undefined ? Boolean(body.enabled) : !isRepeating;
    repeatMode = isRepeating ? (queue.length > 1 ? 'context' : 'track') : 'off';
    saveConfig({ isRepeating, repeatMode, settingsDirtyForApp: true });
    return sendJson(res, 200, { success: true, isRepeating, repeatMode });
  }

  if (req.method === 'POST' && url === '/stop') {
    ++playbackGeneration;
    watcherStopped = true;
    if (watcherTimer) {
      clearTimeout(watcherTimer);
      watcherTimer = null;
    }
    persistSession();
    killFfplay();
    try {
      if (fs.existsSync(daemonInfoFile)) fs.unlinkSync(daemonInfoFile);
    } catch {}
    sendJson(res, 200, { success: true });
    setTimeout(() => process.exit(0), 50);
    return;
  }

  return sendJson(res, 404, { error: 'Not found' });
});

let watcherStopped = false;
let watcherTimer: NodeJS.Timeout | null = null;
let isHandingOff = false;
let watcherTick = 0;

async function checkSpotifyAndHandoff(): Promise<void> {
  if (watcherStopped || isHandingOff) return;

  try {
    const presence = await getSpotifyAppPresence();
    if (!presence.running) {
      return; // Spotify.app is closed
    }

    const shouldHandoff =
      getHeadlessMode() === 'total' || !presence.launchedMinimized || presence.windowCount > 0 || presence.appIsPlaying;

    if (!shouldHandoff) {
      return;
    }

    if (!acquireHandoffLock()) {
      // Another caller (e.g. CLI command) is already handing off; silence ffplay and let it finish
      killFfplay();
      return;
    }

    isHandingOff = true;
    watcherStopped = true;
    if (watcherTimer) {
      clearTimeout(watcherTimer);
      watcherTimer = null;
    }

    const wasPlaying = playerState === 'playing';
    const handoffTrack = currentTrack ? { ...currentTrack } : null;
    const handoffPosSec = Math.floor(getCurrentPositionMs() / 1000);
    const cfg = loadConfig();

    // Immediately silence ffplay and release Now Playing focus before Spotify.app takes over
    mediaBridge.stop();
    killFfplay();

    try {
      await handoffToSpotifyApp({
        trackUri: handoffTrack?.id,
        contextUri: handoffTrack?.contextUri,
        trackName: handoffTrack?.name,
        artist: handoffTrack?.artist,
        album: handoffTrack?.album,
        durationMs: handoffTrack?.durationMs,
        positionSec: handoffPosSec,
        shouldPlay: wasPlaying && Boolean(handoffTrack),
        volume,
        volumeDirty: Boolean(cfg.volumeDirtyForApp),
        isShuffling,
        isRepeating,
        settingsDirty: Boolean(cfg.settingsDirtyForApp),
      });
    } finally {
      releaseHandoffLock();
    }

    cleanup(true);
    process.exit(0);
  } catch (err: any) {
    console.error('[spotifyAppWatcher]', err?.message || err);
    isHandingOff = false;
  }
}

function scheduleWatcher() {
  if (watcherStopped) return;
  watcherTimer = setTimeout(async () => {
    watcherTick++;
    if (watcherTick % 2 === 0 && playerState === 'playing' && !isHandingOff) {
      persistSession();
    }
    await checkSpotifyAndHandoff();
    scheduleWatcher();
  }, 500);
  watcherTimer.unref();
}
scheduleWatcher();

function cleanup(skipSessionPersist = false) {
  ++playbackGeneration;
  watcherStopped = true;
  if (watcherTimer) {
    clearTimeout(watcherTimer);
    watcherTimer = null;
  }
  mediaBridge.stop();
  if (!skipSessionPersist) {
    persistSession();
  }
  killFfplay();
  try {
    if (fs.existsSync(daemonInfoFile)) fs.unlinkSync(daemonInfoFile);
  } catch {}
}

process.on('SIGTERM', () => {
  cleanup();
  process.exit(0);
});
process.on('SIGINT', () => {
  cleanup();
  process.exit(0);
});
process.on('SIGHUP', () => {
  cleanup();
  process.exit(0);
});
process.on('uncaughtException', (err) => {
  console.error('[uncaughtException]', err);
  cleanup();
  process.exit(1);
});

server.listen(0, '127.0.0.1', () => {
  const addr = server.address();
  if (addr && typeof addr === 'object') {
    fs.writeFileSync(
      daemonInfoFile,
      JSON.stringify({ pid: process.pid, port: addr.port, token, version: getStandaloneWorkerVersion() }),
      'utf8'
    );
  }
  ensureMediaBridgeBinary().catch(() => {});
});
