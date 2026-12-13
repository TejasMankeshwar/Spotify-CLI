import readline from 'node:readline';
import {
  getTrackInfo,
  togglePlay,
  next,
  previous,
  setVolume,
  setShuffle,
  setRepeat,
} from '../spotify/player.ts';
import { renderTrackCard } from './card.ts';
import { cursor, dim } from './ansi.ts';
import { BRAILLE_FRAMES, formatLiveActionFooter, type LiveActionStatus } from './spinner.ts';
import { getTheme } from '../theme.ts';
import type { TrackInfo } from '../spotify/types.ts';

export async function runLiveHUD(): Promise<void> {
  const theme = getTheme();
  const stdin = process.stdin;
  const stdout = process.stdout;

  const wasRaw = stdin.isRaw;
  if (stdin.isTTY) {
    stdin.setRawMode(true);
  }
  stdin.resume();
  cursor.hide();

  let isRunning = true;
  let previousLineCount = 0;
  let isDrawing = false;
  let hasPendingDraw = false;
  let lastInfo: TrackInfo | null = null;
  let actionStatus: LiveActionStatus | null = null;
  let actionClearTimer: NodeJS.Timeout | null = null;
  let pendingVolume: number | null = null;
  let volumeFlushTimer: NodeJS.Timeout | null = null;
  let spinnerIdx = 0;
  let spinnerTimer: NodeJS.Timeout | null = null;

  const header = `  ${theme.primary(theme.symbol)} ${theme.heading('Live Monitor')}\n\n`;
  const idleHint = '[Space: Play/Pause, n: Next, p: Prev, +/-: Vol, s: Shuffle, r: Repeat, q/Esc: Exit]';

  const stopSpinnerIfIdle = () => {
    if (actionStatus?.tone !== 'busy' && spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
  };

  const paintCurrent = () => {
    if (!isRunning) return;
    let content = '';
    if (!lastInfo) {
      content = `  ${theme.muted('Spotify is not currently running or has no active track.')}\n`;
    } else {
      const displayInfo = pendingVolume !== null ? { ...lastInfo, volume: pendingVolume } : lastInfo;
      content = renderTrackCard(displayInfo) + '\n';
    }

    const footer = formatLiveActionFooter(actionStatus, spinnerIdx, dim(idleHint)) + '\n';
    const fullOutput = header + content + footer;
    const lines = fullOutput.split('\n');

    if (previousLineCount > 0) {
      cursor.up(previousLineCount);
      for (let i = 0; i < previousLineCount; i++) {
        cursor.clearLine();
        cursor.down(1);
      }
      cursor.up(previousLineCount);
    }

    stdout.write(fullOutput);
    previousLineCount = lines.length;
  };

  const ensureSpinnerTicking = () => {
    if (spinnerTimer || !isRunning) return;
    spinnerTimer = setInterval(() => {
      if (!isRunning) return;
      if (actionStatus?.tone !== 'busy') {
        stopSpinnerIfIdle();
        return;
      }
      spinnerIdx = (spinnerIdx + 1) % BRAILLE_FRAMES.length;
      if (!isDrawing) paintCurrent();
    }, 100);
  };

  const setBusyStatus = (label: string) => {
    if (actionClearTimer) {
      clearTimeout(actionClearTimer);
      actionClearTimer = null;
    }
    actionStatus = { label, startedAt: Date.now(), tone: 'busy' };
    ensureSpinnerTicking();
    paintCurrent();
  };

  const clearBusyStatus = (label?: string) => {
    if (actionStatus && (!label || actionStatus.label === label)) {
      actionStatus = null;
      stopSpinnerIfIdle();
    }
  };

  const draw = async () => {
    if (!isRunning) return;
    if (isDrawing) {
      hasPendingDraw = true;
      return;
    }

    isDrawing = true;
    try {
      const info = await getTrackInfo();
      if (!isRunning) return;
      lastInfo = info;
      paintCurrent();
    } finally {
      isDrawing = false;
      if (hasPendingDraw && isRunning) {
        hasPendingDraw = false;
        setTimeout(draw, 40);
      }
    }
  };

  await draw();
  const interval = setInterval(draw, 1000);

  return new Promise((resolve) => {
    let cleanedUp = false;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      isRunning = false;
      clearInterval(interval);
      if (spinnerTimer) {
        clearInterval(spinnerTimer);
        spinnerTimer = null;
      }
      if (volumeFlushTimer) {
        clearTimeout(volumeFlushTimer);
        volumeFlushTimer = null;
      }
      if (actionClearTimer) {
        clearTimeout(actionClearTimer);
        actionClearTimer = null;
      }

      stdin.removeListener('data', onData);
      if (stdin.isTTY) {
        stdin.setRawMode(wasRaw ?? false);
      }
      cursor.show();
      stdout.write('\n');
      resolve();
    };

    const scheduleVolumeUpdate = (delta: number) => {
      const baseVol = pendingVolume ?? lastInfo?.volume ?? 75;
      pendingVolume = Math.max(0, Math.min(100, baseVol + delta));
      const target = pendingVolume;
      setBusyStatus(`Setting volume to ${target}%…`);

      if (volumeFlushTimer) {
        clearTimeout(volumeFlushTimer);
      }
      volumeFlushTimer = setTimeout(async () => {
        volumeFlushTimer = null;
        const committed = pendingVolume ?? target;
        pendingVolume = null;
        const label = `Applying volume ${committed}%…`;
        setBusyStatus(label);
        try {
          const applied = await setVolume(committed);
          if (lastInfo) lastInfo = { ...lastInfo, volume: applied };
        } finally {
          clearBusyStatus(label);
          draw();
        }
      }, 130);
    };

    const onData = (chunk: Buffer) => {
      if (!isRunning) return;
      const str = chunk.toString();

      // Check for exit keys: 'q', 'Q', Esc (\u001b), Ctrl+C (\u0003), or Enter
      if (
        str === 'q' ||
        str === 'Q' ||
        str === '\u001b' ||
        str === '\u0003' ||
        str === '\x03'
      ) {
        cleanup();
        return;
      }

      if (str === ' ') {
        const label = lastInfo?.state === 'playing' ? 'Pausing playback…' : 'Resuming playback…';
        setBusyStatus(label);
        togglePlay().finally(() => {
          clearBusyStatus(label);
          draw();
        });
      } else if (str === 'n' || str === 'N') {
        const label = 'Skipping to next track…';
        setBusyStatus(label);
        next().finally(() => {
          clearBusyStatus(label);
          setTimeout(draw, 120);
        });
      } else if (str === 'p' || str === 'P') {
        const label = 'Loading previous track…';
        setBusyStatus(label);
        previous().finally(() => {
          clearBusyStatus(label);
          setTimeout(draw, 120);
        });
      } else if (str === '+' || str === '=') {
        scheduleVolumeUpdate(5);
      } else if (str === '-' || str === '_') {
        scheduleVolumeUpdate(-5);
      } else if (str === 's' || str === 'S') {
        const label = 'Toggling shuffle…';
        setBusyStatus(label);
        setShuffle().finally(() => {
          clearBusyStatus(label);
          draw();
        });
      } else if (str === 'r' || str === 'R') {
        const label = 'Toggling repeat…';
        setBusyStatus(label);
        setRepeat().finally(() => {
          clearBusyStatus(label);
          draw();
        });
      }
    };

    stdin.on('data', onData);
  });
}
