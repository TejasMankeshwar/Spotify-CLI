import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { getConfigDir } from './daemon.ts';

const execFileAsync = promisify(execFile);

const MEDIA_BRIDGE_PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>CFBundleExecutable</key>
    <string>spotify-cli-media</string>
    <key>CFBundleIdentifier</key>
    <string>com.tejasmankeshwar.spotify-cli.media</string>
    <key>CFBundleName</key>
    <string>Spotify-CLI</string>
    <key>CFBundleDisplayName</key>
    <string>Spotify-CLI</string>
    <key>CFBundlePackageType</key>
    <string>APPL</string>
    <key>LSUIElement</key>
    <true/>
</dict>
</plist>
`;

const MEDIA_BRIDGE_SWIFT_SOURCE = `import AppKit
import AVFoundation
import Foundation
import MediaPlayer

func claimNowPlayingCapability() {
    if let h = dlopen("/System/Library/PrivateFrameworks/MediaRemote.framework/MediaRemote", RTLD_NOW),
       let sym = dlsym(h, "MRMediaRemoteSetCanBeNowPlayingApplication") {
        typealias SetCanFn = @convention(c) (Bool) -> Void
        let fn = unsafeBitCast(sym, to: SetCanFn.self)
        fn(true)
    }
}

func emitCommand(_ cmd: String, positionSec: Double? = nil) {
    var obj: [String: Any] = ["cmd": cmd]
    if let pos = positionSec {
        obj["positionSec"] = pos
    }
    if let data = try? JSONSerialization.data(withJSONObject: obj),
       let line = String(data: data, encoding: .utf8) {
        print(line)
        fflush(stdout)
    }
}

class MediaBridgeDelegate: NSObject, NSApplicationDelegate {
    private let audioEngine = AVAudioEngine()
    private let silentPlayer = AVAudioPlayerNode()
    private var audioPrepared = false

    private func ensureSilentAudioSession(playing: Bool) {
        if !audioPrepared {
            audioPrepared = true
            let fmt = AVAudioFormat(standardFormatWithSampleRate: 44100, channels: 1)!
            if let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: 4410) {
                buf.frameLength = 4410
                audioEngine.attach(silentPlayer)
                audioEngine.connect(silentPlayer, to: audioEngine.mainMixerNode, format: fmt)
                audioEngine.mainMixerNode.outputVolume = 0
                silentPlayer.scheduleBuffer(buf, at: nil, options: .loops)
            }
        }
        if playing {
            if !audioEngine.isRunning {
                try? audioEngine.start()
            }
            if !silentPlayer.isPlaying {
                silentPlayer.play()
            }
        } else {
            if silentPlayer.isPlaying {
                silentPlayer.pause()
            }
        }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        claimNowPlayingCapability()

        let center = MPRemoteCommandCenter.shared()

        center.togglePlayPauseCommand.isEnabled = true
        center.togglePlayPauseCommand.addTarget { _ in
            emitCommand("toggle")
            return .success
        }

        center.playCommand.isEnabled = true
        center.playCommand.addTarget { _ in
            emitCommand("play")
            return .success
        }

        center.pauseCommand.isEnabled = true
        center.pauseCommand.addTarget { _ in
            emitCommand("pause")
            return .success
        }

        center.nextTrackCommand.isEnabled = true
        center.nextTrackCommand.addTarget { _ in
            emitCommand("next")
            return .success
        }

        center.previousTrackCommand.isEnabled = true
        center.previousTrackCommand.addTarget { _ in
            emitCommand("prev")
            return .success
        }

        center.changePlaybackPositionCommand.isEnabled = true
        center.changePlaybackPositionCommand.addTarget { event in
            if let posEvent = event as? MPChangePlaybackPositionCommandEvent {
                emitCommand("seek", positionSec: posEvent.positionTime)
                return .success
            }
            return .commandFailed
        }

        let np = MPNowPlayingInfoCenter.default()
        np.playbackState = .stopped

        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine() {
                guard let data = line.data(using: .utf8),
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    continue
                }
                DispatchQueue.main.async {
                    let state = (json["state"] as? String) ?? "stopped"
                    if state == "stopped" {
                        self.ensureSilentAudioSession(playing: false)
                        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
                        MPNowPlayingInfoCenter.default().playbackState = .stopped
                        return
                    }

                    let title = (json["title"] as? String) ?? "Spotify CLI"
                    let artist = (json["artist"] as? String) ?? ""
                    let album = (json["album"] as? String) ?? ""
                    let durationSec = (json["durationSec"] as? NSNumber)?.doubleValue ?? 0
                    let positionSec = (json["positionSec"] as? NSNumber)?.doubleValue ?? 0
                    let isPlaying = (state == "playing")

                    self.ensureSilentAudioSession(playing: isPlaying)

                    var info: [String: Any] = [
                        MPMediaItemPropertyTitle: title,
                        MPMediaItemPropertyArtist: artist,
                        MPNowPlayingInfoPropertyElapsedPlaybackTime: positionSec,
                        MPNowPlayingInfoPropertyPlaybackRate: isPlaying ? 1.0 : 0.0,
                        MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.audio.rawValue,
                    ]
                    if !album.isEmpty {
                        info[MPMediaItemPropertyAlbumTitle] = album
                    }
                    if durationSec > 0 {
                        info[MPMediaItemPropertyPlaybackDuration] = durationSec
                    }

                    let npCenter = MPNowPlayingInfoCenter.default()
                    npCenter.nowPlayingInfo = info
                    npCenter.playbackState = isPlaying ? .playing : .paused
                }
            }
            DispatchQueue.main.async {
                NSApplication.shared.terminate(nil)
            }
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let bridgeDelegate = MediaBridgeDelegate()
app.delegate = bridgeDelegate
app.run()
`;

const BRIDGE_VERSION = crypto
  .createHash('sha256')
  .update(MEDIA_BRIDGE_PLIST + MEDIA_BRIDGE_SWIFT_SOURCE)
  .digest('hex')
  .slice(0, 12);

let compileInFlight: Promise<string | null> | null = null;

export function getMediaBridgeAppPath(): string {
  return path.join(getConfigDir(), 'bin', 'SpotifyCLI.app');
}

export function getMediaBridgeBinaryPath(): string {
  return path.join(getMediaBridgeAppPath(), 'Contents', 'MacOS', 'spotify-cli-media');
}

/**
 * Ensures the native macOS MediaPlayer `.app` helper bundle is compiled and up to date.
 * Returns null gracefully on non-macOS systems or if swiftc is unavailable.
 */
export async function ensureMediaBridgeBinary(): Promise<string | null> {
  if (process.platform !== 'darwin') return null;

  const appPath = getMediaBridgeAppPath();
  const binPath = getMediaBridgeBinaryPath();
  const plistPath = path.join(appPath, 'Contents', 'Info.plist');
  const verPath = path.join(appPath, 'Contents', 'version');

  try {
    if (
      fs.existsSync(binPath) &&
      fs.existsSync(plistPath) &&
      fs.existsSync(verPath) &&
      fs.readFileSync(verPath, 'utf8').trim() === BRIDGE_VERSION
    ) {
      return binPath;
    }
  } catch {}

  if (compileInFlight) return compileInFlight;

  compileInFlight = (async () => {
    try {
      const swiftc = fs.existsSync('/usr/bin/swiftc') ? '/usr/bin/swiftc' : 'swiftc';
      const binDir = path.dirname(binPath);
      const contentsDir = path.join(appPath, 'Contents');
      fs.mkdirSync(binDir, { recursive: true });

      const swiftFile = path.join(getConfigDir(), 'bin', 'spotify-cli-media.swift');
      fs.writeFileSync(swiftFile, MEDIA_BRIDGE_SWIFT_SOURCE, 'utf8');
      fs.writeFileSync(plistPath, MEDIA_BRIDGE_PLIST, 'utf8');

      await execFileAsync(
        swiftc,
        [
          '-O',
          swiftFile,
          '-o',
          binPath,
          '-Xlinker',
          '-sectcreate',
          '-Xlinker',
          '__TEXT',
          '-Xlinker',
          '__info_plist',
          '-Xlinker',
          plistPath,
        ],
        { timeout: 30000 }
      );

      // Register .app bundle with LaunchServices so mediaremoted recognizes Spotify-CLI
      const lsreg =
        '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister';
      if (fs.existsSync(lsreg)) {
        await execFileAsync(lsreg, ['-f', appPath], { timeout: 5000 }).catch(() => {});
      }

      fs.writeFileSync(verPath, BRIDGE_VERSION, 'utf8');
      try {
        fs.unlinkSync(swiftFile);
      } catch {}
      return fs.existsSync(binPath) ? binPath : null;
    } catch {
      return null;
    } finally {
      compileInFlight = null;
    }
  })();

  return compileInFlight;
}

export type MediaBridgeCommand =
  | { cmd: 'toggle' }
  | { cmd: 'play' }
  | { cmd: 'pause' }
  | { cmd: 'next' }
  | { cmd: 'prev' }
  | { cmd: 'seek'; positionSec: number };

export function parseMediaBridgeCommand(line: string): MediaBridgeCommand | null {
  try {
    const parsed = JSON.parse(line.trim());
    if (!parsed || typeof parsed.cmd !== 'string') return null;
    if (
      parsed.cmd === 'toggle' ||
      parsed.cmd === 'play' ||
      parsed.cmd === 'pause' ||
      parsed.cmd === 'next' ||
      parsed.cmd === 'prev'
    ) {
      return { cmd: parsed.cmd };
    }
    if (parsed.cmd === 'seek' && typeof parsed.positionSec === 'number') {
      return { cmd: 'seek', positionSec: Math.max(0, parsed.positionSec) };
    }
    return null;
  } catch {
    return null;
  }
}

export interface NowPlayingPayload {
  state: 'playing' | 'paused' | 'stopped';
  title?: string;
  artist?: string;
  album?: string;
  durationSec?: number;
  positionSec?: number;
}

export class MacMediaBridge {
  private child: ChildProcess | null = null;
  private starting = false;
  private latestPayload: NowPlayingPayload | null = null;
  private onCommand: (cmd: MediaBridgeCommand) => void;

  constructor(onCommand: (cmd: MediaBridgeCommand) => void) {
    this.onCommand = onCommand;
  }

  getPid(): number | undefined {
    return this.child?.pid;
  }

  async update(payload: NowPlayingPayload): Promise<void> {
    this.latestPayload = payload;
    if (process.platform !== 'darwin') return;

    if (!this.child && !this.starting) {
      if (payload.state === 'stopped') return;
      this.starting = true;
      try {
        const binPath = await ensureMediaBridgeBinary();
        if (!binPath) return;
        if (this.latestPayload?.state === 'stopped') return;

        const child = spawn(binPath, [], { stdio: ['pipe', 'pipe', 'ignore'] });
        this.child = child;
        // Absorb pipe/process errors (e.g. EPIPE if helper exits mid-write) so worker never crashes
        child.on('error', () => {
          if (this.child === child) {
            this.child = null;
          }
        });
        child.stdin?.on('error', () => {
          if (this.child === child) {
            this.child = null;
          }
        });
        child.stdin?.on('close', () => {
          if (this.child === child) {
            this.child = null;
          }
        });
        let buffer = '';
        child.stdout?.on('data', (chunk) => {
          buffer += chunk.toString();
          let nlIdx = buffer.indexOf('\n');
          while (nlIdx !== -1) {
            const line = buffer.slice(0, nlIdx);
            buffer = buffer.slice(nlIdx + 1);
            const parsed = parseMediaBridgeCommand(line);
            if (parsed) {
              this.onCommand(parsed);
            }
            nlIdx = buffer.indexOf('\n');
          }
        });
        child.on('exit', () => {
          if (this.child === child) {
            this.child = null;
          }
        });
      } finally {
        this.starting = false;
      }
    }

    const activeChild = this.child;
    if (
      activeChild &&
      !activeChild.killed &&
      activeChild.exitCode === null &&
      activeChild.stdin?.writable &&
      !activeChild.stdin.destroyed &&
      this.latestPayload &&
      this.latestPayload.state !== 'stopped'
    ) {
      try {
        activeChild.stdin.write(JSON.stringify(this.latestPayload) + '\n', () => {});
      } catch {}
    }
  }

  stop(): void {
    this.latestPayload = { state: 'stopped' };
    const c = this.child;
    this.child = null;
    if (!c) return;
    try {
      c.stdin?.end();
    } catch {}
    try {
      c.kill('SIGTERM');
    } catch {}
  }
}
