import { setShuffle, setRepeat } from '../spotify/player.ts';
import { renderTrackCard } from './card.ts';
import { dim } from './ansi.ts';
import { formatLiveActionFooter } from './spinner.ts';
import { runInteractiveHudSession } from './live-hud.ts';
import { getTheme } from '../theme.ts';

export async function runLiveHUD(): Promise<void> {
  const theme = getTheme();
  const header = `  ${theme.primary(theme.symbol)} ${theme.heading('Live Monitor')}\n\n`;
  const idleHint = '[Space: Play/Pause, n: Next, p: Prev, +/-: Vol, s: Shuffle, r: Repeat, q/Esc: Exit]';

  await runInteractiveHudSession({
    pollIntervalMs: 1000,
    renderFrame: ({ info, actionStatus, spinnerIdx }) => {
      const content = !info
        ? `  ${theme.muted('Spotify is not currently running or has no active track.')}\n`
        : renderTrackCard(info) + '\n';
      const footer = formatLiveActionFooter(actionStatus, spinnerIdx, dim(idleHint)) + '\n';
      return header + content + footer;
    },
    onExtraKey: (str, hud) => {
      if (str === 's' || str === 'S') {
        hud.runBusyAction('Toggling shuffle…', () => setShuffle());
        return true;
      }
      if (str === 'r' || str === 'R') {
        hud.runBusyAction('Toggling repeat…', () => setRepeat());
        return true;
      }
      return false;
    },
  });
}
