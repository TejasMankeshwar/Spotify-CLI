import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { getConfigDir } from './daemon.ts';

export interface StandaloneDaemonInfo {
  pid: number;
  port: number;
  token: string;
  version?: string;
}

export function getStandaloneWorkerVersion(): string {
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      'standalone-worker.ts',
      'standalone.ts',
      'standalone-audio.ts',
      'standalone-process.ts',
      'media-bridge.ts',
    ];
    return files
      .map((f) => {
        const p = path.join(dir, f);
        const st = fs.existsSync(p) ? fs.statSync(p) : null;
        return st ? `${f}:${Math.floor(st.mtimeMs)}:${st.size}` : f;
      })
      .join('|');
  } catch {
    return '1';
  }
}

export function getStandaloneDir(): string {
  const dir = path.join(getConfigDir(), 'standalone');
  try {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  } catch {}
  return dir;
}

export function getDaemonInfoFile(): string {
  return path.join(getStandaloneDir(), 'daemon.json');
}

function getHandoffLockFile(): string {
  return path.join(getStandaloneDir(), 'handoff.lock');
}

export function isHandoffInProgress(): boolean {
  try {
    const file = getHandoffLockFile();
    if (!fs.existsSync(file)) return false;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw.ts !== 'number') return false;
    if (typeof raw.pid === 'number') {
      try {
        process.kill(raw.pid, 0);
      } catch {
        fs.unlinkSync(file);
        return false;
      }
    }
    if (Date.now() - raw.ts > 12000) {
      fs.unlinkSync(file);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function acquireHandoffLock(): boolean {
  const file = getHandoffLockFile();
  const writeLock = () => {
    fs.writeFileSync(file, JSON.stringify({ pid: process.pid, ts: Date.now() }), { flag: 'wx' });
  };
  try {
    writeLock();
    return true;
  } catch {
    if (!isHandoffInProgress()) {
      try {
        if (fs.existsSync(file)) fs.unlinkSync(file);
        writeLock();
        return true;
      } catch {}
    }
    return false;
  }
}

export function releaseHandoffLock(): void {
  try {
    const file = getHandoffLockFile();
    if (!fs.existsSync(file)) return;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || raw.pid === process.pid || Date.now() - raw.ts > 12000) {
      fs.unlinkSync(file);
    }
  } catch {}
}

export async function waitForHandoffCompletion(maxWaitMs = 8000): Promise<void> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline && isHandoffInProgress()) {
    await new Promise((r) => setTimeout(r, 150));
  }
}

export function readDaemonInfo(): StandaloneDaemonInfo | null {
  const file = getDaemonInfoFile();
  try {
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (raw && typeof raw.pid === 'number' && typeof raw.port === 'number' && typeof raw.token === 'string') {
      process.kill(raw.pid, 0);
      return raw as StandaloneDaemonInfo;
    }
  } catch {
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {}
  }
  return null;
}

export async function daemonRequest<T = any>(
  info: StandaloneDaemonInfo,
  method: string,
  route: string,
  body?: any,
  timeoutMs = 5000
): Promise<{ ok: boolean; status: number; data?: T }> {
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}${route}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'x-daemon-token': info.token,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data: any = undefined;
    try {
      data = text ? JSON.parse(text) : undefined;
    } catch {}
    return { ok: res.ok, status: res.status, data };
  } catch {
    return { ok: false, status: 0 };
  }
}

/**
 * Returns the kill signal for a CLI-owned process entry if it is orphaned,
 * or null if it belongs to the active worker/caller or is unrelated.
 */
export function shouldKillOrphanedProcess(
  pid: number,
  ppid: number,
  cmd: string,
  excludeWorkerPid?: number,
  extraExcludePids?: number[],
  selfPid = process.pid
): 'SIGKILL' | 'SIGTERM' | null {
  if (!Number.isFinite(pid) || pid <= 0 || pid === selfPid) return null;
  if (typeof excludeWorkerPid === 'number' && excludeWorkerPid > 0 && pid === excludeWorkerPid) {
    return null;
  }
  if (extraExcludePids && extraExcludePids.includes(pid)) {
    return null;
  }

  const isWorker = cmd.includes('standalone-worker.ts');
  const isCliFfplay =
    cmd.includes('ffplay') &&
    (cmd.includes('spotify-cli-player') || cmd.includes('loudnorm=I=-14:TP=-1.5:LRA=11'));
  const isCliFfmpeg = cmd.includes('ffmpeg') && cmd.includes('loudnorm=I=-14:TP=-1.5:LRA=11');
  const isMediaBridge = cmd.includes('spotify-cli-media');

  if (typeof excludeWorkerPid === 'number' && excludeWorkerPid > 0 && ppid === excludeWorkerPid && isMediaBridge) {
    return null;
  }

  if (isCliFfplay || isCliFfmpeg) return 'SIGKILL';
  if (isWorker || isMediaBridge) return 'SIGTERM';
  return null;
}

/**
 * Terminates any stray standalone-worker or orphaned CLI audio processes
 * so two tracks can never play simultaneously in total headless mode.
 */
export function killOrphanedStandalonePlayers(excludeWorkerPid?: number, extraExcludePids?: number[]): number {
  let killed = 0;
  try {
    const out = execSync('ps -ax -o pid=,ppid=,command=', { encoding: 'utf8' });
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = trimmed.match(/^(\d+)\s+(\d+)\s+(.*)$/);
      if (!match) continue;
      const pid = parseInt(match[1], 10);
      const ppid = parseInt(match[2], 10);
      const signal = shouldKillOrphanedProcess(pid, ppid, match[3], excludeWorkerPid, extraExcludePids);
      if (signal) {
        try {
          process.kill(pid, 'SIGCONT');
        } catch {}
        try {
          process.kill(pid, signal);
          killed++;
        } catch {}
      }
    }
  } catch {}
  return killed;
}
