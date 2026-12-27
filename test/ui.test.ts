import test from 'node:test';
import assert from 'node:assert/strict';
import { setTheme, getTheme } from '../src/theme.ts';
import { renderTrackCard, renderCompactTicker } from '../src/ui/card.ts';
import { renderProgressBar, renderVolumeBar } from '../src/ui/progress.ts';
import { stripAnsi } from '../src/ui/ansi.ts';
import { renderBanner, applyGradient, DEFAULT_GRADIENT_STOPS } from '../src/ui/banner.ts';
import { formatLiveActionFooter } from '../src/ui/spinner.ts';
import type { TrackInfo } from '../src/spotify/types.ts';

const mockTrack: TrackInfo = {
  id: 'spotify:track:2OBofMJx94NryV2SK8p8Zf',
  name: 'Bohemian Rhapsody - Remastered 2011',
  artist: 'Queen',
  album: 'A Night At The Opera (Deluxe Edition)',
  durationMs: 354000,
  durationFormatted: '05:54',
  positionSec: 142,
  positionFormatted: '02:22',
  progressPercent: 40.1,
  volume: 75,
  state: 'playing',
  isRepeating: false,
  isShuffling: true,
  spotifyUrl: 'https://open.spotify.com/track/2OBofMJx94NryV2SK8p8Zf',
};

test('Progress bar renders correct width and components', () => {
  const bar = renderProgressBar({ currentSec: 50, totalSec: 100, width: 20 });
  const raw = stripAnsi(bar);
  assert.equal(raw.length, 20);
  assert.ok(raw.includes('●'));
});

test('Volume bar renders percentage and visual segments', () => {
  const volBar = renderVolumeBar(80, 10);
  const raw = stripAnsi(volBar);
  assert.ok(raw.includes('80%'));
  assert.ok(raw.includes('■'));
});

test('Track card renders accurately in Spotify theme (default)', () => {
  setTheme('spotify');
  const card = renderTrackCard(mockTrack);
  const raw = stripAnsi(card);

  assert.ok(raw.includes('Spotify Player'));
  assert.ok(raw.includes('PLAYING'));
  assert.ok(raw.includes('Bohemian Rhapsody'));
  assert.ok(raw.includes('Queen'));
  assert.equal(getTheme().name, 'spotify');
});

test('Track card renders accurately in Celestial theme', () => {
  setTheme('celestial');
  const card = renderTrackCard(mockTrack);
  const raw = stripAnsi(card);

  assert.ok(raw.includes('Spotify Player'));
  assert.ok(raw.includes('PLAYING'));
  assert.ok(raw.includes('Bohemian Rhapsody'));
  assert.ok(raw.includes('Queen'));
  assert.ok(raw.includes('02:22 / 05:54'));
  assert.ok(raw.includes('75%'));
  assert.ok(raw.includes('ON'));
  assert.ok(raw.includes('OFF'));
});

test('Track card renders accurately in Amber theme', () => {
  setTheme('amber');
  const card = renderTrackCard(mockTrack);
  const raw = stripAnsi(card);

  assert.ok(raw.includes('Spotify Player'));
  assert.ok(raw.includes('PLAYING'));
  assert.ok(raw.includes('Bohemian Rhapsody'));
});

test('Compact ticker format matches CLI aesthetics', () => {
  const ticker = renderCompactTicker(mockTrack);
  const raw = stripAnsi(ticker);
  assert.ok(raw.includes('Bohemian Rhapsody'));
  assert.ok(raw.includes('Queen'));
  assert.ok(raw.includes('[02:22/05:54]'));
  assert.ok(raw.includes('75%'));
});

test('renderBanner generates gradient banner with Leaf Green, Bottle Green and White', () => {
  const banner = renderBanner();
  assert.ok(banner.length > 0);
  const raw = stripAnsi(banner);
  assert.ok(raw.includes('██') || raw.includes('___'));

  const testLines = ['SPOTIFY-CLI'];
  const colored = applyGradient(testLines, DEFAULT_GRADIENT_STOPS, 0.15, true);
  assert.ok(colored.includes('\x1b[38;2;'));
});

test('formatLiveActionFooter renders spinner + elapsed time when busy and idle hints otherwise', () => {
  const idle = stripAnsi(formatLiveActionFooter(null, 0, '[Space: Play/Pause]'));
  assert.ok(idle.includes('[Space: Play/Pause]'));

  const busy = stripAnsi(
    formatLiveActionFooter(
      { label: 'Skipping to next track…', startedAt: Date.now() - 1300, tone: 'busy' },
      1,
      '[Space: Play/Pause]'
    )
  );
  assert.ok(busy.includes('⠙'));
  assert.ok(busy.includes('Skipping to next track…'));
  assert.ok(/\(\d+\.\ds\)/.test(busy));

  const err = stripAnsi(formatLiveActionFooter({ label: 'No next track', startedAt: Date.now(), tone: 'err' }, 0, 'idle'));
  assert.ok(err.includes('✖') && err.includes('No next track'));
});
