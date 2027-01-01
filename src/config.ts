import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import type { ThemeName } from './theme.ts';

export type HeadlessMode = 'total' | 'pseudo';
export type RepeatMode = 'off' | 'context' | 'track';

export interface SessionQueueItem {
  id: string;
  name: string;
  artist: string;
  album: string;
  durationMs: number;
  contextUri?: string;
}

export interface UserConfig {
  theme: ThemeName;
  volumeStep: number;
  autoDisplayCardOnPlay: boolean;
  headlessMode?: HeadlessMode;
  volume?: number;
  volumeDirtyForApp?: boolean;
  isShuffling?: boolean;
  isRepeating?: boolean;
  repeatMode?: RepeatMode;
  settingsDirtyForApp?: boolean;
  spotifyClientId?: string;
  spotifyClientSecret?: string;
  pinnedPlaylists?: string[];
}

export interface PlaybackSession {
  trackUri: string;
  trackName: string;
  artist: string;
  album: string;
  contextUri?: string;
  queueTracks?: SessionQueueItem[];
  positionMs: number;
  durationMs: number;
  timestamp: number;
  source?: 'standalone' | 'applescript';
  pendingAppSync?: boolean;
}

const DEFAULT_CONFIG: UserConfig = {
  theme: 'spotify',
  volumeStep: 5,
  autoDisplayCardOnPlay: true,
  headlessMode: 'total',
  volume: 75,
};

const CONFIG_DIR = path.join(os.homedir(), '.config', 'spotify-cli');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const CACHE_FILE = path.join(CONFIG_DIR, 'track_cache.json');
const SESSION_FILE = path.join(CONFIG_DIR, 'session.json');

// Built-in seed cache for instant zero-latency playback of top searched tracks
const INITIAL_TRACK_CACHE: Record<string, string> = {
  'no brainer': 'spotify:track:5WvAo7DNuPRmk4APhdPzi8',
  'no brainer dj khaled': 'spotify:track:5WvAo7DNuPRmk4APhdPzi8',
  'tauba tauba': 'spotify:track:1WaqQIJ0iENGWZ1QmYvYNK',
  'tauba tauba karan aujla': 'spotify:track:1WaqQIJ0iENGWZ1QmYvYNK',
  'do din ka mela': 'spotify:track:4Ongy8kfa8yZ6LCGqcV2WG',
  'do din ka ye mela': 'spotify:track:2lt1LGayyl1TFTJYgslVyz',
  'do din ka ye mela rahul ram': 'spotify:track:2lt1LGayyl1TFTJYgslVyz',
  'do din ka mela gulabo sitabo': 'spotify:track:2lt1LGayyl1TFTJYgslVyz',
  'kabira': 'spotify:track:4bD9z9qa4qg9BhryvYWB7c',
  'kabira encore': 'spotify:track:6C7AqDxRmBxKLoeJ4HxdHU',
  'shape of you': 'spotify:track:0FE9t6xYkqWXU2ahLh6D8X',
  'starboy': 'spotify:track:5aAx2yezTd8zXrkmtKl66Z',
  'bohemian rhapsody': 'spotify:track:2OBofMJx94NryV2SK8p8Zf',
  'kesariya': 'spotify:track:4UMIv5jd9gK98a39BQRD9X',
  'blinding lights': 'spotify:track:0sf12qNH5qcw8qpgymFOqD',
  'believer': 'spotify:track:0pqTrk04U0m9uVj5Kx4YwV',
  'espresso': 'spotify:track:2HRqTpkrFuEMivW9tf4hk2',
  'espresso sabrina carpenter': 'spotify:track:2HRqTpkrFuEMivW9tf4hk2',
};

export function loadTrackCache(): Record<string, string> {
  try {
    if (fs.existsSync(CACHE_FILE)) {
      const data = fs.readFileSync(CACHE_FILE, 'utf-8');
      return { ...INITIAL_TRACK_CACHE, ...JSON.parse(data) };
    }
  } catch { }
  return { ...INITIAL_TRACK_CACHE };
}

export function findInTrackCache(key: string): string | null {
  const cache = loadTrackCache();
  const raw = key.toLowerCase().trim();
  if (cache[raw]) return cache[raw];

  const norm = raw.replace(/[\(\)\[\]\"\'\-]/g, ' ').replace(/\s+/g, ' ').trim();
  if (cache[norm]) return cache[norm];

  for (const [k, v] of Object.entries(cache)) {
    const kNorm = k.toLowerCase().replace(/[\(\)\[\]\"\'\-]/g, ' ').replace(/\s+/g, ' ').trim();
    if (kNorm === norm || kNorm === raw || norm.startsWith(kNorm) || kNorm.startsWith(norm)) {
      return v;
    }
  }
  return null;
}

export function saveTrackCacheItem(key: string, uri: string): void {
  try {
    if (!fs.existsSync(CONFIG_DIR)) {
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
    }
    const current = loadTrackCache();
    current[key.toLowerCase().trim()] = uri.trim();
    fs.writeFileSync(CACHE_FILE, JSON.stringify(current, null, 2), 'utf-8');
  } catch { }
}

let inMemoryConfig: UserConfig | null = null;
let inMemorySession: PlaybackSession | null = null;

function getWritableDataFile(fileName: string, primaryFile: string): string {
  try {
    if (!fs.existsSync(CONFIG_DIR)) {
      fs.mkdirSync(CONFIG_DIR, { recursive: true });
    }
    fs.accessSync(CONFIG_DIR, fs.constants.R_OK | fs.constants.W_OK);
    return primaryFile;
  } catch {
    const fallbackDir = path.join(os.tmpdir(), 'spotify-cli');
    try {
      if (!fs.existsSync(fallbackDir)) {
        fs.mkdirSync(fallbackDir, { recursive: true });
      }
    } catch {}
    return path.join(fallbackDir, fileName);
  }
}

export function loadConfig(): UserConfig {
  try {
    const filePath = getWritableDataFile('config.json', CONFIG_FILE);
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf-8');
      const loaded: UserConfig = { ...DEFAULT_CONFIG, ...JSON.parse(data) };
      inMemoryConfig = loaded;
      return loaded;
    }
  } catch {}
  return inMemoryConfig ? { ...inMemoryConfig } : { ...DEFAULT_CONFIG };
}

export function saveConfig(config: Partial<UserConfig>): UserConfig {
  const current = loadConfig();
  const updated: UserConfig = { ...current, ...config };
  inMemoryConfig = updated;
  try {
    const filePath = getWritableDataFile('config.json', CONFIG_FILE);
    fs.writeFileSync(filePath, JSON.stringify(updated, null, 2), 'utf-8');
  } catch {}
  return updated;
}

function getSessionFilePath(): string {
  return getWritableDataFile('session.json', SESSION_FILE);
}

export function getHeadlessMode(): HeadlessMode {
  const cfg = loadConfig();
  return cfg.headlessMode === 'pseudo' ? 'pseudo' : 'total';
}

export function loadLastSession(): PlaybackSession | null {
  try {
    const filePath = getSessionFilePath();
    if (fs.existsSync(filePath)) {
      const data = fs.readFileSync(filePath, 'utf-8');
      const session = JSON.parse(data);
      if (session && session.trackUri) {
        inMemorySession = session as PlaybackSession;
        return inMemorySession;
      }
    }
  } catch { }
  return inMemorySession;
}

export function saveLastSession(update: Partial<PlaybackSession>): void {
  const current = loadLastSession() || {
    trackUri: '',
    trackName: '',
    artist: '',
    album: '',
    positionMs: 0,
    durationMs: 0,
    timestamp: Date.now(),
  };
  const isNewTrack = Boolean(update.trackUri && current.trackUri && update.trackUri !== current.trackUri);
  const trackedInCurrentQueue = Boolean(
    isNewTrack &&
      update.source === 'applescript' &&
      Array.isArray(current.queueTracks) &&
      current.queueTracks.some((q) => q.id === update.trackUri)
  );
  const clearContext = isNewTrack && update.contextUri === undefined && !trackedInCurrentQueue;
  const merged: PlaybackSession = {
    ...current,
    ...(clearContext ? { contextUri: undefined, queueTracks: undefined } : {}),
    ...update,
    timestamp: Date.now(),
  };
  if (merged.trackUri) {
    inMemorySession = merged;
    try {
      const filePath = getSessionFilePath();
      fs.writeFileSync(filePath, JSON.stringify(merged, null, 2), 'utf-8');
    } catch { }
  }
}


