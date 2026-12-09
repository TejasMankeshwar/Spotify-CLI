# ✦ Spotify-CLI

A minimalist, aesthetic Spotify CLI built strictly around the modern terminal design language of **Gemini-CLI** and **Claude Code**.

Rather than hijacking your entire terminal with an outdated full-screen TUI (like `spotify-tui` or `cmus`), **Spotify-CLI** preserves the native feel of your terminal shell: scrolling stdout, subtle typographic dividers, sleek inline cards, braille spinners, interactive arrow-key selectors, and a dynamic real-time playback HUD.

---

## ✨ Features

- **Gemini-CLI & Claude Code Aesthetics**: Designed with truecolor ANSI gradients, thin curved unicode frames (`╭─`, `╰─`, `│`), spark glyphs (`✦`, `●`), and subtle muted secondary text.
- **Interactive REPL & Slash Commands**: Fast, autocompleting interactive shell with command history and slash commands (`/play`, `/pause`, `/next`, `/vol`, `/lyrics`, `/watch`, `/theme`).
- **Single-Shot CLI Mode**: Instant commands for terminal power-users, shell scripts, and tmux status bars (`spotify play "Starboy"`, `spotify pause`, `spotify vol +10`, `spotify ticker`).
- **Dynamic Live Player HUD (`/watch`)**: Real-time non-flickering interactive playback monitor with live-ticking progress bar and single-key controls (Space to toggle, `n`/`p` to skip, `+`/`-` volume, `q` to return).
- **Full & Dynamic Lyrics (`/lyrics [-d]`)**:
  - `lyrics` (or `lyrics -f`): Prints the entire lyrics with formatted timestamps `[mm:ss]` by default.
  - `lyrics -d`: Interactive dynamic live lyrics displaying 4 lines at once with a 0.75-second vocal lead-in, live progress bar, active line tracking (`▶`), and smooth chunk transitions.
  - **Auto-Romanized Indic Lyrics**: Automatically transliterates Indian songs given in native scripts (Devanagari, Gurmukhi, Bengali, Gujarati, Telugu, Tamil, etc.) into clean English/Latin script (e.g. *"Mere husn ke alawa kabhi dil bhi..."*) while preserving exact time sync.
  - Multi-source provider pipeline (LRCLIB, NetEase, and balanced Genius extraction) for both popular and regional/indie tracks.
- **Headless Audio Mode (No Spotify App Needed)**: Run songs headlessly with **~20 MB RAM** and **<0.5% CPU** via native `librespot` (Spotify Extreme 320 kbps Vorbis over CoreAudio). Auto-detects whether the Spotify desktop app is open (AppleScript) or closed (Headless daemon).
- **Multiple Color Themes**: Switch dynamically between **Spotify** (Leaf & Bottle Green with Pure White), **Celestial** (Electric Sky & Indigo), **Amber** (Warm Terracotta & Stone), and **Cyber** (Neon Cyan & Pink).
- **Zero External Dependencies**: Pure Node.js & native TypeScript with instant 0ms startup time.

---

## 🚀 Quick Start

### Prerequisites

- macOS with [Spotify](https://www.spotify.com/) installed

- Node.js v22+ (v24 recommended for native TypeScript execution)

### Installation

Clone the repository and link the binary:

```bash
git clone https://github.com/TejasMankeshwar/Spotify-CLI.git
cd Spotify-CLI

# Make executable and link globally (optional)
npm link
```

Now you can invoke `spotify` from anywhere in your terminal!

---

## 🕹️ Interactive Mode (REPL)

Run `spotify` with no arguments to launch the interactive prompt:

```bash
spotify
```

```text
  ███████╗██████╗  ██████╗ ████████╗██╗███████╗██╗   ██╗     ██████╗██╗     ██╗
  ██╔════╝██╔══██╗██╔═══██╗╚══██╔══╝██║██╔════╝╚██╗ ██╔╝    ██╔════╝██║     ██║
  ███████╗██████╔╝██║   ██║   ██║   ██║█████╗   ╚████╔╝ ─── ██║     ██║     ██║
  ╚════██║██╔═══╝ ██║   ██║   ██║   ██║██╔══╝    ╚██╔╝      ██║     ██║     ██║
  ███████║██║     ╚██████╔╝   ██║   ██║██║        ██║       ╚██████╗███████╗██║
  ╚══════╝╚═╝      ╚═════╝    ╚═╝   ╚═╝╚═╝        ╚═╝        ╚═════╝╚══════╝╚═╝

  ✦ SPOTIFY-CLI v1.0.0 ─ macOS Native ─ Theme: SPOTIFY
  Operate Spotify seamlessly from terminal. Type /help for commands, /watch for live monitor.

  ▶ Matargashti · Mohit Chauhan  ━━━━━━━━━━●───── [03:39/05:28]  🔊 73%

  ✦ spotify ❯ /
```

### Slash Commands Cheat Sheet

| Command | Description |
| :--- | :--- |
| `/play [query]` | Resume playback or search & play top track immediately |
| `/search <query>` | Interactive suggestions picker: **Hold Space to Preview**, **Enter to Play** |
| `/pause` | Pause active playback |
| `/toggle` or `<space>` | Toggle play/pause |
| `/next`, `/n` | Skip to next track |
| `/prev`, `/p` | Return to previous track |
| `/now`, `/status` | Render detailed track card |
| `/watch`, `/live` | Launch real-time dynamic player HUD |
| `/vol [0-100 \| +10 \| -10 \| ++ \| -- \| mute]` | Set or adjust volume (supports `++`, `--`, `up`, `mute`, `max`) |
| `/seek <+sec \| -sec \| +mm:ss \| mm:ss>` | Jump to timestamp or push forward/rewind (`+30`, `+1:30`, `02:00`) |
| `/shuffle` | Toggle shuffle mode on/off |
| `/repeat` | Toggle repeat mode on/off |
| `/lyrics [-d]` | Full timestamped lyrics by default, or live 4-line dynamic lyrics with `-d` |
| `/daemon [start\|stop]` | Manage background standalone headless audio daemon (`ffplay`) |
| `/engine [total\|pseudo]` | Display or switch between Total Headless (`total`) and Minimized App (`pseudo`) |
| `/auth`, `/config` | 1-Click browser login for headless playback authorization |
| `/theme [spotify\|celestial\|amber\|cyber]` | Switch active aesthetic theme |
| `/clear` | Clear screen and redraw banner |
| `/exit`, `/quit` | Exit Spotify CLI |

---

## 🎧 Interactive Search & Audio Preview

When you search for music (`search kabira` or `spotify search "Kabira"`):

- **Current music keeps playing**: Your ongoing Spotify playback is not interrupted.
- **Top suggestions list**: Navigate suggestions with `↑` / `↓` arrow keys.
- **Hold Space to Preview**: Press and hold `Space` to stream a 30-second studio audio preview. Release `Space` to stop preview immediately!
- **Enter to Play**: Press `Enter` to commit and play the full song in Spotify!
- **Esc / q**: Cancel search and return without modifying playback.

---

## ⚡ Direct CLI Usage

Every command can also be run directly from your shell:

```bash
# Search and play top track immediately
spotify play "Kabira"

# Interactive search with audio preview (hold Space to preview, Enter to play)
spotify search "Kabira"

# Toggle play/pause
spotify toggle

# Skip track
spotify next

# Adjust volume
spotify vol +15
spotify vol 75

# Display current track card
spotify status

# Display compact one-line status (great for tmux / scripts)
spotify ticker

# Fetch lyrics for current playing song
spotify lyrics

# Launch live HUD monitor directly
spotify watch
```

---

## 🎨 Themes

### Spotify Theme (Default)

Harmonizes with the title gradient: **Leaf Green** (`#4ade80`), **Bottle Green** borders (`#065f46`), soft pine muted tones (`#52796f`), and **Pure White** text & headings.

```text
╭─ ✦ Spotify Player  [PLAYING] ───────────────────────────────────────╮
│ Track      Matargashti                                             │
│ Artist     Mohit Chauhan                                           │
│ Album      Tamasha                                                 │
│ Progress   ━━━━━━━━━━●───── 03:39 / 05:28                          │
│ Volume     ■■■■■■□□ 75%                                            │
│ State      ▶ PLAYING  │  🔀 ON  🔁 OFF                             │
│ Link       https://open.spotify.com/track/5GeBgck1MU2tlIkMpsn8uT   │
╰────────────────────────────────────────────────────────────────────╯
```

### Celestial Theme

Electric Sky (`#38bdf8`), Celestial Blue spark (`✦`), Slate borders, and Emerald badges.

```bash
spotify --celestial status
```

### Amber Theme

Terracotta / Amber (`#d97706`), Warm Coral (`#fb923c`), Stone borders, and minimal bullets (`●`).

```bash
spotify --amber status
```

### Cyber Theme

Electric Cyan (`#06b6d4`), Neon Pink (`#ec4899`), Neon Purple accents, and diamond glyphs (`◆`).

```bash
spotify --cyber status
```

---

## 🧪 Testing

Run the test suite:

```bash
npm test
```

---

## 📄 License

MIT © [Tejas Mankeshwar](https://github.com/TejasMankeshwar)
