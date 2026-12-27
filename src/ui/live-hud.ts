import {
  getTrackInfo,
  togglePlay,
  next,
  previous,
  setVolume,
} from '../spotify/player.ts';
import { cursor } from './ansi.ts';
import { BRAILLE_FRAMES, type LiveActionStatus } from './spinner.ts';
import type { TrackInfo } from '../spotify/types.ts';

export interface LiveHudRenderContext {
  info: TrackInfo | null;
  actionStatus: LiveActionStatus | null;
  spinnerIdx: number;
}

export interface LiveHudController {
  paint: () => void;
  scheduleDraw: (delayMs?: number) => void;
  ensureSpinner: () => void;
  stopSpinnerIfIdle: () => void;
  setBusyStatus: (label: string) => void;
  setTransientStatus: (label: string, tone: 'ok' | 'err', ms?: number) => void;
  clearBusyStatus: (label?: string, minHoldMs?: number) => void;
  runBusyAction: (label: string, fn: () => Promise<any>, minHoldMs?: number) => void;
  isRunning: () => boolean;
}

export interface LiveHudOptions {
  initialInfo?: TrackInfo | null;
  pollIntervalMs: number;
  exitOnEnter?: boolean;
  nextBusyLabel?: string;
  renderFrame: (ctx: LiveHudRenderContext) => string;
  isExternallyBusy?: () => boolean;
  onTrackPoll?: (info: TrackInfo, controller: LiveHudController) => void;
  onExtraKey?: (key: string, controller: LiveHudController) => boolean;
}

/**
 * Runs an interactive raw-mode terminal HUD session with shared redraw coalescing,
 * stale-poll epoch guards, Braille action spinner, and debounced volume controls.
 */
export async function runInteractiveHudSession(options: LiveHudOptions): Promise<void> {
  const stdout = process.stdout;
  const stdin = process.stdin;

  const wasRaw = stdin.isRaw;
  if (stdin.isTTY) {
    stdin.setRawMode(true);
  }
  stdin.resume();
  cursor.hide();

  let running = true;
  let previousLineCount = 0;
  let isDrawing = false;
  let hasPendingDraw = false;
  let drawEpoch = 0;
  let lastInfo: TrackInfo | null = options.initialInfo ?? null;
  let actionStatus: LiveActionStatus | null = null;
  let actionClearTimer: NodeJS.Timeout | null = null;
  let pendingVolume: number | null = null;
  let volumeFlushTimer: NodeJS.Timeout | null = null;
  let spinnerIdx = 0;
  let spinnerTimer: NodeJS.Timeout | null = null;

  const isBusy = () => actionStatus?.tone === 'busy' || Boolean(options.isExternallyBusy?.());

  const stopSpinnerIfIdle = () => {
    if (!isBusy() && spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
  };

  const paint = () => {
    if (!running) return;
    const displayInfo =
      lastInfo && pendingVolume !== null ? { ...lastInfo, volume: pendingVolume } : lastInfo;
    const output = options.renderFrame({
      info: displayInfo,
      actionStatus,
      spinnerIdx,
    });
    const lineCount = output.trimEnd().split('\n').length;

    if (previousLineCount > 0) {
      cursor.up(previousLineCount);
      for (let i = 0; i < previousLineCount; i++) {
        cursor.clearLine();
        cursor.down(1);
      }
      cursor.up(previousLineCount);
    }

    stdout.write(output);
    previousLineCount = lineCount;
  };

  const ensureSpinner = () => {
    if (spinnerTimer || !running) return;
    spinnerTimer = setInterval(() => {
      if (!running) return;
      if (!isBusy()) {
        stopSpinnerIfIdle();
        return;
      }
      spinnerIdx = (spinnerIdx + 1) % BRAILLE_FRAMES.length;
      if (!isDrawing) paint();
    }, 100);
  };

  const setBusyStatus = (label: string) => {
    if (actionClearTimer) {
      clearTimeout(actionClearTimer);
      actionClearTimer = null;
    }
    actionStatus = { label, startedAt: Date.now(), tone: 'busy' };
    ensureSpinner();
    paint();
  };

  const setTransientStatus = (label: string, tone: 'ok' | 'err', ms = 1600) => {
    if (actionClearTimer) {
      clearTimeout(actionClearTimer);
      actionClearTimer = null;
    }
    actionStatus = { label, startedAt: Date.now(), tone };
    stopSpinnerIfIdle();
    paint();
    actionClearTimer = setTimeout(() => {
      actionClearTimer = null;
      actionStatus = null;
      if (running) paint();
    }, ms);
  };

  const clearBusyStatus = (label?: string, minHoldMs = 0) => {
    if (!actionStatus || (label && actionStatus.label !== label)) return;
    const remaining = minHoldMs > 0 ? Math.max(0, minHoldMs - (Date.now() - actionStatus.startedAt)) : 0;
    if (remaining > 0) {
      const heldLabel = actionStatus.label;
      if (actionClearTimer) clearTimeout(actionClearTimer);
      actionClearTimer = setTimeout(() => {
        actionClearTimer = null;
        if (actionStatus?.label === heldLabel) {
          actionStatus = null;
          stopSpinnerIfIdle();
          if (running) paint();
        }
      }, remaining);
      return;
    }
    actionStatus = null;
    stopSpinnerIfIdle();
  };

  const draw = async () => {
    if (!running) return;
    if (isDrawing) {
      hasPendingDraw = true;
      return;
    }
    isDrawing = true;
    const epochAtStart = drawEpoch;

    try {
      const info = await getTrackInfo();
      if (!running) return;
      if (epochAtStart === drawEpoch) {
        if (info) {
          lastInfo = info;
          options.onTrackPoll?.(info, controller);
        } else if (!options.initialInfo) {
          lastInfo = null;
        }
      } else {
        hasPendingDraw = true;
      }
      paint();
    } finally {
      isDrawing = false;
      if (hasPendingDraw && running) {
        hasPendingDraw = false;
        setTimeout(draw, 40);
      }
    }
  };

  const scheduleDraw = (delayMs = 0) => {
    if (!running) return;
    if (delayMs <= 0) {
      draw();
    } else {
      setTimeout(() => {
        if (running) draw();
      }, delayMs);
    }
  };

  const runBusyAction = (label: string, fn: () => Promise<any>, minHoldMs = 0) => {
    setBusyStatus(label);
    fn().finally(() => {
      clearBusyStatus(label, minHoldMs);
      draw();
    });
  };

  const controller: LiveHudController = {
    paint,
    scheduleDraw,
    ensureSpinner,
    stopSpinnerIfIdle,
    setBusyStatus,
    setTransientStatus,
    clearBusyStatus,
    runBusyAction,
    isRunning: () => running,
  };

  await draw();
  const interval = setInterval(draw, options.pollIntervalMs);

  return new Promise((resolve) => {
    let cleanedUp = false;

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      running = false;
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
      if (!running) return;
      const str = chunk.toString();

      if (
        str === 'q' ||
        str === 'Q' ||
        str === '\u001b' ||
        str === '\u0003' ||
        str === '\x03' ||
        (options.exitOnEnter && (str === '\r' || str === '\n'))
      ) {
        cleanup();
        return;
      }

      if (options.onExtraKey?.(str, controller)) {
        return;
      }

      if (str === ' ') {
        ++drawEpoch;
        const isPausing = lastInfo?.state === 'playing';
        const label = isPausing ? 'Pausing…' : 'Playing…';
        if (lastInfo) {
          lastInfo = { ...lastInfo, state: isPausing ? 'paused' : 'playing' };
        }
        setBusyStatus(label);
        togglePlay().finally(() => {
          ++drawEpoch;
          clearBusyStatus(label, 500);
          draw();
        });
      } else if (str === 'n' || str === 'N') {
        ++drawEpoch;
        const label = options.nextBusyLabel || 'Skipping to next track…';
        setBusyStatus(label);
        next()
          .then((ok) => {
            ++drawEpoch;
            clearBusyStatus(label);
            if (!ok) {
              setTransientStatus('No next track available', 'err');
            } else {
              scheduleDraw(120);
            }
          })
          .catch(() => {
            ++drawEpoch;
            clearBusyStatus(label);
            setTransientStatus('Could not skip to next track', 'err');
          });
      } else if (str === 'p' || str === 'P') {
        ++drawEpoch;
        const label = 'Loading previous track…';
        setBusyStatus(label);
        previous()
          .then((ok) => {
            ++drawEpoch;
            clearBusyStatus(label);
            if (!ok) {
              setTransientStatus('No previous track available', 'err');
            } else {
              scheduleDraw(120);
            }
          })
          .catch(() => {
            ++drawEpoch;
            clearBusyStatus(label);
            setTransientStatus('Could not go to previous track', 'err');
          });
      } else if (str === '+' || str === '=') {
        scheduleVolumeUpdate(5);
      } else if (str === '-' || str === '_') {
        scheduleVolumeUpdate(-5);
      }
    };

    stdin.on('data', onData);
  });
}
