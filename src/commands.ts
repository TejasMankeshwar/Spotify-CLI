import {
  getTrackInfo,
  play,
  pause,
  togglePlay,
  next,
  previous,
  setVolume,
  adjustVolume,
  parseVolumeInput,
  seek,
  seekRelative,
  parseSeekInput,
  formatTime,
  setShuffle,
  setRepeat,
  playSearch,
  playUriDetailed,
  isSpotifyRunning,
  getActivePlaybackEngine,
  stopLibrespotDaemon,
  startLibrespotInteractiveAuth,
  isHeadlessReady,
  getSpotifyWindowCount,
  getStandaloneStatus,
  ensureStandaloneDaemon,
  stopStandaloneDaemon,
  getHeadlessMode,
  setHeadlessMode,
  openSpotifyApp,
} from './spotify/player.ts';
import { fetchLyrics, parseLyricsMode } from './spotify/lyrics.ts';
import { getSpotifyApiToken, getUserPlaylists, matchUserPlaylist } from './spotify/search.ts';
import { renderTrackCard, renderCompactTicker } from './ui/card.ts';
import { createSpinner } from './ui/spinner.ts';
import { runLiveHUD } from './ui/live-ticker.ts';
import { runDynamicLyrics, prepareLyricsLines } from './ui/dynamic-lyrics.ts';
import { runSearchPicker } from './ui/search-picker.ts';
import { promptSelect } from './ui/selector.ts';
import { bold } from './ui/ansi.ts';
import { saveConfig } from './config.ts';
import { getTheme } from './theme.ts';
import type { SearchResultItem } from './spotify/search.ts';
import type { TrackInfo } from './spotify/types.ts';

export interface CommandHooks {
  interactive?: boolean;
  ask?: (prompt: string) => Promise<string>;
  beforeRawMode?: () => void;
  afterRawMode?: () => void;
}

export interface CommandOutcome {
  handled: boolean;
  exitCode?: number;
}

async function waitForPlayingTrack(attempts = 4, intervalMs = 250): Promise<TrackInfo | null> {
  let info: TrackInfo | null = null;
  for (let i = 0; i < attempts; i++) {
    await new Promise((r) => setTimeout(r, intervalMs));
    info = await getTrackInfo();
    if (info && info.state === 'playing') break;
  }
  return info;
}

export async function ensurePlaybackReady(hooks: CommandHooks = {}): Promise<boolean> {
  const theme = getTheme();
  const isAppRunning = await isSpotifyRunning();
  if (isAppRunning || isHeadlessReady()) {
    return true;
  }

  process.stdout.write(`\n  ${theme.paused('✖')} Spotify desktop app is not running, and Headless mode is not linked.\n`);
  process.stdout.write(`  ${theme.muted('To stream music without the Spotify app, authenticate once with Spotify Premium.')}\n\n`);

  if (hooks.interactive && hooks.ask) {
    const ans = await hooks.ask(`  ${theme.primary('✦')} Authenticate Spotify Premium now in browser? (Y/n): `);
    if (!ans || ans.trim().toLowerCase() === 'y' || ans.trim().toLowerCase() === 'yes') {
      const spinner = createSpinner('Starting Spotify authentication...').start();
      const authRes = await startLibrespotInteractiveAuth();
      if (authRes.success) {
        spinner.succeed(authRes.message);
        return true;
      }
      spinner.fail(authRes.message);
    }
    return false;
  }

  process.stdout.write(`    ${theme.primary('spotify auth')}\n\n`);
  return false;
}

export async function playTargetAndRender(
  target: string,
  hooks: CommandHooks = {}
): Promise<boolean> {
  const theme = getTheme();
  if (!(await ensurePlaybackReady(hooks))) {
    return false;
  }

  const spinner = createSpinner(`Searching and playing "${target}"...`).start();
  let ok = false;
  if (target.startsWith('spotify:') || /open\.spotify\.com\/(track|playlist|album)\//i.test(target)) {
    const res = await playUriDetailed(target);
    ok = res.success;
    if (res.success) {
      spinner.succeed(`Playing: ${theme.primary(target)}`);
    } else {
      spinner.fail(`Could not play: ${theme.primary(target)}. ${res.error || ''}`);
    }
  } else {
    const res = await playSearch(target);
    ok = res.success;
    if (res.success) {
      spinner.succeed(`Playing: ${theme.primary(res.trackName)}`);
    } else {
      spinner.fail(`Could not play: ${theme.primary(res.trackName || target)}. ${res.error || `Try: /search ${target}`}`);
    }
  }

  if (!ok) return false;

  const info = await waitForPlayingTrack(4, 250);
  if (info && (info.state === 'playing' || !hooks.interactive)) {
    process.stdout.write('\n' + renderTrackCard(info) + '\n\n');
  }
  return true;
}

export async function playSearchSelection(
  selected: SearchResultItem,
  hooks: CommandHooks = {}
): Promise<boolean> {
  const theme = getTheme();
  if (!(await ensurePlaybackReady(hooks))) {
    return false;
  }

  const spinner = createSpinner(`Playing "${selected.name}"...`).start();
  let ok = false;
  if (selected.uri) {
    const res = await playUriDetailed(selected.uri, true, true, {
      name: selected.name,
      artist: selected.artist,
      album: selected.album,
      durationMs: selected.durationMs,
    });
    ok = res.success;
    if (res.success) {
      spinner.succeed(`Playing: ${theme.primary(selected.name)} by ${theme.secondary(selected.artist)}`);
    } else {
      spinner.fail(`Could not play: ${theme.primary(selected.name)}. ${res.error || ''}`);
    }
  } else {
    const res = await playSearch(`${selected.name} ${selected.artist}`);
    ok = res.success;
    if (res.success) {
      spinner.succeed(`Playing: ${theme.primary(res.trackName)}`);
    } else {
      spinner.fail(`Could not play: ${theme.primary(selected.name)}. ${res.error || ''}`);
    }
  }

  if (!ok) return false;

  const info = await waitForPlayingTrack(4, 250);
  if (info && (info.state === 'playing' || !hooks.interactive)) {
    process.stdout.write('\n' + renderTrackCard(info) + '\n\n');
  }
  return true;
}

/**
 * Executes playback, status, lyrics, daemon, engine, and auth commands shared
 * between the interactive REPL (`repl.ts`) and one-shot CLI (`index.ts`).
 */
export async function executeSharedCommand(
  rawCmd: string,
  args: string,
  rawArgs: string[] = [],
  hooks: CommandHooks = {}
): Promise<CommandOutcome> {
  const cmd = rawCmd.replace(/^\//, '').toLowerCase();
  const theme = getTheme();

  switch (cmd) {
    case 'now':
    case 'status':
    case 'current':
    case 'track':
    case 'song':
    case 'info':
    case 'np': {
      const spinner = createSpinner('Fetching playback status...').start();
      const info = await getTrackInfo();
      if (!info) {
        spinner.fail('Spotify is not running or no active track is loaded.');
        return { handled: true, exitCode: 1 };
      }
      spinner.stop();
      process.stdout.write('\n' + renderTrackCard(info) + '\n\n');
      return { handled: true, exitCode: 0 };
    }

    case 'ticker':
    case 'compact': {
      const info = await getTrackInfo();
      if (!info) {
        process.stdout.write(`  ${theme.muted('Spotify is idle.')}\n\n`);
        return { handled: true, exitCode: 1 };
      }
      process.stdout.write(`  ${renderCompactTicker(info)}\n\n`);
      return { handled: true, exitCode: 0 };
    }

    case 'watch':
    case 'live':
    case 'hud': {
      hooks.beforeRawMode?.();
      await runLiveHUD();
      hooks.afterRawMode?.();
      return { handled: true, exitCode: 0 };
    }

    case 'open':
    case 'app': {
      const spinner = createSpinner('Opening Spotify Desktop App...').start();
      const res = await openSpotifyApp();
      if (res.handedOff && res.track) {
        spinner.succeed(
          `Opened Spotify Desktop App (synced: ${theme.primary(res.track.name)} by ${theme.secondary(res.track.artist)}).`
        );
      } else {
        spinner.succeed('Opened Spotify Desktop App.');
      }
      if (res.track) {
        process.stdout.write(`  ${renderCompactTicker(res.track)}\n\n`);
      }
      return { handled: true, exitCode: 0 };
    }

    case 'playlists':
    case 'playlist':
    case 'pl': {
      const spinner = createSpinner('Fetching your playlists...').start();
      let playlists = await getUserPlaylists();

      if (playlists === null) {
        spinner.fail('Spotify account authentication is required to access your playlists.');
        if (hooks.interactive && hooks.ask) {
          const ans = await hooks.ask(`  ${theme.primary('✦')} Authenticate Spotify in browser now? (Y/n): `);
          if (!ans || ans.trim().toLowerCase() === 'y' || ans.trim().toLowerCase() === 'yes') {
            const authSpinner = createSpinner('Starting Spotify authentication...').start();
            const authRes = await startLibrespotInteractiveAuth();
            if (authRes.success) {
              authSpinner.succeed(authRes.message);
              const retrySpinner = createSpinner('Fetching your playlists...').start();
              playlists = await getUserPlaylists();
              retrySpinner.stop();
            } else {
              authSpinner.fail(authRes.message);
              return { handled: true, exitCode: 1 };
            }
          }
        } else {
          process.stdout.write(`  ${theme.muted('Run')} ${theme.primary('spotify auth')} ${theme.muted('to link your Spotify account.')}\n\n`);
          return { handled: true, exitCode: 1 };
        }
      } else {
        spinner.stop();
      }

      if (!playlists || playlists.length === 0) {
        process.stdout.write(`  ${theme.muted('No saved or created playlists found.')}\n\n`);
        return { handled: true, exitCode: 0 };
      }

      const filter = args.trim();
      if (filter) {
        const matched = matchUserPlaylist(playlists, filter);
        if (!matched) {
          process.stdout.write(
            `  ${theme.paused('✖')} No playlist matching "${filter}". Type ${theme.primary('/playlists')} to browse.\n\n`
          );
          return { handled: true, exitCode: 1 };
        }
        process.stdout.write(
          `  ${theme.playing('▶')} Switching to playlist: ${bold(theme.primary(matched.name))} ${theme.muted(`(${matched.trackCount} tracks · ${matched.owner})`)}\n`
        );
        const ok = await playTargetAndRender(matched.uri, hooks);
        return { handled: true, exitCode: ok ? 0 : 1 };
      }

      if (hooks.interactive) {
        let chosen: (typeof playlists)[number] | null = null;
        hooks.beforeRawMode?.();
        try {
          chosen = await promptSelect(
            `Select Playlist (${playlists.length} saved/created):`,
            playlists.map((p) => ({
              title: p.isPinned
                ? `★ ${p.isLikedSongs ? '♥ ' : ''}${p.name}`
                : p.isLikedSongs
                ? `♥ ${p.name}`
                : p.name,
              subtitle: `${p.trackCount} tracks · ${p.owner}${p.isPinned ? ' · Pinned' : ''}`,
              value: p,
            }))
          );
        } finally {
          hooks.afterRawMode?.();
        }

        if (!chosen) {
          return { handled: true, exitCode: 0 };
        }
        process.stdout.write(
          `  ${theme.playing('▶')} Switching to playlist: ${bold(theme.primary(chosen.name))} ${theme.muted(`(${chosen.trackCount} tracks · ${chosen.owner})`)}\n`
        );
        const ok = await playTargetAndRender(chosen.uri, hooks);
        return { handled: true, exitCode: ok ? 0 : 1 };
      }

      process.stdout.write(`\n  ${theme.primary(theme.symbol)} ${bold(theme.heading(`Your Playlists (${playlists.length})`))}\n\n`);
      playlists.forEach((p, idx) => {
        const label = p.isPinned
          ? `★ ${p.isLikedSongs ? '♥ ' : ''}${p.name}`
          : p.isLikedSongs
          ? `♥ ${p.name}`
          : p.name;
        process.stdout.write(
          `  ${theme.muted(`${(idx + 1).toString().padStart(2, ' ')}.`)} ${theme.text(label)} ${theme.muted(`(${p.trackCount} tracks · ${p.owner})`)}\n`
        );
      });
      process.stdout.write(`\n  ${theme.muted('Switch via:')} ${theme.primary('spotify playlists <name>')}\n\n`);
      return { handled: true, exitCode: 0 };
    }

    case 'play':
    case 'resume': {
      let target = args.trim();
      if (!target) {
        const spinner = createSpinner('Resuming playback...').start();
        const result = await play();
        if (result.success) {
          spinner.succeed(result.message);
          const info = result.track || (await getTrackInfo());
          if (info) {
            process.stdout.write(`  ${renderCompactTicker(info)}\n\n`);
          }
          return { handled: true, exitCode: 0 };
        }
        if (!hooks.interactive || !hooks.ask) {
          spinner.fail(result.message);
          process.stdout.write(`Usage: spotify play <song title, artist, or album>\n`);
          return { handled: true, exitCode: 1 };
        }
        spinner.stop();
        const query = await hooks.ask(`  ${theme.primary(theme.symbol)} Enter song title, artist, or album: `);
        if (!query || !query.trim()) {
          return { handled: true, exitCode: 0 };
        }
        target = query.trim();
      }

      const ok = await playTargetAndRender(target, hooks);
      return { handled: true, exitCode: ok ? 0 : 1 };
    }

    case 'search':
    case 'find': {
      if (!args) {
        process.stdout.write(
          hooks.interactive
            ? `  ${theme.muted('Usage: /search <song, artist, or album>')}\n\n`
            : `Usage: spotify search <song title, artist, or album>\n`
        );
        return { handled: true, exitCode: 1 };
      }

      hooks.beforeRawMode?.();
      const selected = await runSearchPicker(args);
      hooks.afterRawMode?.();

      if (!selected) {
        return { handled: true, exitCode: 0 };
      }
      const ok = await playSearchSelection(selected, hooks);
      return { handled: true, exitCode: ok ? 0 : 1 };
    }

    case 'pause':
    case 'stop': {
      const spinner = createSpinner('Pausing playback...').start();
      const ok = await pause();
      if (ok) {
        spinner.succeed('Playback paused.');
      } else {
        spinner.info('No active playback to pause.');
      }
      return { handled: true, exitCode: 0 };
    }

    case 'toggle':
    case ' ': {
      const spinner = createSpinner('Toggling playback...').start();
      await togglePlay();
      spinner.stop();
      const info = await getTrackInfo();
      if (info) {
        process.stdout.write(`  ${renderCompactTicker(info)}\n\n`);
      }
      return { handled: true, exitCode: 0 };
    }

    case 'next':
    case 'n':
    case 'skip':
    case 'forward': {
      const spinner = createSpinner('Skipping to next track...').start();
      const ok = await next();
      if (!ok) {
        spinner.fail('Could not skip to next track.');
        return { handled: true, exitCode: 1 };
      }
      spinner.succeed('Skipped.');
      await new Promise((r) => setTimeout(r, 350));
      const info = await getTrackInfo();
      if (info) {
        process.stdout.write(`  ${renderCompactTicker(info)}\n\n`);
      }
      return { handled: true, exitCode: 0 };
    }

    case 'prev':
    case 'previous':
    case 'p':
    case 'back': {
      const spinner = createSpinner('Going to previous track...').start();
      const ok = await previous();
      if (!ok) {
        spinner.fail('Could not go to previous track.');
        return { handled: true, exitCode: 1 };
      }
      spinner.succeed('Previous track.');
      await new Promise((r) => setTimeout(r, 350));
      const info = await getTrackInfo();
      if (info) {
        process.stdout.write(`  ${renderCompactTicker(info)}\n\n`);
      }
      return { handled: true, exitCode: 0 };
    }

    case 'replay':
    case 'restart': {
      await seek(0);
      process.stdout.write(`  ${theme.playing('✔')} Replayed track from beginning.\n\n`);
      return { handled: true, exitCode: 0 };
    }

    case 'vol':
    case 'volume':
    case 'v': {
      if (!args) {
        const info = await getTrackInfo();
        const current = info?.volume ?? 50;
        process.stdout.write(`  🔊 Volume: ${theme.primary(`${current}%`)}\n\n`);
        return { handled: true, exitCode: 0 };
      }

      const instruction = parseVolumeInput(args);
      const spinner = createSpinner('Adjusting volume...').start();
      const newVol =
        instruction.type === 'adjust'
          ? await adjustVolume(instruction.delta)
          : await setVolume(instruction.value);
      spinner.stop();
      process.stdout.write(`  🔊 Volume set to ${theme.primary(`${newVol}%`)}\n\n`);
      return { handled: true, exitCode: 0 };
    }

    case 'seek': {
      if (!args) {
        process.stdout.write(`  ${theme.muted('Usage: /seek <+sec|-sec|+mm:ss|-mm:ss> (e.g. /seek +30, /seek +1:30, /seek 02:00)')}\n\n`);
        return { handled: true, exitCode: 1 };
      }

      const instruction = parseSeekInput(args);
      const spinner = createSpinner('Seeking playback...').start();
      if (instruction.type === 'relative') {
        const res = await seekRelative(instruction.delta);
        spinner.stop();
        const signStr = instruction.delta >= 0 ? `+${formatTime(instruction.delta)}` : `-${formatTime(Math.abs(instruction.delta))}`;
        const durSuffix = res.durationSec > 0 ? ` / ${res.durationFormatted}` : '';
        process.stdout.write(
          `  ${theme.primary(theme.symbol)} Seeked ${theme.primary(signStr)} → ${theme.text(res.positionFormatted)}${theme.muted(durSuffix)}\n\n`
        );
      } else {
        const res = await seek(instruction.target);
        spinner.stop();
        const durSuffix = res.durationSec > 0 ? ` / ${res.durationFormatted}` : '';
        process.stdout.write(
          `  ${theme.primary(theme.symbol)} Jumped to ${theme.text(res.positionFormatted)}${theme.muted(durSuffix)}\n\n`
        );
      }
      return { handled: true, exitCode: 0 };
    }

    case 'shuffle': {
      const enabled = args ? args === 'on' || args === 'true' : undefined;
      const state = await setShuffle(enabled);
      process.stdout.write(`  🔀 Shuffle is now ${state ? theme.playing('ON') : theme.muted('OFF')}\n\n`);
      return { handled: true, exitCode: 0 };
    }

    case 'repeat': {
      const enabled = args ? args === 'on' || args === 'true' : undefined;
      const state = await setRepeat(enabled);
      process.stdout.write(`  🔁 Repeat is now ${state ? theme.playing('ON') : theme.muted('OFF')}\n\n`);
      return { handled: true, exitCode: 0 };
    }

    case 'lyrics':
    case 'words': {
      const mode = parseLyricsMode(args);
      if (mode === 'dynamic') {
        hooks.beforeRawMode?.();
        await runDynamicLyrics();
        hooks.afterRawMode?.();
        return { handled: true, exitCode: 0 };
      }

      const spinner = createSpinner('Fetching lyrics...').start();
      const info = await getTrackInfo();
      if (!info) {
        spinner.fail('No track currently playing.');
        return { handled: true, exitCode: 1 };
      }

      const durSec = info.durationMs > 0 ? info.durationMs / 1000 : 180;
      const lyrics = await fetchLyrics(info.name, info.artist, info.durationMs > 0 ? Math.round(durSec) : undefined);
      if (!lyrics || lyrics.lines.length === 0) {
        spinner.fail(`No lyrics found for "${info.name}" by ${info.artist}.`);
        return { handled: true, exitCode: 1 };
      }

      const linesToDisplay = prepareLyricsLines(lyrics, durSec);
      const romanizedBadge = lyrics.transliterated ? ` ${theme.muted('[Romanized]')}` : '';
      spinner.succeed(
        `Lyrics for ${theme.heading(lyrics.trackName)} by ${theme.secondary(lyrics.artistName)}${romanizedBadge}:`
      );
      process.stdout.write('\n');

      for (const line of linesToDisplay) {
        process.stdout.write(`  ${theme.muted(`[${line.timeFormatted}]`)}  ${line.text ? theme.text(line.text) : ''}\n`);
      }
      process.stdout.write('\n');
      process.stdout.write(
        `  ${theme.muted('💡 Tip: Type')} ${theme.primary('/lyrics -d')} ${theme.muted('for live 4-line dynamic lyrics.')}\n\n`
      );
      return { handled: true, exitCode: 0 };
    }

    case 'share':
    case 'link':
    case 'url': {
      const info = await getTrackInfo();
      if (!info || !info.spotifyUrl) {
        process.stdout.write(`  ${theme.paused('No track playing or link available.')}\n\n`);
        return { handled: true, exitCode: 1 };
      }
      process.stdout.write(`  🔗 Link: ${theme.primary(info.spotifyUrl)}\n\n`);
      return { handled: true, exitCode: 0 };
    }

    case 'engine': {
      const arg = args.toLowerCase().trim();
      if (arg === 'total' || arg === 'standalone' || arg === 'ffplay' || arg === 'full') {
        await setHeadlessMode('total');
        process.stdout.write(`  ${theme.playing('✔')} Switched to ${bold('Total Headless Mode')} ${theme.muted('(100% standalone ffplay · Never opens Spotify.app)')}\n\n`);
        return { handled: true, exitCode: 0 };
      }
      if (arg === 'pseudo' || arg === 'minimized' || arg === 'spotify' || arg === 'app') {
        await setHeadlessMode('pseudo');
        process.stdout.write(`  ${theme.playing('✔')} Switched to ${bold('Pseudo Headless Mode')} ${theme.muted('(Minimized 0-window Spotify.app · Instant native audio)')}\n\n`);
        return { handled: true, exitCode: 0 };
      }
      if (hooks.interactive && (arg === 'select' || arg === 'switch' || arg === 'choose')) {
        hooks.beforeRawMode?.();
        const chosen = await promptSelect<'total' | 'pseudo'>('Select Headless Playback Mode:', [
          {
            title: 'TOTAL HEADLESS (Standalone)',
            subtitle: 'ffplay + yt-dlp · Never launches Spotify.app · 0 Dock icons',
            value: 'total',
          },
          {
            title: 'PSEUDO HEADLESS (Minimized Spotify)',
            subtitle: 'Hidden 0-window Spotify.app · Instant start · Native Spotify volume',
            value: 'pseudo',
          },
        ]);
        hooks.afterRawMode?.();
        if (chosen) {
          await setHeadlessMode(chosen);
          const desc =
            chosen === 'total'
              ? '100% standalone ffplay · Never opens Spotify.app'
              : 'Minimized 0-window Spotify.app · Instant native audio';
          process.stdout.write(`  ${theme.playing('✔')} Switched to ${bold(chosen.toUpperCase() + ' Headless Mode')} ${theme.muted(`(${desc})`)}\n\n`);
        }
        return { handled: true, exitCode: 0 };
      }

      const engine = await getActivePlaybackEngine();
      const mode = getHeadlessMode();
      const sStatus = getStandaloneStatus();
      const winCount = await getSpotifyWindowCount();
      process.stdout.write(`\n  ${theme.primary(theme.symbol)} ${bold(theme.heading('Playback Engine Status'))}\n`);
      process.stdout.write(
        `  Setting:  ${theme.secondary(mode === 'total' ? 'TOTAL HEADLESS (Standalone ffplay)' : 'PSEUDO HEADLESS (Minimized Spotify.app)')}\n`
      );
      if (engine === 'applescript') {
        if (winCount === 0) {
          process.stdout.write(`  Active:   ${theme.playing('● Pseudo Headless (Minimized Spotify.app · 0 windows)')}\n`);
          process.stdout.write(`  Quality:  320 kbps Official DRM · Native volume & instant start\n`);
        } else {
          process.stdout.write(`  Active:   ${theme.playing('● Spotify Desktop App (Interactive Window)')}\n`);
          process.stdout.write(`  Quality:  320 kbps Native desktop client\n`);
        }
      } else if (mode === 'pseudo' && !sStatus.running) {
        process.stdout.write(`  Active:   ${theme.playing('● Pseudo Headless (Minimized Spotify.app · Standby)')}\n`);
        process.stdout.write(`  Mode:     Hidden 0-window Spotify.app · Instant start & native volume\n`);
      } else {
        process.stdout.write(`  Active:   ${theme.playing('● Total Headless (Standalone ffplay CoreAudio)')}\n`);
        process.stdout.write(`  Mode:     100% Headless (0 windows · Never opens Spotify.app)\n`);
      }
      process.stdout.write(`  Daemon:   ${sStatus.running ? theme.playing(`Running (PID: ${sStatus.pid})`) : theme.muted('Standby (auto-starts on /play)')}\n`);
      process.stdout.write(`  Switch:   ${theme.primary('/engine total')} | ${theme.primary('/engine pseudo')} | ${theme.primary('/engine select')}\n\n`);
      return { handled: true, exitCode: 0 };
    }

    case 'daemon': {
      const subCmd = args.toLowerCase().trim();
      const sStatus = getStandaloneStatus();

      if (subCmd === 'start') {
        const info = await ensureStandaloneDaemon();
        if (info) {
          process.stdout.write(`  ${theme.playing('✔')} Standalone headless daemon running (PID: ${info.pid})\n\n`);
        } else {
          process.stdout.write(`  ${theme.paused('✖')} Failed to start standalone daemon. Verify ffmpeg is installed.\n\n`);
        }
      } else if (subCmd === 'stop') {
        const res = await stopStandaloneDaemon();
        stopLibrespotDaemon();
        process.stdout.write(`  ${theme.playing('✔')} ${res.message}\n\n`);
      } else if (subCmd === 'restart') {
        await stopStandaloneDaemon();
        await new Promise((r) => setTimeout(r, 250));
        const info = await ensureStandaloneDaemon();
        process.stdout.write(`  ${theme.playing('✔')} ${info ? `Restarted standalone daemon (PID: ${info.pid})` : 'Failed to restart daemon'}\n\n`);
      } else {
        process.stdout.write(`\n  ${theme.primary(theme.symbol)} ${bold(theme.heading('Standalone Headless Audio Daemon'))}\n`);
        process.stdout.write(`  ffplay:     ${sStatus.ffplayPath ? theme.playing('YES') + ' (' + sStatus.ffplayPath + ')' : theme.paused('NO (brew install ffmpeg)')}\n`);
        process.stdout.write(`  yt-dlp:     ${sStatus.ytdlpPath ? theme.playing('YES') + ' (' + sStatus.ytdlpPath + ')' : theme.paused('NO')}\n`);
        process.stdout.write(`  Status:     ${sStatus.running ? theme.playing('RUNNING') + ` (PID: ${sStatus.pid})` : theme.muted('STOPPED')}\n`);
        process.stdout.write(`  Usage:      ${theme.primary('/daemon start')} | ${theme.primary('/daemon stop')} | ${theme.primary('/daemon restart')}\n\n`);
      }
      return { handled: true, exitCode: 0 };
    }

    case 'auth':
    case 'config': {
      const sub = args.toLowerCase().trim();
      const hasDevFlags = rawArgs.includes('--client-id') || rawArgs.includes('--client-secret');

      if (!hasDevFlags && (!sub || sub === 'login' || sub === 'browser')) {
        process.stdout.write(`\n  ${theme.primary(theme.symbol)} ${bold(theme.heading('Spotify 1-Click Browser Authentication'))}\n`);
        process.stdout.write(`  ${theme.muted('Opening Spotify login in your default browser...')}\n`);
        process.stdout.write(`  ${theme.muted('Click "Agree" in your browser to authorize headless playback.')}\n\n`);

        const res = await startLibrespotInteractiveAuth();
        process.stdout.write(`  ${res.success ? theme.playing('✔') : theme.paused('✖')} ${res.message}\n\n`);
        return { handled: true, exitCode: res.success ? 0 : 1 };
      }

      if (hasDevFlags) {
        const updates: any = {};
        const cIdIndex = rawArgs.indexOf('--client-id');
        const cSecIndex = rawArgs.indexOf('--client-secret');
        if (cIdIndex !== -1 && rawArgs[cIdIndex + 1]) updates.spotifyClientId = rawArgs[cIdIndex + 1];
        if (cSecIndex !== -1 && rawArgs[cSecIndex + 1]) updates.spotifyClientSecret = rawArgs[cSecIndex + 1];

        if (Object.keys(updates).length > 0) {
          saveConfig(updates);
          if (updates.spotifyClientId && !updates.spotifyClientSecret) {
            process.stdout.write(`${theme.playing('✔')} Spotify Client ID saved! Run ${theme.primary('spotify auth')} to link.\n\n`);
          } else {
            const token = await getSpotifyApiToken();
            process.stdout.write(
              token
                ? `${theme.playing('✔')} Spotify Developer API credentials configured successfully!\n`
                : `${theme.paused('⚠')} Credentials saved, but token test failed. Please verify keys.\n`
            );
          }
        } else {
          process.stdout.write(`Usage: spotify config --client-id <ID> --client-secret <SECRET>\n`);
        }
        return { handled: true, exitCode: 0 };
      }

      if (hooks.interactive && hooks.ask) {
        process.stdout.write(`\n  ${theme.primary(theme.symbol)} ${bold(theme.heading('Spotify API Configuration (Developer Credentials)'))}\n`);
        process.stdout.write(`  ${theme.muted('Get free credentials at:')} ${theme.primary('https://developer.spotify.com/dashboard')}\n\n`);

        const clientId = await hooks.ask(`  Client ID (leave blank to keep current): `);
        const clientSecret = await hooks.ask(`  Client Secret (leave blank to keep current): `);

        const updates: any = {};
        if (clientId.trim()) updates.spotifyClientId = clientId.trim();
        if (clientSecret.trim()) updates.spotifyClientSecret = clientSecret.trim();

        if (Object.keys(updates).length > 0) {
          saveConfig(updates);
          if (updates.spotifyClientId && !updates.spotifyClientSecret) {
            process.stdout.write(`  ${theme.playing('✔')} Client ID saved! Type ${theme.primary('/auth')} to link with your dedicated quota.\n\n`);
          } else {
            const token = await getSpotifyApiToken();
            if (token) {
              process.stdout.write(`  ${theme.playing('✔')} Connected to Spotify Web API successfully!\n\n`);
            } else {
              process.stdout.write(`  ${theme.paused('⚠')} Keys saved, but could not verify token. Please re-check keys.\n\n`);
            }
          }
        } else {
          process.stdout.write(`  ${theme.muted('No changes made.')}\n\n`);
        }
      }
      return { handled: true, exitCode: 0 };
    }

    default:
      return { handled: false };
  }
}
