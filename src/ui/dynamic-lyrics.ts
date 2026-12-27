import { getTrackInfo } from '../spotify/player.ts';
import { fetchLyrics } from '../spotify/lyrics.ts';
import { getTheme } from '../theme.ts';
import { bold, stringWidth } from './ansi.ts';
import { renderProgressBar } from './progress.ts';
import { createSpinner, BRAILLE_FRAMES, formatLiveActionFooter, type LiveActionStatus } from './spinner.ts';
import { runInteractiveHudSession, type LiveHudController } from './live-hud.ts';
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

  const initialInfo = await getTrackInfo();
  if (!initialInfo) {
    stdout.write(`  ${theme.paused('✖')} Spotify is not currently running or has no active track.\n\n`);
    return;
  }

  let currentLyrics = initialLyrics || null;
  let currentTrackId = initialInfo.id || initialInfo.name;
  let currentTrackName = initialInfo.name;
  let isFetchingLyrics = false;
  let lyricsNotFound = false;
  let lyricsGeneration = 0;
  let lyricsFetchStartedAt = 0;

  if (!currentLyrics) {
    const spinner = createSpinner(`Fetching lyrics for "${initialInfo.name}"...`).start();
    const initialDurSec = initialInfo.durationMs > 0 ? Math.round(initialInfo.durationMs / 1000) : undefined;
    currentLyrics = await fetchLyrics(initialInfo.name, initialInfo.artist, initialDurSec);
    if (!currentLyrics || currentLyrics.lines.length === 0) {
      spinner.fail(`No lyrics found for "${initialInfo.name}" by ${initialInfo.artist}.`);
      return;
    }
    spinner.succeed(`Loaded lyrics for ${theme.heading(currentLyrics.trackName)} by ${theme.secondary(currentLyrics.artistName)}.`);
    await new Promise((r) => setTimeout(r, 300));
  }

  const durationSec = initialInfo.durationMs > 0 ? initialInfo.durationMs / 1000 : 180;
  let preparedLines = prepareLyricsLines(currentLyrics, durationSec);

  const targetWidth = Math.min(68, Math.max(54, (stdout.columns || 80) - 4));
  const contentWidth = targetWidth - 2;
  const idleHint = '[Space: Play/Pause, n: Next, p: Prev, +/–: Vol, q/Esc: Exit]';

  const startNonBlockingLyricsFetch = (info: TrackInfo, hud: LiveHudController) => {
    const gen = ++lyricsGeneration;
    isFetchingLyrics = true;
    lyricsNotFound = false;
    lyricsFetchStartedAt = Date.now();
    currentLyrics = null;
    preparedLines = [];
    hud.ensureSpinner();

    const targetDurSec = info.durationMs > 0 ? Math.round(info.durationMs / 1000) : undefined;
    fetchLyrics(info.name, info.artist, targetDurSec)
      .then((newLyrics) => {
        if (!hud.isRunning() || gen !== lyricsGeneration) return;
        isFetchingLyrics = false;
        hud.stopSpinnerIfIdle();
        if (newLyrics && newLyrics.lines.length > 0) {
          currentLyrics = newLyrics;
          const newDur = info.durationMs > 0 ? info.durationMs / 1000 : 180;
          preparedLines = prepareLyricsLines(currentLyrics, newDur);
        } else {
          lyricsNotFound = true;
        }
        hud.scheduleDraw();
      })
      .catch(() => {
        if (!hud.isRunning() || gen !== lyricsGeneration) return;
        isFetchingLyrics = false;
        lyricsNotFound = true;
        hud.stopSpinnerIfIdle();
        hud.scheduleDraw();
      });
  };

  await runInteractiveHudSession({
    initialInfo,
    pollIntervalMs: 180,
    exitOnEnter: true,
    nextBusyLabel: 'Skipping to next track (resolving stream)…',
    isExternallyBusy: () => isFetchingLyrics,
    onTrackPoll: (info, hud) => {
      const trackId = info.id || info.name;
      if (trackId !== currentTrackId && info.name !== currentTrackName) {
        currentTrackId = trackId;
        currentTrackName = info.name;
        startNonBlockingLyricsFetch(info, hud);
      }
    },
    renderFrame: ({ info: rawInfo, actionStatus, spinnerIdx }) => {
      const info = rawInfo || initialInfo;
      const posSec = typeof info.positionMs === 'number' ? info.positionMs / 1000 : info.positionSec;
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
      const sub = `  ${theme.primary(theme.symbol)} ${bold(theme.text(titleText))}`;
      linesOut.push(`${theme.border('│')}${sub}${' '.repeat(Math.max(0, contentWidth - stringWidth(sub)))}${theme.border('│')}`);
      linesOut.push(`${theme.border('│')}${' '.repeat(contentWidth)}${theme.border('│')}`);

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
          lineContent =
            i === 0
              ? `  ${theme.paused('✖')}  ${theme.muted(truncate(`No lyrics found for "${info.name}".`, Math.max(12, contentWidth - 8)))}`
              : ' ';
        } else if (lineIdx < preparedLines.length) {
          const line = preparedLines[lineIdx];
          const timeBadge = `[${line.timeFormatted}]`;
          const maxTextLen = contentWidth - stringWidth(timeBadge) - 10;
          const cleanText = truncate(line.text, Math.max(10, maxTextLen));

          if (lineIdx < state.activeIdx) {
            lineContent = `  ${theme.muted('✓')}  ${theme.muted(timeBadge)}  ${theme.muted(cleanText)}`;
          } else if (lineIdx === state.activeIdx) {
            lineContent = `  ${theme.playing('▶')}  ${theme.accent(timeBadge)}  ${bold(theme.primary(cleanText))}`;
          } else {
            lineContent = `     ${theme.muted(timeBadge)}  ${theme.text(cleanText)}`;
          }
        } else {
          lineContent = ' ';
        }

        const pad = Math.max(0, contentWidth - stringWidth(lineContent));
        linesOut.push(`${theme.border('│')}${lineContent}${' '.repeat(pad)}${theme.border('│')}`);
      }

      linesOut.push(`${theme.border('│')}${' '.repeat(contentWidth)}${theme.border('│')}`);

      const progBar = renderProgressBar({ currentSec: posSec, totalSec: durSec, width: 14 });
      const timeDisplay = `${info.positionFormatted} / ${info.durationFormatted}`;
      const pageDisplay = preparedLines.length > 0 ? `Page ${state.chunkIndex + 1}/${state.totalChunks}` : 'Page -/-';
      const bottomContent = `  ${progBar}  ${theme.muted(timeDisplay)}  ${theme.muted(pageDisplay)}  ${theme.muted(`🔊 ${info.volume}%`)}`;
      const botPad = Math.max(0, contentWidth - stringWidth(bottomContent));
      linesOut.push(`${theme.border('│')}${bottomContent}${' '.repeat(botPad)}${theme.border('│')}`);

      linesOut.push(`${theme.border('╰' + '─'.repeat(contentWidth) + '╯')}`);
      const footerStatus: LiveActionStatus | null =
        actionStatus ||
        (isFetchingLyrics
          ? { label: `Fetching lyrics for "${truncate(info.name, 26)}"…`, startedAt: lyricsFetchStartedAt || Date.now(), tone: 'busy' }
          : null);
      linesOut.push(formatLiveActionFooter(footerStatus, spinnerIdx, idleHint));

      return linesOut.join('\n') + '\n';
    },
  });
}
