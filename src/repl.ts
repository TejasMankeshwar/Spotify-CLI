import readline from 'node:readline/promises';
import { getTheme, setTheme, listThemes, type ThemeName } from './theme.ts';
import {
  getTrackInfo,
  isSpotifyRunning,
  isHeadlessReady,
  getHeadlessMode,
  shutdownCliSession,
} from './spotify/player.ts';
import { renderCompactTicker, renderHelpCard } from './ui/card.ts';
import { renderBanner } from './ui/banner.ts';
import { promptSelect } from './ui/selector.ts';
import { bold, dim, cursor } from './ui/ansi.ts';
import { saveConfig } from './config.ts';
import { executeSharedCommand } from './commands.ts';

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
  '/playlists',
  '/share',
  '/open',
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
        const cleanCmd = cmd.replace(/^\//, '');
        const outcome = await executeSharedCommand(cleanCmd, args, parts.slice(1), {
          interactive: true,
          ask: (prompt) => (rl ? rl.question(prompt) : Promise.resolve('')),
          beforeRawMode: () => {
            closeRepl();
            if (cleanCmd === 'watch' || cleanCmd === 'live' || cleanCmd === 'hud') {
              cursor.clearScreen();
            }
          },
          afterRawMode: reopenRepl,
        });
        if (outcome.handled) {
          if (cleanCmd === 'watch' || cleanCmd === 'live' || cleanCmd === 'hud') {
            await printBanner();
          }
          return true;
        }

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
        const answer = await rl!.question(promptStr);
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
