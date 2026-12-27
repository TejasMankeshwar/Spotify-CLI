import test from 'node:test';
import assert from 'node:assert/strict';
import { parseLyricsMode, parseSyncedLrc } from '../src/spotify/lyrics.ts';
import { computeChunkState, prepareLyricsLines } from '../src/ui/dynamic-lyrics.ts';
import {
  containsIndic,
  containsUrdu,
  transliterateIndic,
  transliterateUrdu,
  transliterateLyrics,
} from '../src/spotify/transliterate.ts';
import type { LyricsResult, LyricLine } from '../src/spotify/types.ts';

test('parseLyricsMode defaults to full lyrics unless -d is specifically provided', () => {
  assert.equal(parseLyricsMode('-d'), 'dynamic');
  assert.equal(parseLyricsMode('--dynamic'), 'dynamic');
  assert.equal(parseLyricsMode('dynamic'), 'dynamic');
  assert.equal(parseLyricsMode('-l'), 'dynamic');
  assert.equal(parseLyricsMode('--live'), 'dynamic');
  assert.equal(parseLyricsMode('-d extra'), 'dynamic');

  assert.equal(parseLyricsMode(''), 'full');
  assert.equal(parseLyricsMode(undefined), 'full');
  assert.equal(parseLyricsMode('-f'), 'full');
  assert.equal(parseLyricsMode('--full'), 'full');
  assert.equal(parseLyricsMode('full'), 'full');
  assert.equal(parseLyricsMode('anything'), 'full');
});

test('computeChunkState implements 0.75s lead-in and 4-line chunk transitions', () => {
  const sampleLines: LyricLine[] = [
    { timeSec: 0, timeFormatted: '00:00', text: 'Line 0' },
    { timeSec: 4, timeFormatted: '00:04', text: 'Line 1' },
    { timeSec: 8, timeFormatted: '00:08', text: 'Line 2' },
    { timeSec: 12, timeFormatted: '00:12', text: 'Line 3' },
    { timeSec: 16, timeFormatted: '00:16', text: 'Line 4' },
    { timeSec: 20, timeFormatted: '00:20', text: 'Line 5' },
    { timeSec: 24, timeFormatted: '00:24', text: 'Line 6' },
    { timeSec: 28, timeFormatted: '00:28', text: 'Line 7' },
    { timeSec: 32, timeFormatted: '00:32', text: 'Line 8' },
  ];

  const stateAtStart = computeChunkState(0, sampleLines, 0.75);
  assert.equal(stateAtStart.activeIdx, 0);
  assert.equal(stateAtStart.chunkIndex, 0);
  assert.equal(stateAtStart.totalChunks, 3);
  assert.equal(stateAtStart.chunkLines.length, 4);
  assert.equal(stateAtStart.chunkLines[0].text, 'Line 0');
  assert.equal(stateAtStart.chunkLines[3].text, 'Line 3');

  const stateBeforeLine1 = computeChunkState(3.24, sampleLines, 0.75);
  assert.equal(stateBeforeLine1.activeIdx, 0);

  const stateAtLeadIn1 = computeChunkState(3.25, sampleLines, 0.75);
  assert.equal(stateAtLeadIn1.activeIdx, 1);
  assert.equal(stateAtLeadIn1.chunkIndex, 0);

  const stateBeforeChunk2 = computeChunkState(15.24, sampleLines, 0.75);
  assert.equal(stateBeforeChunk2.activeIdx, 3);
  assert.equal(stateBeforeChunk2.chunkIndex, 0);

  const stateAtChunk2 = computeChunkState(15.25, sampleLines, 0.75);
  assert.equal(stateAtChunk2.activeIdx, 4);
  assert.equal(stateAtChunk2.chunkIndex, 1);
  assert.equal(stateAtChunk2.chunkLines[0].text, 'Line 4');
  assert.equal(stateAtChunk2.chunkLines[3].text, 'Line 7');

  const stateAtChunk3 = computeChunkState(31.25, sampleLines, 0.75);
  assert.equal(stateAtChunk3.activeIdx, 8);
  assert.equal(stateAtChunk3.chunkIndex, 2);
  assert.equal(stateAtChunk3.chunkLines[0].text, 'Line 8');
});

test('prepareLyricsLines generates estimated timestamps for unsynced lyrics', () => {
  const unsynced: LyricsResult = {
    trackName: 'Test Song',
    artistName: 'Test Artist',
    synced: false,
    source: 'genius',
    lines: [
      { timeSec: 0, timeFormatted: '--:--', text: 'First line' },
      { timeSec: 0, timeFormatted: '--:--', text: 'Second line' },
      { timeSec: 0, timeFormatted: '--:--', text: 'Third line' },
    ],
  };

  const prepared = prepareLyricsLines(unsynced, 120);
  assert.equal(prepared.length, 3);
  assert.equal(prepared[0].timeFormatted, '00:00');
  assert.equal(prepared[1].timeFormatted, '00:40');
  assert.equal(prepared[2].timeFormatted, '01:20');
});

test('containsIndic accurately detects Devanagari, Gurmukhi, and other Indic scripts', () => {
  assert.equal(containsIndic('मेरे हुस्न के अलावा कभी दिल भी...'), true);
  assert.equal(containsIndic('ਹੁਸਨ ਤੇਰਾ ਤੌਬਾ-ਤੌਬਾ'), true);
  assert.equal(containsIndic('আমি তোমায় ভালোবাসি'), true);
  assert.equal(containsIndic('నాటు నాటు'), true);
  assert.equal(containsIndic('Bohemian Rhapsody Queen'), false);
  assert.equal(containsIndic('12345 !@#$%'), false);
});

test('transliterateIndic accurately romanizes Devanagari and Gurmukhi into natural English script', () => {
  const husnLine = transliterateIndic('मेरे हुस्न के अलावा कभी दिल भी...');
  assert.equal(husnLine, 'Mere husn ke alawa kabhi dil bhi...');

  assert.equal(transliterateIndic('इश्क़ में दिल बना है'), 'Ishq mein dil bana hai');
  assert.equal(transliterateIndic('इश्क़ में दिल फ़ना है, ohh'), 'Ishq mein dil fana hai, ohh');
  assert.equal(transliterateIndic('क्या इतनी आसान हैं?'), 'Kya itni aasaan hain?');
  assert.equal(transliterateIndic('हाँ, कितनी नादान मैं'), 'Haan, kitni nadaan main');
  assert.equal(transliterateIndic('मैंने तुझको चुना है, ohh, oh'), 'Maine tujhko chuna hai, ohh, oh');

  assert.equal(transliterateIndic('ਹੁਸਨ ਤੇਰਾ ਤੌਬਾ-ਤੌਬਾ, ਤੌਬਾ-ਤੌਬਾ'), 'Husn tera tauba-tauba, tauba-tauba');
  assert.equal(transliterateIndic('(ਹਾਂ, ਤੌਬਾ-ਤੌਬਾ) Yeah Proof'), '(Haan, tauba-tauba) Yeah Proof');

  assert.equal(transliterateIndic("I'm blinded by the lights"), "I'm blinded by the lights");
});

test('transliterateLyrics converts entire LyricsResult object and flags transliterated: true', () => {
  const indicLyrics: LyricsResult = {
    trackName: 'Husn',
    artistName: 'Anuv Jain',
    synced: true,
    lines: [
      { timeSec: 10, timeFormatted: '00:10', text: 'देखो-देखो, कैसी बातें यहाँ की' },
      { timeSec: 25, timeFormatted: '00:25', text: 'मेरे हुस्न के अलावा कभी दिल भी...' },
    ],
  };

  const romanized = transliterateLyrics(indicLyrics);
  assert.equal(romanized.transliterated, true);
  assert.equal(romanized.lines[1].text, 'Mere husn ke alawa kabhi dil bhi...');
  assert.equal(romanized.lines[1].timeSec, 25);
  assert.equal(romanized.lines[1].timeFormatted, '00:25');

  const englishLyrics: LyricsResult = {
    trackName: 'Starboy',
    artistName: 'The Weeknd',
    synced: true,
    lines: [{ timeSec: 10, timeFormatted: '00:10', text: "I'm tryna put you in the worst mood" }],
  };
  const untouched = transliterateLyrics(englishLyrics);
  assert.equal(untouched.transliterated, undefined);
  assert.equal(untouched.lines[0].text, "I'm tryna put you in the worst mood");
});

test('containsUrdu and transliterateUrdu romanize Urdu lyrics into English script', () => {
  assert.equal(containsUrdu('تیری میری کہانی ہے بارشوں کا پانی'), true);
  assert.equal(containsUrdu('Hello world'), false);

  const romanizedLine = transliterateUrdu('دل میں تم ہو، آنکھوں میں خواب ہیں');
  assert.equal(containsUrdu(romanizedLine), false);
  assert.ok(romanizedLine.toLowerCase().includes('dil'));
  assert.ok(romanizedLine.toLowerCase().includes('tum'));

  const urduLyrics: LyricsResult = {
    trackName: 'Khamoshiyan',
    artistName: 'Arijit Singh',
    synced: true,
    lines: [
      { timeSec: 12, timeFormatted: '00:12', text: 'تیرا میرا رشتہ ہے کیسا' },
      { timeSec: 18, timeFormatted: '00:18', text: 'دل نہیں لگتا تیرے بنا' },
    ],
  };

  const result = transliterateLyrics(urduLyrics);
  assert.equal(result.transliterated, true);
  assert.equal(containsUrdu(result.lines[0].text), false);
  assert.equal(containsUrdu(result.lines[1].text), false);
  assert.ok(result.lines[0].text.toLowerCase().includes('tera'));
  assert.ok(result.lines[1].text.toLowerCase().includes('dil'));
  assert.ok(result.lines[1].text.toLowerCase().includes('nahin'));
  assert.ok(result.lines[1].text.toLowerCase().includes('lagta'));
  assert.ok(result.lines[1].text.toLowerCase().includes('bina'));

  assert.equal(
    transliterateUrdu('تیری میری کہانی ہے بارشوں کا پانی'),
    'Teri meri kahani hai baarishon ka paani'
  );
  assert.equal(transliterateUrdu('عشق میں مر جاواں'), 'Ishq main mar jaawaan');
  assert.equal(
    transliterateUrdu('بےقرار دل کو ابھی انتظار ہے'),
    'Beqaraar dil ko abhi intezaar hai'
  );
  assert.equal(
    transliterateUrdu('تنہائیوں میں یادیں ستاتی ہیں'),
    'Tanhaiyon main yaadein sataati hain'
  );
});

test('parseSyncedLrc preserves sub-second timestamps and applies LRC [offset:] tags accurately', () => {
  const lrc = [
    '[offset:+500]',
    '[00:05.75]Line one',
    '[01:02.250]Line two',
  ].join('\n');
  const parsed = parseSyncedLrc(lrc);
  assert.equal(parsed.length, 2);
  assert.ok(Math.abs(parsed[0].timeSec - 5.25) < 0.001);
  assert.ok(Math.abs(parsed[1].timeSec - 61.75) < 0.001);
});
