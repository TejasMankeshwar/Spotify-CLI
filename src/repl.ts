import readline from 'node:readline/promises';
import { getTheme, setTheme, listThemes, type ThemeName } from './theme.ts';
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
  playUri,
  playUriDetailed,
  launchSpotify,
  isSpotifyRunning,
  isSpotifyAppRunning,
  getActivePlaybackEngine,
  getDaemonStatus,
  startLibrespotDaemon,
  stopLibrespotDaemon,
  startInteractiveOAuthLogin,
  startLibrespotInteractiveAuth,
  getValidUserToken,
  isHeadlessReady,
  getSpotifyWindowCount,
  getStandaloneStatus,
  ensureStandaloneDaemon,
  stopStandaloneDaemon,
  getHeadlessMode,
  setHeadlessMode,
  shutdownCliSession,
} from './spotify/player.ts';
import { fetchLyrics, parseLyricsMode } from './spotify/lyrics.ts';
import { getSpotifyApiToken } from './spotify/search.ts';
import { renderTrackCard, renderCompactTicker, renderHelpCard } from './ui/card.ts';
import { renderBanner } from './ui/banner.ts';
import { createSpinner } from './ui/spinner.ts';
import { runLiveHUD } from './ui/live-ticker.ts';
import { runDynamicLyrics, prepareLyricsLines } from './ui/dynamic-lyrics.ts';
import { runSearchPicker } from './ui/search-picker.ts';
import { promptSelect } from './ui/selector.ts';
import { bold, dim, cursor } from './ui/ansi.ts';
import { saveConfig } from './config.ts';
import type { TrackInfo } from './spotify/types.ts';

const SLASH_COMMANDS = [
  '/play',
  '/pause',
  '/toggle',
  '/next',
  '/prev',
  '/now',
  '/status',
  '/watch',
  '/live',
  '/vol',
  '/seek',
  '/shuffle',
  '/repeat',
  '/lyrics',
  '/search',
  '/share',
  '/daemon',
  '/engine',
  '/auth',
  '/config',
  '/theme',
  '/clear',
  '/help',
  '/exit',
  '/quit',
];

function completer(line: string): [string[], string] {
  const hits = SLASH_COMMANDS.filter((cmd) => cmd.startsWith(line.trim()));
  return [hits.length ? hits : SLASH_COMMANDS, line];
}

function createReplInterface(history: string[] = []): readline.Interface {
  if (process.stdin.isTTY) {
    try {
      process.stdin.setRawMode(false);
    } catch {}
  }
  process.stdin.resume();
  cursor.show();
  return readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    completer,
    history: [...history],
  });
}

export async function startRepl(): Promise<void> {
  let savedHistory: string[] = [];
  let rl: readline.Interface | null = createReplInterface(savedHistory);

  const closeRepl = () => {
    if (rl) {
      const h = (rl as any).history;
      if (Array.isArray(h) && h.length > 0) {
        savedHistory = [...h];
      }
      rl.close();
      rl = null;
    }
  };

  const reopenRepl = () => {
    rl = createReplInterface(savedHistory);
  };

  const printBanner = async () => {
    const theme = getTheme();
    process.stdout.write('\n' + renderBanner() + '\n\n');
    process.stdout.write(
      `  ${theme.primary(theme.symbol)} ${bold(theme.heading('SPOTIFY-CLI'))} ${theme.muted(dim('v1.0.0'))} ${theme.border('─')} ${theme.accent('macOS Native')} ${theme.border('─')} ${theme.muted('Theme:')} ${theme.secondary(theme.name.toUpperCase())}\n`
    );
    process.stdout.write(
      `  ${theme.muted('Operate Spotify seamlessly from terminal. Type')} ${theme.primary('/help')} ${theme.muted('for commands,')} ${theme.primary('/watch')} ${theme.muted('for live monitor.')}\n\n`
    );

    try {
      const info = await getTrackInfo();
      if (info) {
        process.stdout.write(`  ${renderCompactTicker(info)}\n\n`);
      } else if (isHeadlessReady()) {
        const mode = getHeadlessMode();
        const modeDesc =
          mode === 'pseudo'
            ? 'Pseudo Headless ready (Minimized Spotify.app · 0 windows · switch via /engine total).'
            : 'Total Headless ready (ffplay CoreAudio · Zero Spotify App · switch via /engine pseudo).';
        process.stdout.write(`  ${theme.playing('●')} ${theme.muted(modeDesc)}\n\n`);
      } else {
        process.stdout.write(
          `  ${theme.primary('✦')} ${theme.muted('Spotify app is closed. Install ffmpeg (brew install ffmpeg) for 100% headless playback.')}\n\n`
        );
      }
    } catch {}
  };

  await printBanner();

  const handleCommand = async (input: string): Promise<boolean> => {
    const trimmed = input.trim();
    if (!trimmed) return true;

    const parts = trimmed.split(/\s+/);
    const cmd = parts[0].toLowerCase();
    const args = parts.slice(1).join(' ').trim();
    const theme = getTheme();

    switch (cmd) {
      case '/exit':
      case '/quit':
      case 'exit':
      case 'quit':
      case ':q':
      case 'q':
        return false;

      case '/clear':
      case 'clear':
      case 'cls':
        cursor.clearScreen();
        await printBanner();
        return true;

      case '/help':
      case 'help':
      case '?':
      case '-h':
      case '--help':
        process.stdout.write('\n' + renderHelpCard() + '\n\n');
        return true;

      case '/now':
      case '/status':
      case '/current':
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
        } else {
          spinner.stop();
          process.stdout.write('\n' + renderTrackCard(info) + '\n\n');
        }
        return true;
      }

      case '/ticker':
      case 'ticker':
      case 'compact': {
        const info = await getTrackInfo();
        if (info) {
          process.stdout.write(`  ${renderCompactTicker(info)}\n\n`);
        } else {
          process.stdout.write(`  ${theme.muted('Spotify is idle.')}\n\n`);
        }
        return true;
      }

      case '/watch':
      case '/live':
      case '/hud':
      case 'watch':
      case 'live':
      case 'hud': {
        // Fully close readline so process.stdin is 100% available to raw keypresses
        closeRepl();

        cursor.clearScreen();
        await runLiveHUD();

        // Recreate readline interface cleanly with preserved history
        reopenRepl();
        await printBanner();
        return true;
      }

      case '/play':
      case 'play':
      case 'resume': {
        let playTarget = args;
        if (!playTarget) {
          // Try to resume active paused track or previous session first
          const spinner = createSpinner('Resuming playback...').start();
          const result = await play();
          if (result.success) {
            spinner.succeed(result.message);
            const info = result.track || (await getTrackInfo());
            if (info) {
              process.stdout.write(`  ${renderCompactTicker(info)}\n\n`);
            }
            return true;
          }
          spinner.stop();

          // Only prompt user for a song title if there is no previous track/session to resume
          if (rl) {
            const query = await rl.question(`  ${theme.primary(theme.symbol)} Enter song title, artist, or album: `);
            if (query && query.trim()) {
              playTarget = query.trim();
            } else {
              return true;
            }
          } else {
            return true;
          }
        }

        const isAppRunning = await isSpotifyRunning();
        if (!isAppRunning && !isHeadlessReady()) {
          process.stdout.write(`\n  ${theme.paused('✖')} Spotify desktop app is not running, and Headless mode is not linked.\n`);
          process.stdout.write(`  ${theme.muted('To stream music without the Spotify app, authenticate once with Spotify Premium.')}\n\n`);
          if (rl) {
            const ans = await rl.question(`  ${theme.primary('✦')} Authenticate Spotify Premium now in browser? (Y/n): `);
            if (!ans || ans.trim().toLowerCase() === 'y' || ans.trim().toLowerCase() === 'yes') {
              const spinner = createSpinner('Starting Spotify authentication...').start();
              const authRes = await startLibrespotInteractiveAuth();
              if (authRes.success) {
                spinner.succeed(authRes.message);
              } else {
                spinner.fail(authRes.message);
                return true;
              }
            } else {
              return true;
            }
          } else {
            return true;
          }
        }

        const spinner = createSpinner(`Searching and playing "${playTarget}"...`).start();
        if (
          playTarget.startsWith('spotify:') ||
          /open\.spotify\.com\/(track|playlist|album)\//i.test(playTarget)
        ) {
          const res = await playUriDetailed(playTarget);
          if (res.success) {
            spinner.succeed(`Playing: ${theme.primary(playTarget)}`);
          } else {
            spinner.fail(`Could not play: ${theme.primary(playTarget)}. ${res.error || ''}`);
          }
        } else {
          const res = await playSearch(playTarget);
          if (res.success) {
            spinner.succeed(`Playing: ${theme.primary(res.trackName)}`);
          } else {
            spinner.fail(`Could not play: ${theme.primary(res.trackName || playTarget)}. ${res.error || `Try: /search ${playTarget}`}`);
          }
        }
        let info: TrackInfo | null = null;
        for (let i = 0; i < 4; i++) {
          await new Promise((r) => setTimeout(r, 250));
          info = await getTrackInfo();
          if (info && info.state === 'playing') break;
        }
        if (info && info.state === 'playing') {
          process.stdout.write('\n' + renderTrackCard(info) + '\n\n');
        }
        return true;
      }

      case '/search':
      case 'search':
      case '/find':
      case 'find': {
        if (!args) {
          process.stdout.write(`  ${theme.muted('Usage: /search <song, artist, or album>')}\n\n`);
          return true;
        }

        // Close readline interface so search picker has full control of stdin
        closeRepl();

        const selected = await runSearchPicker(args);
        reopenRepl();

        if (selected) {
          const isAppRunning = await isSpotifyRunning();
          if (!isAppRunning && !isHeadlessReady()) {
            process.stdout.write(`\n  ${theme.paused('✖')} Spotify desktop app is not running, and Headless mode is not linked.\n`);
            process.stdout.write(`  ${theme.muted('To stream music without the Spotify app, authenticate once with Spotify Premium.')}\n\n`);
            if (rl) {
              const ans = await rl.question(`  ${theme.primary('✦')} Authenticate Spotify Premium now in browser? (Y/n): `);
              if (!ans || ans.trim().toLowerCase() === 'y' || ans.trim().toLowerCase() === 'yes') {
                const spinner = createSpinner('Starting Spotify authentication...').start();
                const authRes = await startLibrespotInteractiveAuth();
                if (authRes.success) {
                  spinner.succeed(authRes.message);
                } else {
                  spinner.fail(authRes.message);
                  return true;
                }
              } else {
                return true;
              }
            } else {
              return true;
            }
          }

          const spinner = createSpinner(`Playing "${selected.name}"...`).start();
          if (selected.uri) {
            const res = await playUriDetailed(selected.uri, true, true, {
              name: selected.name,
              artist: selected.artist,
              album: selected.album,
              durationMs: selected.durationMs,
            });
            if (res.success) {
              spinner.succeed(`Playing: ${theme.primary(selected.name)} by ${theme.secondary(selected.artist)}`);
            } else {
              spinner.fail(`Could not play: ${theme.primary(selected.name)}. ${res.error || ''}`);
            }
          } else {
            const res = await playSearch(`${selected.name} ${selected.artist}`);
            if (res.success) {
              spinner.succeed(`Playing: ${theme.primary(res.trackName)}`);
            } else {
              spinner.fail(`Could not play: ${theme.primary(selected.name)}. ${res.error || ''}`);
            }
          }
          let info: TrackInfo | null = null;
          for (let i = 0; i < 4; i++) {
            await new Promise((r) => setTimeout(r, 250));
            info = await getTrackInfo();
            if (info && info.state === 'playing') break;
          }
          if (info && info.state === 'playing') {
            process.stdout.write('\n' + renderTrackCard(info) + '\n\n');
          }
        }
        return true;
      }

      case '/pause':
      case 'pause':
      case 'stop': {
        const spinner = createSpinner('Pausing playback...').start();
        const ok = await pause();
        if (ok) {
          spinner.succeed('Playback paused.');
        } else {
          spinner.info('No active playback to pause.');
        }
        return true;
      }

      case '/toggle':
      case 'toggle':
      case ' ': {
        const spinner = createSpinner('Toggling playback...').start();
        await togglePlay();
        spinner.stop();
        const info = await getTrackInfo();
        if (info) {
          process.stdout.write(`  ${renderCompactTicker(info)}\n\n`);
        }
        return true;
      }

      case '/next':
      case '/n':
      case 'next':
      case 'n':
      case 'skip':
      case 'forward': {
        const spinner = createSpinner('Skipping to next track...').start();
        const ok = await next();
        if (!ok) {
          spinner.fail('Could not skip to next track.');
          return true;
        }
        spinner.succeed('Skipped.');
        await new Promise((r) => setTimeout(r, 350));
        const info = await getTrackInfo();
        if (info) {
          process.stdout.write(`  ${renderCompactTicker(info)}\n\n`);
        }
        return true;
      }

      case '/prev':
      case '/previous':
      case '/p':
      case 'prev':
      case 'p':
      case 'previous':
      case 'back': {
        const spinner = createSpinner('Going to previous track...').start();
        const ok = await previous();
        if (!ok) {
          spinner.fail('Could not go to previous track.');
          return true;
        }
        spinner.succeed('Previous track.');
        await new Promise((r) => setTimeout(r, 350));
        const info = await getTrackInfo();
        if (info) {
          process.stdout.write(`  ${renderCompactTicker(info)}\n\n`);
        }
        return true;
      }

      case '/replay':
      case 'replay':
      case 'restart': {
        await seek(0);
        process.stdout.write(`  ${theme.playing('✔')} Replayed track from beginning.\n\n`);
        return true;
      }

      case '/vol':
      case '/volume':
      case 'vol':
      case 'volume':
      case 'v': {
        if (!args) {
          const info = await getTrackInfo();
          const current = info?.volume ?? 50;
          process.stdout.write(`  🔊 Volume: ${theme.primary(`${current}%`)}\n\n`);
          return true;
        }

        const instruction = parseVolumeInput(args);
        const spinner = createSpinner('Adjusting volume...').start();
        const newVol =
          instruction.type === 'adjust'
            ? await adjustVolume(instruction.delta)
            : await setVolume(instruction.value);
        spinner.stop();

        process.stdout.write(`  🔊 Volume set to ${theme.primary(`${newVol}%`)}\n\n`);
        return true;
      }

      case '/seek':
      case 'seek': {
        if (!args) {
          process.stdout.write(`  ${theme.muted('Usage: /seek <+sec|-sec|+mm:ss|-mm:ss> (e.g. /seek +30, /seek +1:30, /seek 02:00)')}\n\n`);
          return true;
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
        return true;
      }

      case '/shuffle':
      case 'shuffle': {
        const enabled = args ? args === 'on' || args === 'true' : undefined;
        const state = await setShuffle(enabled);
        process.stdout.write(
          `  🔀 Shuffle is now ${state ? theme.playing('ON') : theme.muted('OFF')}\n\n`
        );
        return true;
      }

      case '/repeat':
      case 'repeat': {
        const enabled = args ? args === 'on' || args === 'true' : undefined;
        const state = await setRepeat(enabled);
        process.stdout.write(
          `  🔁 Repeat is now ${state ? theme.playing('ON') : theme.muted('OFF')}\n\n`
        );
        return true;
      }

      case '/lyrics':
      case 'lyrics':
      case 'words': {
        const mode = parseLyricsMode(args);

        if (mode === 'dynamic') {
          closeRepl();
          await runDynamicLyrics();
          reopenRepl();
          return true;
        }

        const spinner = createSpinner('Fetching lyrics...').start();
        const info = await getTrackInfo();
        if (!info) {
          spinner.fail('No track currently playing.');
          return true;
        }

        const lyrics = await fetchLyrics(info.name, info.artist);
        if (!lyrics || lyrics.lines.length === 0) {
          spinner.fail(`No lyrics found for "${info.name}" by ${info.artist}.`);
          return true;
        }

        const durSec = info.durationMs > 0 ? info.durationMs / 1000 : 180;
        const linesToDisplay = prepareLyricsLines(lyrics, durSec);

        const romanizedBadge = lyrics.transliterated ? ` ${theme.muted('[Romanized]')}` : '';
        spinner.succeed(
          `Lyrics for ${theme.heading(lyrics.trackName)} by ${theme.secondary(lyrics.artistName)}${romanizedBadge}:`
        );
        process.stdout.write('\n');

        for (const line of linesToDisplay) {
          const timestamp = `${theme.muted(`[${line.timeFormatted}]`)}  `;
          const lineText = line.text ? theme.text(line.text) : '';
          process.stdout.write(`  ${timestamp}${lineText}\n`);
        }
        process.stdout.write('\n');

        process.stdout.write(
          `  ${theme.muted('💡 Tip: Type')} ${theme.primary('/lyrics -d')} ${theme.muted('for live 4-line dynamic lyrics.')}\n\n`
        );
        return true;
      }

      case '/share':
      case 'share':
      case 'link':
      case 'url': {
        const info = await getTrackInfo();
        if (!info || !info.spotifyUrl) {
          process.stdout.write(`  ${theme.paused('No track playing or link available.')}\n\n`);
        } else {
          process.stdout.write(`  🔗 Link: ${theme.primary(info.spotifyUrl)}\n\n`);
        }
        return true;
      }

      case '/engine':
      case 'engine': {
        const arg = args.toLowerCase().trim();
        if (arg === 'total' || arg === 'standalone' || arg === 'ffplay' || arg === 'full') {
          await setHeadlessMode('total');
          process.stdout.write(`  ${theme.playing('✔')} Switched to ${bold('Total Headless Mode')} ${theme.muted('(100% standalone ffplay · Never opens Spotify.app)')}\n\n`);
          return true;
        }
        if (arg === 'pseudo' || arg === 'minimized' || arg === 'spotify' || arg === 'app') {
          await setHeadlessMode('pseudo');
          process.stdout.write(`  ${theme.playing('✔')} Switched to ${bold('Pseudo Headless Mode')} ${theme.muted('(Minimized 0-window Spotify.app · Instant native audio)')}\n\n`);
          return true;
        }
        if (arg === 'select' || arg === 'switch' || arg === 'choose') {
          closeRepl();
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
          reopenRepl();
          if (chosen) {
            await setHeadlessMode(chosen);
            const desc =
              chosen === 'total'
                ? '100% standalone ffplay · Never opens Spotify.app'
                : 'Minimized 0-window Spotify.app · Instant native audio';
            process.stdout.write(`  ${theme.playing('✔')} Switched to ${bold(chosen.toUpperCase() + ' Headless Mode')} ${theme.muted(`(${desc})`)}\n\n`);
          }
          return true;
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
        return true;
      }

      case '/daemon':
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
        return true;
      }

      case '/auth':
      case '/config':
      case 'auth':
      case 'config': {
        const sub = args.toLowerCase().trim();
        if (sub === 'login' || sub === 'browser' || !sub) {
          process.stdout.write(`\n  ${theme.primary(theme.symbol)} ${bold(theme.heading('Spotify 1-Click Browser Authentication'))}\n`);
          process.stdout.write(`  ${theme.muted('Opening Spotify login in your default browser...')}\n`);
          process.stdout.write(`  ${theme.muted('Click "Agree" in your browser to authorize headless playback.')}\n\n`);

          const res = await startLibrespotInteractiveAuth();
          if (res.success) {
            process.stdout.write(`  ${theme.playing('✔')} ${res.message}\n\n`);
          } else {
            process.stdout.write(`  ${theme.paused('✖')} ${res.message}\n\n`);
          }
          return true;
        }

        process.stdout.write(`\n  ${theme.primary(theme.symbol)} ${bold(theme.heading('Spotify API Configuration (Developer Credentials)'))}\n`);
        process.stdout.write(`  ${theme.muted('Get free credentials at:')} ${theme.primary('https://developer.spotify.com/dashboard')}\n\n`);

        if (!rl) return true;
        const clientId = await rl.question(`  Client ID (leave blank to keep current): `);
        const clientSecret = await rl.question(`  Client Secret (leave blank to keep current): `);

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
        return true;
      }

      case '/theme':
      case 'theme': {
        const validThemes = listThemes();
        const targetTheme = args.toLowerCase() as ThemeName;

        if (validThemes.includes(targetTheme)) {
          setTheme(targetTheme);
          saveConfig({ theme: targetTheme });
          process.stdout.write(
            `  ${theme.playing('✔')} Switched theme to ${bold(targetTheme.toUpperCase())}\n\n`
          );
        } else {
          closeRepl();
          const chosen = await promptSelect(
            'Select UI Theme:',
            validThemes.map((t) => ({
              title: t.toUpperCase(),
              subtitle:
                t === 'spotify'
                  ? 'Leaf Green, Bottle Green & Pure White (Default)'
                  : t === 'celestial'
                  ? 'Electric Sky & Indigo Spark'
                  : t === 'amber'
                  ? 'Warm Terracotta & Stone'
                  : 'Neon Cyan & Pink Cyberpunk',
              value: t,
            }))
          );
          reopenRepl();
          if (chosen) {
            const themeName = chosen as ThemeName;
            setTheme(themeName);
            saveConfig({ theme: themeName });
            process.stdout.write(
              `  ${getTheme().playing('✔')} Theme updated to ${bold(themeName.toUpperCase())}\n\n`
            );
          }
        }
        return true;
      }

      default: {
        process.stdout.write(
          `  ${theme.paused('Unknown command:')} ${theme.text(trimmed)}. Did you mean ${theme.primary('/play ' + trimmed)}? Type ${theme.primary('/help')} for commands.\n\n`
        );
        return true;
      }
    }
  };

  // Background state sync every 1s while idle at prompt so changes made in Spotify.app
  // (track, exact timestamp, volume) are always mirrored in CLI session & config.
  let replSyncStopped = false;
  let replSyncTimer: NodeJS.Timeout | null = null;
  const scheduleReplSync = () => {
    if (replSyncStopped) return;
    replSyncTimer = setTimeout(async () => {
      try {
        if (rl && (await isSpotifyRunning())) {
          await getTrackInfo();
        }
      } catch {}
      scheduleReplSync();
    }, 1000);
    replSyncTimer.unref();
  };
  scheduleReplSync();

  let isShuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;
  let goodbyePrinted = false;

  const performExitCleanup = () => {
    if (!shutdownPromise) {
      isShuttingDown = true;
      replSyncStopped = true;
      if (replSyncTimer) {
        clearTimeout(replSyncTimer);
        replSyncTimer = null;
      }
      if (process.stdin.isTTY) {
        try {
          process.stdin.setRawMode(false);
        } catch {}
      }
      cursor.show();
      closeRepl();
      shutdownPromise = shutdownCliSession()
        .then(() => {})
        .catch(() => {});
    }
    return shutdownPromise;
  };

  const onExitSignal = () => {
    if (isShuttingDown) return;
    process.stdout.write('\n');
    performExitCleanup().finally(() => {
      if (!goodbyePrinted) {
        goodbyePrinted = true;
        process.stdout.write(`  ${getTheme().muted('Goodbye!')}\n\n`);
      }
      process.exit(0);
    });
  };

  process.on('SIGINT', onExitSignal);
  process.on('SIGTERM', onExitSignal);
  process.on('SIGHUP', onExitSignal);

  try {
    while (!isShuttingDown) {
      if (!rl) {
        reopenRepl();
      }
      const theme = getTheme();
      cursor.show();
      const promptStr = `  ${theme.primary(theme.symbol)} ${theme.secondary('spotify')} ${theme.muted(theme.promptSymbol)} `;
      try {
        const answer = await rl.question(promptStr);
        if (isShuttingDown) break;
        const shouldContinue = await handleCommand(answer);
        if (!shouldContinue) {
          break;
        }
      } catch {
        // Ctrl+C / Ctrl+D in readline question
        if (!isShuttingDown) {
          process.stdout.write('\n');
        }
        break;
      }
    }
  } finally {
    process.removeListener('SIGINT', onExitSignal);
    process.removeListener('SIGTERM', onExitSignal);
    process.removeListener('SIGHUP', onExitSignal);
    await performExitCleanup();
    if (!goodbyePrinted) {
      goodbyePrinted = true;
      process.stdout.write(`  ${getTheme().muted('Goodbye!')}\n\n`);
    }
  }
}
