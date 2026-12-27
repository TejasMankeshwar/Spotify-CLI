#!/usr/bin/env node

import { loadConfig, saveConfig } from './config.ts';
import { setTheme, getTheme, type ThemeName } from './theme.ts';
import { renderHelpCard } from './ui/card.ts';
import { renderBanner } from './ui/banner.ts';
import { executeSharedCommand, playTargetAndRender } from './commands.ts';
import { startRepl } from './repl.ts';

const VERSION = '1.0.0';

function parseGlobalThemeFlags(args: string[]): void {
  const flagThemeMap: Record<string, ThemeName> = {
    '--spotify': 'spotify',
    '--green': 'spotify',
    '--celestial': 'celestial',
    '--azure': 'celestial',
    '--amber': 'amber',
    '--terracotta': 'amber',
    '--cyber': 'cyber',
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--theme' && args[i + 1]) {
      setTheme(args[i + 1].toLowerCase());
      saveConfig({ theme: getTheme().name as ThemeName });
      args.splice(i, 2);
      i--;
    } else if (flagThemeMap[arg]) {
      const target = flagThemeMap[arg];
      setTheme(target);
      saveConfig({ theme: target });
      args.splice(i, 1);
      i--;
    }
  }
}

async function main() {
  const config = loadConfig();
  setTheme(config.theme || 'spotify');

  const args = process.argv.slice(2);
  parseGlobalThemeFlags(args);

  if (args.length === 0) {
    await startRepl();
    process.exit(0);
  }

  const command = args[0].toLowerCase();
  const restArgs = args.slice(1);
  const rest = restArgs.join(' ').trim();

  if (command === '-v' || command === '--version' || command === 'version') {
    process.stdout.write(`spotify-cli v${VERSION}\n`);
    process.exit(0);
  }
  if (command === 'banner') {
    process.stdout.write('\n' + renderBanner() + '\n\n');
    process.exit(0);
  }
  if (command === '-h' || command === '--help' || command === 'help') {
    process.stdout.write('\n' + renderBanner() + '\n\n' + renderHelpCard() + '\n\n');
    process.exit(0);
  }

  const outcome = await executeSharedCommand(command, rest, restArgs, { interactive: false });
  if (outcome.handled) {
    process.exit(outcome.exitCode ?? 0);
  }

  // Direct search & play fallback
  const ok = await playTargetAndRender(args.join(' '), { interactive: false });
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(`Error: ${err.message || err}\n`);
  process.exit(1);
});
