import { getTrackInfo, togglePlay, next, previous, setVolume } from '../spotify/player.ts';
import { fetchLyrics } from '../spotify/lyrics.ts';
import { getTheme } from '../theme.ts';
import { cursor, bold, stringWidth } from './ansi.ts';
import { renderProgressBar } from './progress.ts';
import { createSpinner, BRAILLE_FRAMES, formatLiveActionFooter, type LiveActionStatus } from './spinner.ts';
import type { LyricsResult, LyricLine, TrackInfo } from '../spotify/types.ts';

const CHUNK_SIZE = 4;
const LEAD_IN_SEC = 0.75; // Display line 0.75s before vocal starts

export interface ChunkState {
  activeIdx: number;
  chunkIndex: number;
  totalChunks: number;
  startIndex: number;
  chunkLines: LyricLine[];
}

export function computeChunkState(
  posSec: number,
  lines: LyricLine[],
  leadInSec = LEAD_IN_SEC
): ChunkState {
  if (lines.length === 0) {
    return {
      activeIdx: -1,
      chunkIndex: 0,
      totalChunks: 0,
      startIndex: 0,
      chunkLines: [],
    };
  }

  const effectiveTime = posSec + leadInSec;
  let activeIdx = -1;

  for (let i = 0; i < lines.length; i++) {
    if (lines[i].timeSec <= effectiveTime) {
      activeIdx = i;
    } else {
      break;
    }
  }

  const safeIdx = Math.max(0, activeIdx);
  const totalChunks = Math.max(1, Math.ceil(lines.length / CHUNK_SIZE));
  const chunkIndex = Math.min(totalChunks - 1, Math.floor(safeIdx / CHUNK_SIZE));
  const startIndex = chunkIndex * CHUNK_SIZE;
  const chunkLines = lines.slice(startIndex, startIndex + CHUNK_SIZE);

  return {
    activeIdx,
    chunkIndex,
    totalChunks,
    startIndex,
    chunkLines,
  };
}

export function prepareLyricsLines(lyrics: LyricsResult, durationSec: number): LyricLine[] {
  if (lyrics.synced) {
    return lyrics.lines;
  }

  // If unsynced, extrapolate timestamps evenly across track duration
  const totalLines = lyrics.lines.length;
  const dur = durationSec > 0 ? durationSec : 180;
  const step = dur / Math.max(1, totalLines);

  return lyrics.lines.map((l, i) => {
    const sec = Math.round(i * step);
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    const timeFormatted = `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
    return {
      timeSec: sec,
      timeFormatted,
      text: l.text,
    };
  });
}

function truncate(str: string, maxLen: number): string {
  if (stringWidth(str) <= maxLen) return str;
  let result = '';
  let width = 0;
  for (const ch of str) {
    const w = stringWidth(ch);
    if (width + w > maxLen - 1) break;
    result += ch;
    width += w;
  }
  return result + '…';
}

export async function runDynamicLyrics(initialLyrics?: LyricsResult): Promise<void> {
  const theme = getTheme();
  const stdout = process.stdout;
  const stdin = process.stdin;

  // 1. Check current playback info
  const initialInfo = await getTrackInfo();
  if (!initialInfo) {
    stdout.write(`  ${theme.paused('✖')} Spotify is not currently running or has no active track.\n\n`);
    return;
  }

  // 2. Fetch lyrics if not provided
  let currentLyrics = initialLyrics || null;
  let currentTrackId = initialInfo.id || initialInfo.name;
  let currentTrackName = initialInfo.name;
  let isFetchingLyrics = false;
  let lyricsNotFound = false;
  let lyricsGeneration = 0;

  if (!currentLyrics) {
    const spinner = createSpinner(`Fetching lyrics for "${initialInfo.name}"...`).start();
    currentLyrics = await fetchLyrics(initialInfo.name, initialInfo.artist);
    if (!currentLyrics || currentLyrics.lines.length === 0) {
      spinner.fail(`No lyrics found for "${initialInfo.name}" by ${initialInfo.artist}.`);
      return;
    }
    spinner.succeed(`Loaded lyrics for ${theme.heading(currentLyrics.trackName)} by ${theme.secondary(currentLyrics.artistName)}.`);
    await new Promise((r) => setTimeout(r, 300));
  }

  const durationSec = initialInfo.durationMs > 0 ? initialInfo.durationMs / 1000 : 180;
  let preparedLines = prepareLyricsLines(currentLyrics, durationSec);

  // 3. Setup raw mode for key handling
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
  let lastInfo: TrackInfo = initialInfo;
  let actionStatus: LiveActionStatus | null = null;
  let actionClearTimer: NodeJS.Timeout | null = null;
  let pendingVolume: number | null = null;
  let volumeFlushTimer: NodeJS.Timeout | null = null;
  let spinnerIdx = 0;
  let spinnerTimer: NodeJS.Timeout | null = null;

  const targetWidth = Math.min(68, Math.max(54, (stdout.columns || 80) - 4));
  const contentWidth = targetWidth - 2;
  const idleHint = '[Space: Play/Pause, n: Next, p: Prev, +/–: Vol, q/Esc: Exit]';

  const stopSpinnerIfIdle = () => {
    const busy = isFetchingLyrics || actionStatus?.tone === 'busy';
    if (!busy && spinnerTimer) {
      clearInterval(spinnerTimer);
      spinnerTimer = null;
    }
  };

  const renderFrame = (info: TrackInfo): string => {
    const posSec = info.positionSec;
    const durSec = info.durationMs > 0 ? info.durationMs / 1000 : 180;
    const state = computeChunkState(posSec, preparedLines, LEAD_IN_SEC);

    const titleText = truncate(`${info.name} · ${info.artist}`, contentWidth - 6);
    const syncBadge = isFetchingLyrics
      ? 'LOADING'
      : currentLyrics?.synced
      ? 'SYNCED'
      : currentLyrics
      ? 'AUTO-PACED'
      : 'NO LYRICS';
    const modeBadge = currentLyrics?.transliterated ? `${syncBadge} · ROMANIZED` : syncBadge;
    const titleSection = `╭─ ${theme.symbol} Dynamic Lyrics [${modeBadge}] `;
    const dashCount = Math.max(2, targetWidth - stringWidth(titleSection) - 1);
    const topBar = `${theme.border('╭─')} ${theme.heading(theme.symbol + ' Dynamic Lyrics')} ${theme.muted(`[${modeBadge}]`)} ${theme.border('─'.repeat(dashCount) + '╮')}`;

    const linesOut: string[] = [topBar];

    // Subtitle track name
    const sub = `  ${theme.primary(theme.symbol)} ${bold(theme.text(titleText))}`;
    linesOut.push(`${theme.border('│')}${sub}${' '.repeat(Math.max(0, contentWidth - stringWidth(sub)))}${theme.border('│')}`);
    linesOut.push(`${theme.border('│')}${' '.repeat(contentWidth)}${theme.border('│')}`);

    // Render 4 lines of lyrics (or non-blocking loading placeholder while fetching next track)
    for (let i = 0; i < CHUNK_SIZE; i++) {
      const lineIdx = state.startIndex + i;
      let lineContent = '';

      if (isFetchingLyrics && preparedLines.length === 0) {
        if (i === 0) {
          const frame = theme.primary(BRAILLE_FRAMES[spinnerIdx % BRAILLE_FRAMES.length]);
          const msg = truncate(`Fetching lyrics for "${info.name}"…`, Math.max(12, contentWidth - 8));
          lineContent = `  ${frame}  ${theme.accent(msg)}`;
        } else if (i === 1) {
          lineContent = `     ${theme.muted('Searching lyrics catalog in background…')}`;
        } else {
          lineContent = ' ';
        }
      } else if (lyricsNotFound && preparedLines.length === 0) {
        if (i === 0) {
          const msg = truncate(`No lyrics found for "${info.name}".`, Math.max(12, contentWidth - 8));
          lineContent = `  ${theme.paused('✖')}  ${theme.muted(msg)}`;
        } else {
          lineContent = ' ';
        }
      } else if (lineIdx < preparedLines.length) {
        const line = preparedLines[lineIdx];
        const timeBadge = `[${line.timeFormatted}]`;
        const maxTextLen = contentWidth - stringWidth(timeBadge) - 10;
        const cleanText = truncate(line.text, Math.max(10, maxTextLen));

        if (lineIdx < state.activeIdx) {
          // Sung line (completed within this chunk)
          const mark = theme.muted('✓');
          const time = theme.muted(timeBadge);
          const txt = theme.muted(cleanText);
          lineContent = `  ${mark}  ${time}  ${txt}`;
        } else if (lineIdx === state.activeIdx) {
          // Active current line (highlighted 0.75s in advance)
          const mark = theme.playing('▶');
          const time = theme.accent(timeBadge);
          const txt = bold(theme.primary(cleanText));
          lineContent = `  ${mark}  ${time}  ${txt}`;
        } else {
          // Upcoming line in chunk
          const mark = ' ';
          const time = theme.muted(timeBadge);
          const txt = theme.text(cleanText);
          lineContent = `  ${mark}  ${time}  ${txt}`;
        }
      } else {
        // Blank line padding if last chunk has fewer than 4 lines
        lineContent = ' ';
      }

      const pad = Math.max(0, contentWidth - stringWidth(lineContent));
      linesOut.push(`${theme.border('│')}${lineContent}${' '.repeat(pad)}${theme.border('│')}`);
    }

    linesOut.push(`${theme.border('│')}${' '.repeat(contentWidth)}${theme.border('│')}`);

    // Bottom progress, page & volume indicator
    const progBar = renderProgressBar({
      currentSec: posSec,
      totalSec: durSec,
      width: 14,
    });
    const timeDisplay = `${info.positionFormatted} / ${info.durationFormatted}`;
    const pageDisplay = preparedLines.length > 0 ? `Page ${state.chunkIndex + 1}/${state.totalChunks}` : 'Page -/-';
    const displayVol = pendingVolume ?? info.volume;
    const volDisplay = `🔊 ${displayVol}%`;
    const bottomContent = `  ${progBar}  ${theme.muted(timeDisplay)}  ${theme.muted(pageDisplay)}  ${theme.muted(volDisplay)}`;
    const botPad = Math.max(0, contentWidth - stringWidth(bottomContent));
    linesOut.push(`${theme.border('│')}${bottomContent}${' '.repeat(botPad)}${theme.border('│')}`);

    // Bottom border & responsive backend activity footer
    linesOut.push(`${theme.border('╰' + '─'.repeat(contentWidth) + '╯')}`);
    const footerStatus: LiveActionStatus | null =
      actionStatus ||
      (isFetchingLyrics
        ? { label: `Fetching lyrics for "${truncate(info.name, 26)}"…`, startedAt: lyricsFetchStartedAt || Date.now(), tone: 'busy' }
        : null);
    linesOut.push(formatLiveActionFooter(footerStatus, spinnerIdx, idleHint));

    return linesOut.join('\n') + '\n';
  };

  let lyricsFetchStartedAt = 0;

  const paintCurrentFrame = () => {
    if (!isRunning) return;
    const displayInfo = pendingVolume !== null ? { ...lastInfo, volume: pendingVolume } : lastInfo;
    const output = renderFrame(displayInfo);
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

  const ensureSpinnerTicking = () => {
    if (spinnerTimer || !isRunning) return;
    spinnerTimer = setInterval(() => {
      if (!isRunning) return;
      const busy = isFetchingLyrics || actionStatus?.tone === 'busy';
      if (!busy) {
        stopSpinnerIfIdle();
        return;
      }
      spinnerIdx = (spinnerIdx + 1) % BRAILLE_FRAMES.length;
      if (!isDrawing) {
        paintCurrentFrame();
      }
    }, 100);
  };

  const setBusyStatus = (label: string) => {
    if (actionClearTimer) {
      clearTimeout(actionClearTimer);
      actionClearTimer = null;
    }
    actionStatus = { label, startedAt: Date.now(), tone: 'busy' };
    ensureSpinnerTicking();
    paintCurrentFrame();
  };

  const setTransientStatus = (label: string, tone: 'ok' | 'err', ms = 1600) => {
    if (actionClearTimer) {
      clearTimeout(actionClearTimer);
      actionClearTimer = null;
    }
    actionStatus = { label, startedAt: Date.now(), tone };
    stopSpinnerIfIdle();
    paintCurrentFrame();
    actionClearTimer = setTimeout(() => {
      actionStatus = null;
      if (isRunning) paintCurrentFrame();
    }, ms);
  };

  const clearBusyStatus = (label?: string) => {
    if (actionStatus && (!label || actionStatus.label === label)) {
      actionStatus = null;
      stopSpinnerIfIdle();
    }
  };

  const startNonBlockingLyricsFetch = (info: TrackInfo) => {
    const gen = ++lyricsGeneration;
    isFetchingLyrics = true;
    lyricsNotFound = false;
    lyricsFetchStartedAt = Date.now();
    currentLyrics = null;
    preparedLines = [];
    ensureSpinnerTicking();

    fetchLyrics(info.name, info.artist)
      .then((newLyrics) => {
        if (!isRunning || gen !== lyricsGeneration) return;
        isFetchingLyrics = false;
        stopSpinnerIfIdle();
        if (newLyrics && newLyrics.lines.length > 0) {
          currentLyrics = newLyrics;
          const newDur = info.durationMs > 0 ? info.durationMs / 1000 : 180;
          preparedLines = prepareLyricsLines(currentLyrics, newDur);
        } else {
          lyricsNotFound = true;
        }
        draw();
      })
      .catch(() => {
        if (!isRunning || gen !== lyricsGeneration) return;
        isFetchingLyrics = false;
        lyricsNotFound = true;
        stopSpinnerIfIdle();
        draw();
      });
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

      if (info) {
        lastInfo = info;
        // Check if track changed during dynamic lyrics — kick off non-blocking fetch
        const trackId = info.id || info.name;
        if (trackId !== currentTrackId && info.name !== currentTrackName) {
          currentTrackId = trackId;
          currentTrackName = info.name;
          startNonBlockingLyricsFetch(info);
        }
      }

      paintCurrentFrame();
    } finally {
      isDrawing = false;
      if (hasPendingDraw && isRunning) {
        hasPendingDraw = false;
        setTimeout(draw, 40);
      }
    }
  };

  await draw();
  const interval = setInterval(draw, 180);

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
      const baseVol = pendingVolume ?? lastInfo.volume ?? 75;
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
          lastInfo = { ...lastInfo, volume: applied };
        } finally {
          clearBusyStatus(label);
          draw();
        }
      }, 130);
    };

    const onData = (chunk: Buffer) => {
      if (!isRunning) return;
      const str = chunk.toString();

      // Exit on 'q', 'Q', Esc, Ctrl+C, or Enter
      if (
        str === 'q' ||
        str === 'Q' ||
        str === '\u001b' ||
        str === '\u0003' ||
        str === '\x03' ||
        str === '\r' ||
        str === '\n'
      ) {
        cleanup();
        return;
      }

      if (str === ' ') {
        const label = lastInfo.state === 'playing' ? 'Pausing playback…' : 'Resuming playback…';
        setBusyStatus(label);
        togglePlay()
          .finally(() => {
            clearBusyStatus(label);
            draw();
          });
      } else if (str === 'n' || str === 'N') {
        const label = 'Skipping to next track (resolving stream)…';
        setBusyStatus(label);
        next()
          .then((ok) => {
            clearBusyStatus(label);
            if (!ok) {
              setTransientStatus('No next track available', 'err');
            } else {
              setTimeout(draw, 120);
            }
          })
          .catch(() => {
            clearBusyStatus(label);
            setTransientStatus('Could not skip to next track', 'err');
          });
      } else if (str === 'p' || str === 'P') {
        const label = 'Loading previous track…';
        setBusyStatus(label);
        previous()
          .then((ok) => {
            clearBusyStatus(label);
            if (!ok) {
              setTransientStatus('No previous track available', 'err');
            } else {
              setTimeout(draw, 120);
            }
          })
          .catch(() => {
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
