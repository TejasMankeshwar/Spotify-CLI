import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSpotifyContextUri } from '../src/spotify/search.ts';
import { loadLastSession, saveLastSession } from '../src/config.ts';
import {
  getStandaloneStatus,
  isStandaloneSupported,
  getHeadlessMode,
  setHeadlessMode,
} from '../src/spotify/player.ts';
import { parseMediaBridgeCommand, MacMediaBridge } from '../src/spotify/media-bridge.ts';
import {
  toPerceptualGain,
  isNaturalTrackEnd,
  buildFfplayArgs,
  buildFfmpegDecoderArgs,
  parseFfplayClockSec,
  stepQueueIndex,
  selectBestYouTubeCandidate,
  acquireHandoffLock,
  isHandoffInProgress,
  releaseHandoffLock,
  shouldKillOrphanedProcess,
} from '../src/spotify/standalone.ts';

test('standalone headless engine detects ffplay and yt-dlp binaries cleanly', () => {
  const status = getStandaloneStatus();
  assert.equal(typeof status.running, 'boolean');
  assert.equal(isStandaloneSupported(), Boolean(status.ffplayPath));
  assert.ok(status.ffplayPath && status.ffplayPath.includes('ffplay'));
});

test('headless mode can switch cleanly between total and pseudo', async () => {
  const orig = getHeadlessMode();
  await setHeadlessMode('pseudo');
  assert.equal(getHeadlessMode(), 'pseudo');
  await setHeadlessMode('total');
  assert.equal(getHeadlessMode(), 'total');
  await setHeadlessMode(orig);
  assert.equal(getHeadlessMode(), orig);
});

test('toPerceptualGain maps 0-100 volume onto Spotify-aligned logarithmic gain', () => {
  assert.equal(toPerceptualGain(0), 0);
  assert.equal(toPerceptualGain(100), 1);
  assert.ok(toPerceptualGain(50) < 0.25 && toPerceptualGain(50) > 0.1);
  assert.ok(toPerceptualGain(65) > toPerceptualGain(50));
  assert.ok(toPerceptualGain(65) < 0.4);
});

test('PlaybackSession clears stale contextUri on track change and handoff lock coordinates callers', async () => {
  const original = loadLastSession();

  saveLastSession({
    trackUri: 'spotify:track:4DpNNXFMMxQEKl7r0ykkWA',
    trackName: 'Play Date',
    artist: 'Melanie Martinez',
    album: 'Cry Baby',
    contextUri: 'spotify:album:5JpH5T1sCYnUyZD6TM0QaY',
    positionMs: 45000,
    durationMs: 180000,
    source: 'applescript',
    pendingAppSync: false,
  });

  saveLastSession({
    trackUri: 'spotify:track:3U1WcMJWGIVIDU5OIEjAvX',
    trackName: 'Mat Jao',
    artist: 'AUR',
    album: 'Safarnama',
    positionMs: 90000,
    durationMs: 297941,
    source: 'standalone',
    pendingAppSync: true,
  });

  const switched = loadLastSession();
  assert.equal(switched?.trackUri, 'spotify:track:3U1WcMJWGIVIDU5OIEjAvX');
  assert.equal(switched?.contextUri, undefined);
  assert.equal(switched?.source, 'standalone');
  assert.equal(switched?.pendingAppSync, true);

  releaseHandoffLock();
  for (let i = 0; i < 30 && isHandoffInProgress(); i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(acquireHandoffLock(), true);
  assert.equal(isHandoffInProgress(), true);
  assert.equal(acquireHandoffLock(), false);
  releaseHandoffLock();
  assert.equal(isHandoffInProgress(), false);

  if (original) {
    saveLastSession(original);
  }
});

test('isNaturalTrackEnd and buildFfplayArgs protect against premature mid-song restarts', () => {
  assert.equal(isNaturalTrackEnd(0, 90_000, 298_000, false), false);
  assert.equal(isNaturalTrackEnd(0, 4_000, 0, true), false);
  assert.equal(isNaturalTrackEnd(0, 296_500, 298_000, true), true);
  assert.equal(isNaturalTrackEnd(0, 190_000, 200_000, true), false);
  assert.equal(isNaturalTrackEnd(0, 285_000, 298_000, false), false);
  assert.equal(isNaturalTrackEnd(0, 294_500, 298_000, false), true);

  const httpsArgs = buildFfplayArgs('https://example.com/audio.m4a', 120, 65);
  assert.ok(httpsArgs.includes('-reconnect'));
  assert.ok(httpsArgs.includes('-reconnect_streamed'));
  assert.ok(httpsArgs.includes('-reconnect_on_network_error'));
  assert.ok(httpsArgs.includes('-ss') && httpsArgs.includes('120'));

  const localArgs = buildFfplayArgs('/tmp/local.wav', 0, 65);
  assert.equal(localArgs.includes('-reconnect'), false);
});

test('selectBestYouTubeCandidate matches true artist over same-titled popular hits', () => {
  const chosen = selectBestYouTubeCandidate(
    [
      {
        id: 'lXqvdKl3S2k',
        title: 'Tum Se (Full Audio): Shahid Kapoor, Kriti Sanon | Sachin-Jigar,Raghav Chaitanya',
        channel: 'T-Series',
        durationSec: 264,
      },
      {
        id: 'cover123',
        title: 'AUR - Tum Se (Slowed + Reverb)',
        channel: 'RandomLoFi',
        durationSec: 310,
      },
      {
        id: 'XyDd-bk2QTU',
        title: 'AUR - Tum Se | تم سے (Official Music Video)',
        channel: 'AUR',
        durationSec: 283,
      },
    ],
    'Tum Se',
    'AUR',
    283_000
  );
  assert.equal(chosen?.id, 'XyDd-bk2QTU');

  const pl = parseSpotifyContextUri('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M?si=abc');
  assert.equal(pl?.kind, 'playlist');
  assert.equal(pl?.uri, 'spotify:playlist:37i9dQZF1DXcBWIGoYBM5M');
});

test('PlaybackSession retains playlist context and queue across applescript track advance', () => {
  const original = loadLastSession();

  saveLastSession({
    trackUri: 'spotify:track:111',
    trackName: 'Song A',
    artist: 'AUR',
    album: 'Playlist Album',
    contextUri: 'spotify:playlist:abc123',
    queueTracks: [
      { id: 'spotify:track:111', name: 'Song A', artist: 'AUR', album: 'Playlist Album', durationMs: 200000 },
      { id: 'spotify:track:222', name: 'Song B', artist: 'AUR', album: 'Playlist Album', durationMs: 210000 },
    ],
    positionMs: 120000,
    durationMs: 200000,
    source: 'applescript',
    pendingAppSync: false,
  });

  saveLastSession({
    trackUri: 'spotify:track:222',
    trackName: 'Song B',
    artist: 'AUR',
    album: 'Playlist Album',
    positionMs: 2000,
    durationMs: 210000,
    source: 'applescript',
    pendingAppSync: false,
  });

  const updated = loadLastSession();
  assert.equal(updated?.contextUri, 'spotify:playlist:abc123');
  assert.equal(updated?.queueTracks?.length, 2);

  saveLastSession({
    trackUri: 'spotify:track:999',
    trackName: 'Unrelated Song',
    artist: 'Other',
    album: 'Other',
    positionMs: 1000,
    durationMs: 190000,
    source: 'applescript',
    pendingAppSync: false,
  });
  const jumped = loadLastSession();
  assert.equal(jumped?.contextUri, undefined);
  assert.equal(jumped?.queueTracks, undefined);

  const col = parseSpotifyContextUri('spotify:user:tejas:collection');
  assert.equal(col?.kind, 'collection');

  const safarnama = selectBestYouTubeCandidate(
    [
      {
        id: 'oeg2UDKGTxA',
        title: 'Lucky Ali - Kitni Haseen Zindagi | Farmhouse Frames S1 | 2025',
        channel: 'Lucky Ali',
        durationSec: 275,
      },
      {
        id: 'safarnama_ok',
        title: 'Safarnama FULL AUDIO Song | Tamasha | Ranbir Kapoor | T-Series',
        channel: 'T-Series',
        durationSec: 252,
      },
    ],
    'Safarnama',
    'Lucky Ali',
    250_000
  );
  assert.equal(safarnama?.id, 'safarnama_ok');

  const kesariya = selectBestYouTubeCandidate(
    [
      {
        id: 'mv_short',
        title: 'Kesariya - Brahmāstra | Pritam | Arijit Singh | 4K Music Video',
        channel: 'Sony Music India',
        durationSec: 173,
      },
      {
        id: 'film_ver',
        title: 'Kesariya (Film Version) | Brahmāstra | Pritam | Arijit',
        channel: 'Pritam',
        durationSec: 286,
      },
      {
        id: 'orig_audio',
        title: 'Kesariya (Audio) | Brahmāstra | Pritam | Arijit Singh',
        channel: 'Sony Music India',
        durationSec: 268,
      },
    ],
    'Kesariya',
    'Pritam',
    268_165
  );
  assert.equal(kesariya?.id, 'orig_audio');

  // Primary-title & phonetic spelling preference: never pick a dubbed version matching only the subtitle
  const dildaara = selectBestYouTubeCandidate(
    [
      {
        id: 'jPI9y5FKMZ4',
        title: "Stand By Me (O' Praanamaa)",
        channel: 'Vishal-Shekhar - Topic',
        durationSec: 250,
      },
      {
        id: '7oNlWVjbT7g',
        title: 'Dildara (Stand By Me) | Ra.One | Shafqat Amanat Ali | Audio Song',
        channel: 'Chaha Khari Media - Music',
        durationSec: 249,
      },
    ],
    'Dildaara (Stand By Me)',
    'Vishal-Shekhar, Shafqat Amanat Ali, Kumaar',
    249_660
  );
  assert.equal(dildaara?.id, '7oNlWVjbT7g');

  if (original) {
    saveLastSession(original);
  }
});

test('stepQueueIndex returns to exact previous track on backward navigation even when shuffling', () => {
  const history: number[] = [];
  const forward: number[] = [];

  const idx1 = stepQueueIndex(10, 0, 1, true, history, forward);
  assert.notEqual(idx1, 0);
  const idx2 = stepQueueIndex(10, idx1, 1, true, history, forward);
  assert.notEqual(idx2, idx1);

  const back1 = stepQueueIndex(10, idx2, -1, true, history, forward);
  assert.equal(back1, idx1);
  const back2 = stepQueueIndex(10, back1, -1, true, history, forward);
  assert.equal(back2, 0);

  assert.equal(stepQueueIndex(10, back2, 1, true, history, forward), idx1);
  assert.equal(stepQueueIndex(10, idx1, 1, true, history, forward), idx2);
  assert.equal(stepQueueIndex(5, 0, -1, true, [], []), 4);
});

test('stepQueueIndex honors valid preferredShuffleNext for pre-warmed skips', () => {
  const history: number[] = [];
  const forward: number[] = [];
  const picked = stepQueueIndex(10, 2, 1, true, history, forward, 7);
  assert.equal(picked, 7);
  assert.deepEqual(history, [2]);

  const fallback = stepQueueIndex(5, 2, 1, true, [], [], 2);
  assert.notEqual(fallback, 2);
});

test('parseMediaBridgeCommand validates AirPods and macOS MediaRemote trigger messages', () => {
  assert.deepEqual(parseMediaBridgeCommand('{"cmd":"toggle"}'), { cmd: 'toggle' });
  assert.deepEqual(parseMediaBridgeCommand('{"cmd":"play"}'), { cmd: 'play' });
  assert.deepEqual(parseMediaBridgeCommand('{"cmd":"pause"}'), { cmd: 'pause' });
  assert.deepEqual(parseMediaBridgeCommand('{"cmd":"next"}'), { cmd: 'next' });
  assert.deepEqual(parseMediaBridgeCommand('{"cmd":"prev"}'), { cmd: 'prev' });
  assert.deepEqual(parseMediaBridgeCommand('{"cmd":"seek","positionSec":42.5}'), {
    cmd: 'seek',
    positionSec: 42.5,
  });
  assert.equal(parseMediaBridgeCommand('invalid json'), null);
  assert.equal(parseMediaBridgeCommand('{"cmd":"unknown"}'), null);
});

test('shouldKillOrphanedProcess preserves active worker MediaBridge while reaping orphans', () => {
  const workerPid = 42000;
  const bridgePid = 42005;
  const bridgeCmd = '/Users/me/.config/spotify-cli/bin/SpotifyCLI.app/Contents/MacOS/spotify-cli-media';
  const ffplayCmd = '/opt/homebrew/bin/ffplay -nodisp -af loudnorm=I=-14:TP=-1.5:LRA=11 https://example.com';

  assert.equal(shouldKillOrphanedProcess(workerPid, 1, 'node standalone-worker.ts', workerPid, [bridgePid], 99999), null);
  assert.equal(shouldKillOrphanedProcess(bridgePid, workerPid, bridgeCmd, workerPid, [bridgePid], 99999), null);
  assert.equal(shouldKillOrphanedProcess(42006, workerPid, bridgeCmd, workerPid, undefined, 99999), null);

  assert.equal(shouldKillOrphanedProcess(43001, 1, bridgeCmd, workerPid, [bridgePid], 99999), 'SIGTERM');
  assert.equal(shouldKillOrphanedProcess(43002, 1, ffplayCmd, workerPid, [bridgePid], 99999), 'SIGKILL');
  assert.equal(shouldKillOrphanedProcess(43003, 1, 'node /path/standalone-worker.ts', workerPid, [bridgePid], 99999), 'SIGTERM');

  assert.equal(shouldKillOrphanedProcess(43004, 1, '/opt/homebrew/bin/ffplay preview.mp3', workerPid, [bridgePid], 99999), null);
});

test('MacMediaBridge absorbs EPIPE/closed child pipe without throwing', async () => {
  const bridge = new MacMediaBridge(() => {});
  await bridge.update({ state: 'stopped' });
  bridge.stop();
  assert.equal(bridge.getPid(), undefined);
});

test('parseFfplayClockSec tracks live audio clock and buildFfmpegDecoderArgs configures WAV loudnorm pipe', () => {
  assert.equal(parseFfplayClockSec('    nan    :  0.000 fd=   0 aq=    0KB \r'), null);
  assert.equal(parseFfplayClockSec('  -0.01 M-A:  0.000 fd=   0 aq=    9KB \r'), 0);
  assert.equal(parseFfplayClockSec('  42.73 M-A:  0.000 fd=   0 aq=    9KB \r  42.77 M-A:  0.000 fd=   0 aq=    9KB \r'), 42.77);

  const decArgs = buildFfmpegDecoderArgs('https://example.com/stream.m4a', 42, 70);
  assert.ok(decArgs.includes('-reconnect'));
  assert.ok(decArgs.includes('-ss') && decArgs.includes('42'));
  assert.ok(decArgs.includes('-f') && decArgs.includes('wav') && decArgs.includes('pipe:1'));
});
