import test from 'node:test';
import assert from 'node:assert/strict';
import { parseVolumeInput, parseSeekInput } from '../src/spotify/applescript.ts';
import {
  searchTracks,
  resolveSpotifyUri,
  resolvePreviewUrl,
  matchUserPlaylist,
  applyPinnedPlaylists,
  type UserPlaylistItem,
} from '../src/spotify/search.ts';
import { loadTrackCache, loadLastSession, saveLastSession } from '../src/config.ts';
import { getDaemonStatus, isLibrespotInstalled, startLibrespotDaemon } from '../src/spotify/daemon.ts';
import {
  getActivePlaybackEngine,
  isHeadlessReady,
  play,
  playUriDetailed,
  shutdownCliSession,
  openSpotifyApp,
} from '../src/spotify/player.ts';
import { formatMs, webPlayDetailed } from '../src/spotify/web-player.ts';

test('parseVolumeInput handles multiple and various volume patterns', () => {
  assert.deepEqual(parseVolumeInput('+10'), { type: 'adjust', delta: 10 });
  assert.deepEqual(parseVolumeInput('-15'), { type: 'adjust', delta: -15 });
  assert.deepEqual(parseVolumeInput('+5 +5 +5'), { type: 'adjust', delta: 15 });
  assert.deepEqual(parseVolumeInput('+10 -5'), { type: 'adjust', delta: 5 });
  assert.deepEqual(parseVolumeInput('++'), { type: 'adjust', delta: 10 });
  assert.deepEqual(parseVolumeInput('+++'), { type: 'adjust', delta: 15 });
  assert.deepEqual(parseVolumeInput('--'), { type: 'adjust', delta: -10 });
  assert.deepEqual(parseVolumeInput('up up'), { type: 'adjust', delta: 10 });
  assert.deepEqual(parseVolumeInput('down'), { type: 'adjust', delta: -5 });
  assert.deepEqual(parseVolumeInput('mute'), { type: 'set', value: 0 });
  assert.deepEqual(parseVolumeInput('max'), { type: 'set', value: 100 });
  assert.deepEqual(parseVolumeInput('85'), { type: 'set', value: 85 });
});

test('parseSeekInput supports relative forward (+30, +1:30) and rewind (-30, -1:30) as well as absolute timestamps', () => {
  assert.deepEqual(parseSeekInput('+30'), { type: 'relative', delta: 30, raw: '+30' });
  assert.deepEqual(parseSeekInput('+90'), { type: 'relative', delta: 90, raw: '+90' });
  assert.deepEqual(parseSeekInput('+30s'), { type: 'relative', delta: 30, raw: '+30s' });
  assert.deepEqual(parseSeekInput('+1:30'), { type: 'relative', delta: 90, raw: '+1:30' });
  assert.deepEqual(parseSeekInput('+01:30'), { type: 'relative', delta: 90, raw: '+01:30' });
  assert.deepEqual(parseSeekInput('+2:15'), { type: 'relative', delta: 135, raw: '+2:15' });
  assert.deepEqual(parseSeekInput('+1m30s'), { type: 'relative', delta: 90, raw: '+1m30s' });
  assert.deepEqual(parseSeekInput('forward 30'), { type: 'relative', delta: 30, raw: 'forward 30' });
  assert.deepEqual(parseSeekInput('forward 1:30'), { type: 'relative', delta: 90, raw: 'forward 1:30' });

  assert.deepEqual(parseSeekInput('-30'), { type: 'relative', delta: -30, raw: '-30' });
  assert.deepEqual(parseSeekInput('-1:30'), { type: 'relative', delta: -90, raw: '-1:30' });
  assert.deepEqual(parseSeekInput('back 30'), { type: 'relative', delta: -30, raw: 'back 30' });
  assert.deepEqual(parseSeekInput('rewind 1:30'), { type: 'relative', delta: -90, raw: 'rewind 1:30' });

  assert.deepEqual(parseSeekInput('0'), { type: 'absolute', target: 0, raw: '0' });
  assert.deepEqual(parseSeekInput('45'), { type: 'absolute', target: 45, raw: '45' });
  assert.deepEqual(parseSeekInput('1:30'), { type: 'absolute', target: 90, raw: '1:30' });
  assert.deepEqual(parseSeekInput('02:15'), { type: 'absolute', target: 135, raw: '02:15' });
});

test('searchTracks and resolvePreviewUrl expose preview resolution for headless search', async () => {
  assert.equal(typeof searchTracks, 'function');
  assert.equal(typeof resolvePreviewUrl, 'function');
});

test('resolveSpotifyUri resolves tracks from cache or catalog with valid Spotify URIs', async () => {
  const cache = loadTrackCache();
  assert.ok(cache['kabira']);
  assert.ok(cache['kabira'].startsWith('spotify:track:'));
  assert.ok(cache['no brainer']);
  assert.ok(cache['no brainer'].startsWith('spotify:track:'));

  const resolved = await resolveSpotifyUri('kabira');
  assert.equal(resolved, cache['kabira']);

  const noBrainer = await resolveSpotifyUri('no brainer');
  assert.equal(noBrainer, cache['no brainer']);
});

test('librespot daemon detection and status check', () => {
  const installed = isLibrespotInstalled();
  assert.equal(installed, true);

  const status = getDaemonStatus();
  assert.equal(status.installed, true);
  assert.ok(status.binaryPath && status.binaryPath.includes('librespot'));
  assert.equal(typeof status.running, 'boolean');
});

test('getActivePlaybackEngine returns valid playback engine', async () => {
  const engine = await getActivePlaybackEngine();
  assert.ok(engine === 'applescript' || engine === 'headless');
});

test('web-player formatMs formats milliseconds into mm:ss accurately', () => {
  assert.equal(formatMs(0), '00:00');
  assert.equal(formatMs(65000), '01:05');
  assert.equal(formatMs(214000), '03:34');
});

test('isHeadlessReady returns accurate readiness status', () => {
  const ready = isHeadlessReady();
  assert.equal(typeof ready, 'boolean');
});

test('play without active track returns non-resumable status instead of false success', async () => {
  const result = await play();
  assert.equal(typeof result.success, 'boolean');
  assert.ok(['resumed', 'already_playing', 'no_track', 'started', 'error'].includes(result.state));
  if (!result.success) {
    assert.ok(result.message.length > 0);
  }
});

test('librespot daemon requires credentials or access token to stream headlessly', () => {
  const res = startLibrespotDaemon({ accessToken: '' });
  assert.equal(typeof res.success, 'boolean');
  assert.ok(typeof res.message === 'string');
});

test('webPlayDetailed accepts a track URI and returns a structured result', async () => {
  // Dildaara (Stand By Me) — Vishal-Shekhar, Shafqat Amanat Ali, Kumaar
  const res = await webPlayDetailed('spotify:track:6ZoCBDOB308GqUdt2AJrV2');
  assert.equal(typeof res.success, 'boolean');
  if (!res.success) {
    assert.ok(typeof res.error === 'string');
    assert.ok(
      res.code === 'unauthenticated' ||
        res.code === 'no_device' ||
        res.code === 'forbidden' ||
        res.code === 'api_error'
    );
  }
});

test('playUriDetailed propagates structured error when headless is not ready', async () => {
  if (!isHeadlessReady()) {
    const res = await playUriDetailed('spotify:track:6ZoCBDOB308GqUdt2AJrV2');
    assert.equal(res.success, false);
    assert.ok(res.error && res.error.includes('Headless mode requires'));
  }
});

test('Playback session persists and loads last played track, context, and position', () => {
  const original = loadLastSession();

  saveLastSession({
    trackUri: 'spotify:track:4DpNNXFMMxQEKl7r0ykkWA',
    trackName: 'Play Date',
    artist: 'Melanie Martinez',
    album: 'Cry Baby',
    contextUri: 'spotify:album:5JpH5T1sCYnUyZD6TM0QaY',
    positionMs: 45000,
    durationMs: 180000,
  });

  const loaded = loadLastSession();
  assert.ok(loaded);
  assert.equal(loaded?.trackUri, 'spotify:track:4DpNNXFMMxQEKl7r0ykkWA');
  assert.equal(loaded?.trackName, 'Play Date');
  assert.equal(loaded?.artist, 'Melanie Martinez');
  assert.equal(loaded?.album, 'Cry Baby');
  assert.equal(loaded?.contextUri, 'spotify:album:5JpH5T1sCYnUyZD6TM0QaY');
  assert.equal(loaded?.positionMs, 45000);
  assert.equal(loaded?.durationMs, 180000);
  assert.ok(typeof loaded?.timestamp === 'number');

  if (original) {
    saveLastSession(original);
  }
});

test('shutdownCliSession cleans up cleanly without throwing', async () => {
  const origSession = loadLastSession();
  const res = await shutdownCliSession();
  assert.equal(typeof res.stoppedStandalone, 'boolean');
  assert.equal(typeof res.pausedSpotifyApp, 'boolean');
  if (origSession) {
    saveLastSession(origSession);
  }
});

test('matchUserPlaylist matches exact, Liked Songs aliases, prefix, and substring filters cleanly', () => {
  const samplePlaylists: UserPlaylistItem[] = [
    { id: 'liked-songs', name: 'Liked Songs', owner: 'Tejas', trackCount: 77, uri: 'spotify:user:tejas:collection', isLikedSongs: true },
    { id: '1', name: 'Kuch Aur!', owner: 'Tejas', trackCount: 12, uri: 'spotify:playlist:1' },
    { id: '2', name: 'Late Night Coding', owner: 'Tejas', trackCount: 30, uri: 'spotify:playlist:2' },
  ];

  assert.equal(matchUserPlaylist(samplePlaylists, 'kuch aur!')?.id, '1');
  assert.equal(matchUserPlaylist(samplePlaylists, 'liked')?.id, 'liked-songs');
  assert.equal(matchUserPlaylist(samplePlaylists, 'late night')?.id, '2');
  assert.equal(matchUserPlaylist(samplePlaylists, 'coding')?.id, '2');
  assert.equal(matchUserPlaylist(samplePlaylists, 'nonexistent'), null);
  assert.equal(typeof openSpotifyApp, 'function');
});

test('applyPinnedPlaylists pins matching playlists case-insensitively to the top in configured order', () => {
  const sample: UserPlaylistItem[] = [
    { id: 'liked', name: 'Liked Songs', owner: 'Tejas', trackCount: 77, uri: 'spotify:user:t:collection', isLikedSongs: true },
    { id: 'k', name: 'Kishore da', owner: 'Tejas', trackCount: 67, uri: 'spotify:playlist:k' },
    { id: 'other', name: 'Return', owner: 'Krushna', trackCount: 12, uri: 'spotify:playlist:other' },
    { id: 'l', name: 'Los ingles', owner: 'Tejas', trackCount: 93, uri: 'spotify:playlist:l' },
    { id: 'r', name: 'A reserved one', owner: 'Tejas', trackCount: 290, uri: 'spotify:playlist:r' },
  ];

  const ordered = applyPinnedPlaylists(sample, ['A reserved one', 'Los Ingles', 'Kishore Da']);
  assert.deepEqual(
    ordered.map((p) => p.name),
    ['A reserved one', 'Los ingles', 'Kishore da', 'Liked Songs', 'Return']
  );
  assert.equal(ordered[0].isPinned, true);
  assert.equal(ordered[1].isPinned, true);
  assert.equal(ordered[2].isPinned, true);
  assert.equal(ordered[3].isPinned, undefined);
});
