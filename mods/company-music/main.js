import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { theme, run, shared, setShared, closeOverlay, checking, appHome, exec, window, props, readTextFile, writeTextFile, settings } from "herdr";

const MONO = "JetBrains Mono, Menlo, monospace";
const VOLUME_KEY = "pixel-hq.music.volume";
const VOLUME_STEP = 10;
const SETUP_KEY = "pixel-hq.music-setup";
const SEARCH_SOURCE_KEY = "pixel-hq.music-search.source";
const SEARCH_STATE_KEY = "pixel-hq.music-search";
const SEARCH_LIMIT = 8;
const INSTALL_TIMEOUT = 600000;
const DEPENDENCY_CHECK_TIMEOUT = 16000;
const INSTALL_EXIT_MARKER = "PIXEL_HQ_INSTALL_EXIT=";
const INSTALLER_NAMES = { macos: "Homebrew", linux: "system package manager", windows: "WinGet" };
const DEPENDENCIES = { python: "has_python", ffmpeg: "has_player", "yt-dlp": "has_ytdlp" };
const WINDOWS_PACKAGES = {
  python: ["Python.Python.3.13", "--scope", "user"],
  ffmpeg: ["Gyan.FFmpeg"],
  "yt-dlp": ["yt-dlp.yt-dlp"]
};
const PYTHON_INSTALLER_URL = "https://www.python.org/ftp/python/3.13.5/python-3.13.5-amd64.exe";
const FFMPEG_ARCHIVE_URL = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip";
const YTDLP_EXE_URL = "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe";
const PLAYER_START_ERROR = "Could not start audio player. Verify Python, ffplay or mpv is installed.";
const CHECK_ERROR = "Python is available, but MusicBox could not check the audio engine. Try Re-check or manual setup.";
const LINUX_INSTALL = String.raw`
as_root() {
  if [ "$(id -u)" -eq 0 ]; then "$@"
  elif [ "$PIXEL_HQ_INTERACTIVE" = 1 ]; then sudo "$@"
  else sudo -n "$@"
  fi
}
manager=
for candidate in apt-get dnf pacman; do
  if command -v "$candidate" >/dev/null; then
    manager=$candidate
    break
  fi
done
if [ -z "$manager" ]; then
  printf 'No supported package manager found. Install the dependencies with your distribution package manager.\n'
  exit 1
fi
install_system() {
  package=$1
  case "$manager:$package" in
    apt-get:python|dnf:python) package=python3 ;;
    dnf:ffmpeg) package=mpv ;;
  esac
  printf 'Installing %s with %s\n' "$package" "$manager"
  case "$manager" in
    apt-get) as_root apt-get install -y "$package" ;;
    dnf) as_root dnf install -y "$package" ;;
    pacman) as_root pacman -S --needed --noconfirm "$package" ;;
  esac
}
if [ "$manager" = apt-get ]; then as_root apt-get update || exit $?; fi
status=0
for package do
  install_system "$package" || status=$?
done
exit "$status"`;

function missingPackages(deps) {
  if (deps?.has_python === false) return ["python"];
  return Object.keys(DEPENDENCIES).filter((name) => deps?.[DEPENDENCIES[name]] === false);
}

function dependencyStatusMessage(deps) {
  if (!deps?.has_python) return "Python 3.7 or later was not found. Click Auto-Install.";
  if (deps.has_player === false) return "FFplay or MPV could not start or was not found. Click Auto-Install.";
  if (deps.check_error || deps.has_player === null || deps.has_ytdlp === null) return deps.check_error || CHECK_ERROR;
  if (deps.has_ytdlp === false) return "Audio engine is ready. Install yt-dlp for YouTube and SoundCloud.";
  return "Python, the audio player, and yt-dlp are already available.";
}

function wingetCommand(name) {
  return `winget install --exact --id ${WINDOWS_PACKAGES[name].join(" ")}`;
}

function powerShellArgs(script) {
  return ["-NoProfile", "-NonInteractive", "-Command", script];
}

function powerShellString(value) {
  return `'${value.replace(/'/g, "''")}'`;
}

async function probeWinget() {
  const script = "if (Get-Command winget -CommandType Application -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }";
  const result = await exec("powershell.exe", powerShellArgs(script), { on: null, timeout: 10000 }).catch(() => null);
  return result?.code === 0;
}

function windowsInstallScript(logPath, toolsPath, packages, useWinget) {
  const commands = packages.map((name) => {
    if (useWinget) {
      const target = WINDOWS_PACKAGES[name].map(powerShellString).join(", ");
      return `  $code = Invoke-Installer 'winget' ($wingetArgs + @(${target}))\n  if ($code -ne 0) { $status = $code }`;
    }
    return `  $code = Invoke-DirectDownload '${name}'\n  if ($code -ne 0) { $status = $code }`;
  }).join("\n");
  const installer = useWinget ? `
$wingetArgs = @('install', '--exact', '--accept-package-agreements', '--accept-source-agreements', '--disable-interactivity', '--id')
function Invoke-Installer($command, [string[]]$arguments) {
  if (-not (Get-Command $command -CommandType Application -ErrorAction SilentlyContinue)) {
    $log.WriteLine('Command unavailable: ' + $command)
    return 1
  }
  $log.WriteLine('Running ' + $command + ' ' + ($arguments -join ' '))
  & $command @arguments 2>&1 | ForEach-Object {
    $line = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.Exception.Message } else { [string]$_ }
    if ($line) { $log.WriteLine($line) }
  }
  return $LASTEXITCODE
}` : `
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$ProgressPreference = 'SilentlyContinue'
$tools = ${powerShellString(toolsPath)}
New-Item -ItemType Directory -Force -Path $tools | Out-Null
function Invoke-Download($url, $target) {
  $log.WriteLine('Downloading ' + $url + ' -> ' + $target)
  try {
    Invoke-WebRequest -Uri $url -OutFile $target -UseBasicParsing
    return 0
  } catch {
    $log.WriteLine([string]$_)
    return 1
  }
}
function Invoke-DirectDownload($name) {
  try {
    if ($name -eq 'yt-dlp') {
      $target = Join-Path $tools 'yt-dlp.exe'
      $code = Invoke-Download ${powerShellString(YTDLP_EXE_URL)} $target
      if ($code -ne 0) { return $code }
      & $target --version | ForEach-Object { $log.WriteLine([string]$_) }
      return $LASTEXITCODE
    }
    if ($name -eq 'ffmpeg') {
      $zip = Join-Path $env:TEMP 'pixelhq-ffmpeg.zip'
      $code = Invoke-Download ${powerShellString(FFMPEG_ARCHIVE_URL)} $zip
      if ($code -ne 0) { return $code }
      $dir = Join-Path $env:TEMP 'pixelhq-ffmpeg'
      Expand-Archive -Force -Path $zip -DestinationPath $dir
      $ffplay = Get-ChildItem -Path $dir -Recurse -Filter 'ffplay.exe' | Select-Object -First 1
      $ffmpeg = Get-ChildItem -Path $dir -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1
      if (-not $ffplay) { $log.WriteLine('ffplay.exe not found in the FFmpeg archive'); return 1 }
      Copy-Item $ffplay.FullName (Join-Path $tools 'ffplay.exe') -Force
      if ($ffmpeg) { Copy-Item $ffmpeg.FullName (Join-Path $tools 'ffmpeg.exe') -Force }
      return 0
    }
    if ($name -eq 'python') {
      $installer = Join-Path $env:TEMP 'pixelhq-python-installer.exe'
      $code = Invoke-Download ${powerShellString(PYTHON_INSTALLER_URL)} $installer
      if ($code -ne 0) { return $code }
      $process = Start-Process -FilePath $installer -ArgumentList '/quiet', 'InstallAllUsers=0', 'PrependPath=1', 'Include_launcher=1', 'Include_test=0' -Wait -PassThru
      $log.WriteLine('Python installer exit code: ' + $process.ExitCode)
      if ($process.ExitCode -ne 0 -and $env:LOCALAPPDATA) {
        $pythonExe = Join-Path $env:LOCALAPPDATA 'Programs\Python\Python313\python.exe'
        if (Test-Path -LiteralPath $pythonExe -PathType Leaf) { $log.WriteLine('Python executable found despite installer exit code'); return 0 }
      }
      return $process.ExitCode
    }
    $log.WriteLine('Unknown package: ' + $name)
    return 1
  } catch {
    $log.WriteLine([string]$_)
    return 1
  }
}`;
  return `
$log = [System.IO.StreamWriter]::new(${powerShellString(logPath)}, $false, [System.Text.UTF8Encoding]::new($false))
$log.AutoFlush = $true
${installer}
$status = 0
try {
${commands}
} catch {
  $log.WriteLine([string]$_)
  $status = 1
} finally {
  $log.WriteLine('${INSTALL_EXIT_MARKER}' + $status)
  $log.Dispose()
}
exit $status`;
}

function needsYtDlp(error) {
  return typeof error === "string" && (error.startsWith("yt-dlp is required") || error.startsWith("Music search needs yt-dlp."));
}

const notch = (c, [l, r, t, b]) => [
  div().absolute().left(l + 2).right(r + 2).top(t).bottom(b).bg(c),
  div().absolute().left(l).right(r).top(t + 2).bottom(b + 2).bg(c),
];
const box = (frame, fill, shadow) => [
  ...notch(shadow, [2, 0, 2, 0]),
  ...notch(frame, [0, 2, 0, 2]),
  ...notch(fill, [2, 4, 2, 4]),
];

async function ensureMusicHotkey(cx) {
  try {
    if (cx && typeof cx.bind_keys === "function") {
      cx.bind_keys([{ keystroke: "ctrl-shift-m", action: "mod.open:company-music" }]);
    }
  } catch {}
  try {
    const home = appHome();
    if (!home) return;
    const path = pathFromAppHome("keys.json", home);
    const raw = await readTextFile(path).catch(() => null);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    let changed = false;
    if (parsed.global && parsed.global["ctrl-shift-m"] !== "mod.open:company-music") {
      parsed.global["ctrl-shift-m"] = "mod.open:company-music";
      changed = true;
    }
    if (parsed.terminal && parsed.terminal["ctrl-shift-m"] !== "mod.open:company-music") {
      parsed.terminal["ctrl-shift-m"] = "mod.open:company-music";
      changed = true;
    }
    if (changed) {
      await writeTextFile(path, JSON.stringify(parsed, null, 2), raw);
    }
  } catch {}
}

async function syncSettingsVisibility(disabled) {
  try {
    const home = appHome();
    if (!home) return;
    const path = pathFromAppHome("settings.json", home);
    const raw = await readTextFile(path).catch(() => null);
    if (!raw) return;
    const parsed = JSON.parse(raw);
    let changed = false;
    if (disabled) {
      if (parsed.musicbox !== false) {
        parsed.musicbox = false;
        changed = true;
      }
    } else {
      if ("musicbox" in parsed) {
        delete parsed.musicbox;
        changed = true;
      }
    }
    if (changed) {
      await writeTextFile(path, JSON.stringify(parsed, null, 2), raw);
    }
  } catch {}
}

let detectedPythonBin = null;
const PLAYER_FILE = "mods/company-music/player.py";
const PLAYER_BLOB = "6b81c19eb0bd40ebbf83374f8b4ebceacfa0ffca";
const PLAYER_RECOVERY_FILE = `pixel-hq/musicbox/${PLAYER_BLOB}/player.py`;

function pathFromAppHome(path, home = appHome()) {
  if (/^[a-z]:[\\/]|^\\\\/i.test(home)) {
    return `${home.replace(/[\\/]+$/, "")}/${path}`.replace(/\//g, "\\");
  }
  return `${home.replace(/\/+$/, "")}/${path}`;
}

// exec() runs in herdr-core's environment, which is not always the window's OS: with WSL active
// the window reports "windows" while python, ffplay and every path used by exec() live in the distro.
let hostPlatform = null;
const hostHomes = new Map();

function windowPlatform() {
  const platform = window()?.platform;
  if (platform) return platform;
  return /^[A-Z]:[\\/]|^\\\\/i.test(appHome()) ? "windows" : null;
}

async function detectHostPlatform() {
  if (hostPlatform) return hostPlatform;
  const result = await exec("uname", ["-s"], { on: null, timeout: 4000 }).catch(() => null);
  const kernel = result?.code === 0 ? result.stdout.trim() : "";
  const detected = kernel === "Linux" ? "linux" : kernel === "Darwin" ? "macos" : windowPlatform();
  if (detected) hostPlatform = detected;
  return detected;
}

// appHome() is a Windows path under WSL; programs run by exec() need it as a Linux path.
function wslMountPath(home) {
  return `/mnt/${home[0].toLowerCase()}/${home.slice(3).replace(/\\/g, "/")}`;
}

function isWindowsPath(path) {
  return /^[a-z]:[\\/]/i.test(path);
}

// Synchronous: usable once detectHostPlatform() has run, which every dependency check does first.
function hostAppHomeSync() {
  const home = appHome();
  if (!isWindowsPath(home) || hostPlatform === "windows" || !hostPlatform) return home;
  return hostHomes.get(home) || wslMountPath(home);
}

async function hostAppHome() {
  const home = appHome();
  if (!isWindowsPath(home) || await detectHostPlatform() === "windows") return home;
  if (!hostHomes.has(home)) {
    const result = await exec("wslpath", ["-u", home], { on: null, timeout: 4000 }).catch(() => null);
    hostHomes.set(home, (result?.code === 0 && result.stdout.trim()) || wslMountPath(home));
  }
  return hostHomes.get(home);
}

async function hostPathFromAppHome(path) {
  return pathFromAppHome(path, await hostAppHome());
}

async function windowsPythonPaths() {
  const script = await readTextFile(pathFromAppHome("mods/company-music/find-python.ps1")).catch(() => null);
  if (!script) return [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { on: null, timeout: 15000 }).catch(() => null);
    if (result?.code === 0) return result.stdout?.trim().split(/\r?\n/).filter(Boolean) ?? [];
  }
  return [];
}

async function probePython(candidates, isWindows) {
  const platformCheck = isWindows ? " and sys.platform == 'win32'" : "";
  const script = `import sys; sys.stdout.write('PIXEL_HQ_PYTHON' if sys.version_info >= (3, 7)${platformCheck} else '')`;
  for (const bin of candidates) {
    const result = await exec(bin, ["-c", script], { on: null, timeout: 4000 }).catch(() => null);
    if (result?.code === 0 && result.stdout?.trim().endsWith("PIXEL_HQ_PYTHON")) return bin;
  }
  return null;
}

function windowsAbsolutePythonPaths() {
  const home = appHome().replace(/[\\/]+\.config[\\/]+herdr-app[\\/]*$/i, "");
  if (!home || home === appHome()) return [];
  return ["313", "312", "311", "310", "39"].flatMap((version) => [
    `${home}\\AppData\\Local\\Programs\\Python\\Python${version}\\python.exe`,
    `C:\\Program Files\\Python${version}\\python.exe`,
  ]);
}

async function getPythonBin() {
  if (detectedPythonBin) return detectedPythonBin;
  const platform = await detectHostPlatform();
  const isWin = platform === "windows";
  const isMac = platform === "macos";
  const candidates = isWin ? ["python", "py", "python3"] : ["python3", "python"];
  if (isMac) candidates.unshift("/opt/homebrew/bin/python3", "/usr/local/bin/python3");
  detectedPythonBin = await probePython(candidates, isWin);
  if (!detectedPythonBin && isWin) {
    detectedPythonBin = await probePython(windowsAbsolutePythonPaths(), true);
  }
  if (!detectedPythonBin && isWin) {
    detectedPythonBin = await probePython(await windowsPythonPaths(), true);
  }
  return detectedPythonBin;
}

function playerFileNotFound(result) {
  return /can't open file[^\r\n]*\[Errno 2\]/i.test(result?.stderr || "");
}

function isCompletePlayerSource(source) {
  return source?.startsWith("import ") && source.includes("\ndef cmd_check():") &&
    source.trimEnd().endsWith('if __name__ == "__main__":\n    main()');
}

async function execPlayer(bin, args, timeout) {
  const options = { on: null, timeout };
  const result = await exec(bin, [await hostPathFromAppHome(PLAYER_FILE), ...args], options);
  if (!playerFileNotFound(result)) return result;
  if (!isCompletePlayerSource(await readTextFile(pathFromAppHome(PLAYER_RECOVERY_FILE)).catch(() => null))) return result;
  return exec(bin, [await hostPathFromAppHome(PLAYER_RECOVERY_FILE), ...args], options);
}

async function restorePlayerFile() {
  const target = pathFromAppHome(PLAYER_RECOVERY_FILE);
  const previous = await readTextFile(target);
  if (isCompletePlayerSource(previous)) return;
  const response = await fetch(`https://api.github.com/repos/bnhan2710/pixel-hq/git/blobs/${PLAYER_BLOB}`, {
    headers: { Accept: "application/vnd.github.raw+json", "User-Agent": "Pixel-HQ-Updater" },
  }).catch(() => null);
  if (!response) return "Could not reach GitHub.";
  if (!response.ok) return `GitHub returned HTTP ${response.status}.`;
  const source = await response.text();
  if (!isCompletePlayerSource(source)) {
    return "GitHub returned an invalid player file.";
  }
  try {
    await writeTextFile(target, source, previous);
  } catch (error) {
    if (await readTextFile(target) !== source) throw error;
  }
}

function readPlayerResponse(result) {
  if (!result?.stdout) return null;
  try {
    return JSON.parse(result.stdout.trim().split("\n").pop());
  } catch {
    return null;
  }
}

async function runPlayer(args, timeout = 15000) {
  const bin = await getPythonBin();
  return bin ? readPlayerResponse(await execPlayer(bin, args, timeout).catch(() => null)) : null;
}

function describeCheckFailure(result) {
  if (/timed out|timeout|took longer than/i.test(String(result?.error || ""))) {
    return `The MusicBox dependency check timed out after ${DEPENDENCY_CHECK_TIMEOUT / 1000} seconds. Click Re-check.`;
  }
  if (/can't open file/i.test(result?.stderr || "")) {
    if (/\[Errno (13|1)\]/i.test(result.stderr)) {
      return "Python does not have permission to read MusicBox’s player.py. Check the file permissions, then click Re-check.";
    }
    return "Python could not open MusicBox’s player.py. Check the Herdr app home path, then click Re-check.";
  }
  if (Number.isInteger(result?.code) && result.code !== 0) {
    const reason = result.stderr?.trim().split(/\r?\n/).pop()?.match(/^(\w*(?:Error|Exception)):/)?.[1];
    const detail = reason ? `${reason}, exit code ${result.code}` : `exit code ${result.code}`;
    return `MusicBox’s dependency check failed (${detail}). Click Re-check.`;
  }
  return result?.error ? "MusicBox could not start the dependency check with the detected Python. Click Re-check." : CHECK_ERROR;
}

async function findHomebrew() {
  for (const bin of ["/opt/homebrew/bin/brew", "/usr/local/bin/brew", "brew"]) {
    const result = await exec(bin, ["--version"], { timeout: 4000 }).catch(() => null);
    if (result?.code === 0) return bin;
  }
  return null;
}

function formatTime(seconds) {
  if (!seconds || isNaN(seconds) || seconds < 0) return "00:00";
  const s = Math.floor(seconds);
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m >= 60) {
    const h = Math.floor(m / 60);
    const remM = m % 60;
    return `${h}:${remM.toString().padStart(2, "0")}:${rem.toString().padStart(2, "0")}`;
  }
  return `${m.toString().padStart(2, "0")}:${rem.toString().padStart(2, "0")}`;
}

function isMusicBoxHidden() {
  const sh = shared("pixel-hq.musicbox.hidden");
  if (sh !== undefined && sh !== null) return Boolean(sh);
  try {
    if (localStorage.getItem("pixel-hq.musicbox.hidden") === "true") return true;
  } catch {}
  try {
    const cfg = settings();
    if (cfg?.musicbox === false || cfg?.music?.enabled === false || cfg?.["company-music"]?.enabled === false) return true;
  } catch {}
  return false;
}

function normalizePlayableUrl(raw) {
  const text = (raw || "").trim();
  if (!text) return null;
  if (/^https?:\/\//i.test(text)) return text;
  if (!/\s/.test(text) && /^(?:www\.)?(?:youtube\.com\/|youtu\.be\/|music\.youtube\.com\/|soundcloud\.com\/)/i.test(text)) {
    return `https://${text}`;
  }
  return null;
}

const PRESETS = [
  { id: "somafm-chill", title: "SomaFM Groove Salad", desc: "Ambient & Downtempo", url: "https://ice2.somafm.com/groovesalad-128-mp3", tag: "Direct MP3" },
  { id: "nightwave", title: "Nightwave Plaza", desc: "Vaporwave & City Pop", url: "https://radio.plaza.one/mp3", tag: "Direct MP3" },
  { id: "defcon", title: "SomaFM DEF CON", desc: "Hacker Chiptune & Beats", url: "https://ice1.somafm.com/defcon-128-mp3", tag: "Direct MP3" },
  { id: "dronezone", title: "SomaFM Drone Zone", desc: "Ambient Space & Focus", url: "https://ice6.somafm.com/dronezone-128-mp3", tag: "Direct MP3" },
];

export default class CompanyMusic extends View {
  init(_props, cx) {
    this.error = null;
    this.searchError = null;
    this.searching = false;
    this.searchReqId = 0;
    this.selectedSearchIdx = -1;
    const savedSource = shared(SEARCH_SOURCE_KEY);
    const savedSearch = shared(SEARCH_STATE_KEY);
    const hasSavedSearch = Boolean(savedSearch && Array.isArray(savedSearch.results));
    this.searchResults = hasSavedSearch ? savedSearch.results : null;
    this.searchSource = (hasSavedSearch ? savedSearch.source : savedSource) === "soundcloud" ? "soundcloud" : "youtube";
    const initialQuery = hasSavedSearch ? String(savedSearch.query || "") : "";
    this.volumeError = null;
    this.volumeTarget = null;
    this.volumeBusy = false;
    this.busy = false;
    this.depStatus = null;
    cx.spawn(async (cx) => {
      await ensureMusicHotkey(cx);
    });
    this.showGuide = false;
    this.guideTab = this.platform();
    this.setupChecking = false;
    this.installMsg = null;
    this.installSuccess = null;
    this.installProgress = null;
    this.readingInstallProgress = false;
    this.history = shared("pixel-hq.music")?.history || [];
    const curMusic = shared("pixel-hq.music");
    if (curMusic?.error && curMusic.status !== "error") {
      setShared("pixel-hq.music", { ...curMusic, error: null });
    }

    this.urlInput = InputState.new({ placeholder: "Search songs or paste a link...", value: initialQuery });
    this.urlInput.on("change", (_e, cx) => {
      this.selectedSearchIdx = -1;
      cx.notify();
    });
    this.urlInput.on("submit", (_e, cx) => {
      const selected = this.selectedSearchIdx >= 0 ? this.searchResults?.[this.selectedSearchIdx] : null;
      if (selected) {
        this.play(selected.url, selected.title, cx);
        return;
      }
      this.submitInput(cx);
    });

    this.handle = cx.focus_handle();
    this.handle.focus();
    this.urlInput.focus();

    if (checking()) return;

    cx.timer.after(150, () => this.urlInput.focus());
    this.checkDeps(cx);
    this.loadHistory(cx);
    this.syncStatus(cx);
    this.pollSetup(cx);

    cx.timer.every(1000, (cx) => {
      if (this.installing) this.pollSetup(cx);
      const music = shared("pixel-hq.music");
      if (music?.playing) cx.notify();
    });

    cx.timer.every(2000, (cx) => {
      const music = shared("pixel-hq.music");
      if (music?.status !== "buffering" && !music?.playing) return;
      this.syncStatus(cx);
    });
  }

  get installing() {
    return Boolean(shared(SETUP_KEY)?.installing);
  }

  renderInstallProgress(setup) {
    const text = this.installProgress?.logPath === setup?.logPath && this.installProgress?.text;
    return div()
      .w_full()
      .truncate()
      .text_size(10)
      .text_color("#a6adc8")
      .tooltip(text || "Waiting for installer output…")
      .child(text || "Waiting for installer output…");
  }

  pollSetup(cx) {
    const setup = shared(SETUP_KEY);
    if (!setup?.installing || this.readingInstallProgress) return;
    const expiresAt = setup.expiresAt ?? setup.startedAt + 180000;
    if (!setup.startedAt || Date.now() >= expiresAt) {
      setShared(SETUP_KEY, null);
      if (setup.logPath) this.removeInstallLog(setup);
      const terminal = setup.platform === "windows" ? "Open PowerShell" : "Open Terminal";
      this.installMsg = `Installation timed out. Click Re-check or use ${terminal}.`;
      if (setup.ytDlpOnly) this.error = `yt-dlp installation timed out. Try again or use ${terminal}.`;
      cx.notify();
      return;
    }
    if (!setup.logPath || setup.verifying) return;

    this.readingInstallProgress = true;
    cx.spawn(async (cx) => {
      let exitCode = null;
      try {
        const result = await (setup.platform === "windows"
          ? exec("powershell.exe", powerShellArgs(`[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-Content -Tail 25 -Encoding UTF8 -LiteralPath ${powerShellString(setup.logPath)}`), { on: null, timeout: 3000 })
          : exec("/usr/bin/tail", ["-c", "4096", setup.logPath], { timeout: 2000 })).catch(() => null);
        const current = shared(SETUP_KEY);
        if (current?.logPath !== setup.logPath || current.verifying || result?.code !== 0) return;
        const lines = result.stdout.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
          .split(/[\r\n]+/).map((line) => line.trim()).filter((line) => /[\p{L}\p{N}]/u.test(line));
        const lastLine = lines.pop();
        const marker = lastLine?.startsWith(INSTALL_EXIT_MARKER) ? lastLine.slice(INSTALL_EXIT_MARKER.length) : null;
        if (marker !== null && /^-?\d+$/.test(marker)) exitCode = Number(marker);
        const detail = marker === null ? lastLine : lines.pop();
        if (detail && (this.installProgress?.logPath !== setup.logPath || this.installProgress.text !== detail)) {
          this.installProgress = { logPath: setup.logPath, text: detail };
          cx.notify();
        }
      } finally {
        this.readingInstallProgress = false;
      }
      if (exitCode !== null) await this.finishInstall(setup, exitCode, cx);
    });
  }

  removeInstallLog(setup) {
    const result = setup.platform === "windows"
      ? exec("powershell.exe", powerShellArgs(`Remove-Item -Force -ErrorAction SilentlyContinue -LiteralPath ${powerShellString(setup.logPath)}`), { on: null, timeout: 3000 })
      : exec("/bin/rm", ["-f", setup.logPath], { timeout: 2000 });
    result.catch(() => null);
  }

  async installDependencies(platform, packages, ytDlpOnly, cx) {
    if (this.installing) return;
    const useWinget = platform === "windows" ? await probeWinget() : true;
    const startedAt = Date.now();
    const setup = {
      installing: true,
      platform,
      packages,
      msg: platform === "windows" && !useWinget
        ? `WinGet was not found. Downloading ${packages.join(", ")} directly...`
        : `Installing ${packages.join(", ")} via ${INSTALLER_NAMES[platform]}...`,
      startedAt,
      expiresAt: startedAt + INSTALL_TIMEOUT + 15000,
      logPath: pathFromAppHome(`.music-install-${startedAt}-${packages.join("-")}.log`, hostAppHomeSync()),
      ytDlpOnly
    };
    this.installMsg = null;
    this.installSuccess = null;
    this.installProgress = null;
    setShared(SETUP_KEY, setup);
    cx.notify();

    let command = ["/bin/sh", "-c", LINUX_INSTALL, "pixel-hq-linux-install", ...packages];
    if (platform === "macos") {
      const brew = await findHomebrew();
      if (shared(SETUP_KEY)?.logPath !== setup.logPath) return;
      if (!brew) {
        await this.finishInstall(setup, null, cx);
        return;
      }
      command = [brew, "install", ...packages];
    }

    const script = `umask 077
log=$1
shift
{
  printf 'Starting installer…\\n'
  NONINTERACTIVE=1 HOMEBREW_NO_COLOR=1 HOMEBREW_NO_EMOJI=1 "$@"
  result=$?
  printf '\\n${INSTALL_EXIT_MARKER}%s\\n' "$result"
  exit "$result"
} > "$log" 2>&1`;
    const result = await (platform === "windows"
      ? exec("powershell.exe", powerShellArgs(windowsInstallScript(setup.logPath, pathFromAppHome("tools"), packages, useWinget)), { on: null, timeout: INSTALL_TIMEOUT })
      : exec("/bin/sh", ["-c", script, "pixel-hq-install", setup.logPath, ...command], { timeout: INSTALL_TIMEOUT })).catch(() => null);
    await this.finishInstall(setup, result?.code ?? -1, cx);
  }

  async finishInstall(setup, exitCode, cx) {
    const current = shared(SETUP_KEY);
    if (current?.logPath !== setup.logPath || current.verifying) return;
    setShared(SETUP_KEY, {
      ...setup,
      verifying: true,
      expiresAt: Date.now() + 60000,
      msg: setup.ytDlpOnly ? "Verifying yt-dlp installation..." : "Verifying audio dependencies..."
    });
    let nextPackages = [];
    let repairPlayer = false;
    let stageInstalled = false;
    try {
      const deps = await this.checkDeps(cx);
      if (shared(SETUP_KEY)?.logPath !== setup.logPath) return;
      const packages = setup.packages ?? (setup.ytDlpOnly ? ["yt-dlp"] : ["ffmpeg", "yt-dlp"]);
      const installed = deps && packages.every((name) => deps[DEPENDENCIES[name]] === true);
      stageInstalled = Boolean(installed);
      if (setup.ytDlpOnly && deps?.has_ytdlp) {
        this.finishYtDlpInstall(cx);
      } else if (!installed) {
        let message = exitCode === null
          ? "Homebrew was not found. Install Homebrew, then click Re-check."
          : exitCode === 0
            ? "The requested dependencies could not be verified. Click Re-check after manual setup."
            : "Automatic installation failed. Use the setup guide to install manually.";
        if (deps?.check_error) message = deps.check_error;
        message += ` Setup log kept at ${setup.logPath}.`;
        this.installMsg = message;
        if (setup.ytDlpOnly) this.error = `Could not install yt-dlp. ${message}`;
        else this.showGuide = true;
      } else if (packages.includes("python")) {
        nextPackages = missingPackages(deps);
        repairPlayer = deps.player_file_missing;
      }
      if (installed && !setup.ytDlpOnly && !nextPackages.length && deps.has_player) {
        this.showInstallSuccess("Audio engine is ready.", cx);
      }
    } finally {
      if (shared(SETUP_KEY)?.logPath === setup.logPath) {
        setShared(SETUP_KEY, null);
        if (stageInstalled) this.removeInstallLog(setup);
        cx.notify();
      }
    }
    if (repairPlayer) await this.runAutoInstall(setup.platform, cx);
    else if (nextPackages.length) await this.installDependencies(setup.platform, nextPackages, false, cx);
  }

  showInstallSuccess(message, cx) {
    this.installSuccess = message;
    cx.timer?.after(4000, (cx) => {
      if (this.installSuccess === message) {
        this.installSuccess = null;
        cx.notify();
      }
    });
  }

  async syncStatus(cx) {
    if (this.volumeBusy) return;
    const res = await runPlayer(["status"], 15000);
    if (!res || this.volumeBusy) return;
    if (Array.isArray(res.history)) {
      this.history = res.history;
    }
    if (res.status === "playing" || res.status === "error" || res.status === "idle") {
      this.busy = false;
    }
    setShared("pixel-hq.music", res);
    if (cx) cx.notify();
  }

  async checkDeps(cx, keepGuide = false) {
    detectedPythonBin = null;
    const python = await getPythonBin();
    if (hostPlatform && this.guideTab === windowPlatform()) this.guideTab = hostPlatform;
    const hasWinget = this.platform() === "windows" ? await probeWinget() : null;
    const result = python ? await execPlayer(python, ["check"], DEPENDENCY_CHECK_TIMEOUT).catch((error) => ({ error })) : null;
    const res = result?.code === 0 ? readPlayerResponse(result) : null;
    const isCapability = (value) => value === true || value === false || value === null;
    if (res?.status !== "ok" || !isCapability(res.has_player) || !isCapability(res.has_ytdlp)) {
      const playerFileMissing = playerFileNotFound(result) &&
        await readTextFile(pathFromAppHome(PLAYER_FILE)).catch(() => undefined) === null;
      const checkError = playerFileMissing
        ? "MusicBox’s player.py is missing. Click Auto-Install to restore it."
        : python ? describeCheckFailure(result) : null;
      this.depStatus = { has_python: Boolean(python), has_player: null, has_ytdlp: null, has_winget: hasWinget, check_error: checkError, player_file_missing: playerFileMissing };
      this.showGuide = true;
      if (checkError) this.installMsg = checkError;
      if (cx) cx.notify();
      return this.depStatus;
    }
    const restoredPlayer = res.has_player && this.depStatus && this.depStatus.has_player !== true;
    const previousCheckError = this.depStatus?.check_error;
    this.depStatus = { ...res, has_python: true, has_winget: hasWinget };
    this.showGuide = keepGuide || !res.has_player;
    if (res.check_error) this.installMsg = res.check_error;
    else if (this.installMsg === previousCheckError || this.installMsg === CHECK_ERROR) this.installMsg = null;
    const setup = shared(SETUP_KEY);
    if (res.has_player && (restoredPlayer || setup?.verifying)) {
      if (this.error === PLAYER_START_ERROR) this.error = null;
      const music = shared("pixel-hq.music");
      if (music?.status === "error" && music.error === PLAYER_START_ERROR) {
        setShared("pixel-hq.music", { ...music, status: "idle", error: null });
      }
    }
    if (setup?.installing && !setup.expiresAt && res.has_player && res.has_ytdlp) {
      setShared(SETUP_KEY, null);
    }
    if (cx) cx.notify();
    return this.depStatus;
  }

  runSetupCheck(install, cx) {
    if (this.setupChecking || this.installing) return;
    this.setupChecking = true;
    this.installMsg = "Checking Python and audio dependencies…";
    const tab = this.guideTab;
    cx.notify();

    return cx.spawn(async (cx) => {
      try {
        if (install) await this.runAutoInstall(tab, cx);
        else this.installMsg = dependencyStatusMessage(await this.checkDeps(cx, true));
      } catch {
        this.installMsg = "Could not check MusicBox dependencies. Click Re-check or use the setup commands below.";
      } finally {
        this.setupChecking = false;
        cx.notify();
      }
    });
  }

  async loadHistory(cx) {
    const res = await runPlayer(["history"], 4000);
    if (Array.isArray(res?.history)) {
      this.history = res.history;
      if (cx) cx.notify();
    }
  }

  async clearHistory(cx) {
    this.history = [];
    const cur = shared("pixel-hq.music") || {};
    setShared("pixel-hq.music", { ...cur, history: [] });
    if (cx) cx.notify();
    await runPlayer(["clear-history"], 4000);
  }

  async openTerminal(targetOs, cx) {
    const detectedPlatform = this.platform();
    if (targetOs !== detectedPlatform) {
      this.installMsg = `Cannot open ${targetOs} terminal on ${detectedPlatform}. Switch to ${detectedPlatform} tab.`;
      if (cx) cx.notify();
      return;
    }

    const packages = missingPackages(this.depStatus);
    let result;

    if (targetOs === "windows") {
      if (!(await probeWinget())) {
        this.installMsg = "WinGet was not found. Click Auto-Install to download the dependencies directly.";
        if (cx) cx.notify();
        return;
      }
      const command = packages.map(wingetCommand).join("; ");
      const args = command ? `'-NoProfile', '-NoExit', '-Command', ${powerShellString(command)}` : "'-NoProfile', '-NoExit'";
      const script = `Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList ${args} -ErrorAction Stop`;
      result = await exec("powershell.exe", powerShellArgs(script), { on: null }).catch(() => null);
    } else if (targetOs === "macos") {
      const brew = packages.length ? await findHomebrew() : null;
      const command = brew ? `${brew} install ${packages.join(" ")}` : "";
      result = await exec("osascript", ["-e", `tell application "Terminal" to do script "${command}"`]).catch(() => null);
    } else if (targetOs === "linux") {
      const interactive = String.raw`installer=$1
shift
PIXEL_HQ_INTERACTIVE=1 /bin/sh -c "$installer" pixel-hq-linux-install "$@"
printf '\nPress Enter to close this window.\n'
read -r input`;
      const shell = packages.length ? ["/bin/sh", "-c", interactive, "pixel-hq-linux-setup", LINUX_INSTALL, ...packages] : ["/bin/sh", "-i"];
      const launch = `if command -v x-terminal-emulator >/dev/null; then x-terminal-emulator -e "$@" >/dev/null 2>&1 &
elif command -v gnome-terminal >/dev/null; then gnome-terminal -- "$@" >/dev/null 2>&1 &
elif command -v xterm >/dev/null; then xterm -e "$@" >/dev/null 2>&1 &
else exit 1; fi`;
      result = await exec("/bin/sh", ["-c", launch, "pixel-hq-terminal", ...shell]).catch(() => null);
    }
    this.installMsg = result?.code === 0
      ? "Terminal opened. When setup finishes, click Re-check."
      : "Could not open a terminal. Run the commands below manually.";
    if (cx) cx.notify();
  }

  async installYtDlpOnly(cx) {
    if (!this.installing) await this.installDependencies(this.platform(), ["yt-dlp"], true, cx);
  }

  finishYtDlpInstall(cx) {
    const val = this.urlInput?.value?.()?.trim();
    const playableUrl = normalizePlayableUrl(val);
    const music = shared("pixel-hq.music");
    const failedTrackUrl = music?.status === "error" && needsYtDlp(music.error)
      ? normalizePlayableUrl(music?.url)
      : null;
    const retryPlayUrl = playableUrl || failedTrackUrl;
    this.error = null;
    this.searchError = null;
    if (retryPlayUrl) {
      const startPlayback = !(music?.url === retryPlayUrl && (music.playing || music.status === "buffering"));
      this.installSuccess = startPlayback
        ? "yt-dlp installed successfully! Starting playback..."
        : "yt-dlp installed successfully!";
      if (startPlayback) cx.timer.after(600, (cx) => this.play(retryPlayUrl, null, cx));
    } else if (val) {
      this.installSuccess = "yt-dlp installed successfully! Searching...";
      cx.timer.after(600, (cx) => this.search(val, cx));
    } else {
      this.installSuccess = "yt-dlp installed successfully!";
    }
    cx.timer.after(4000, (cx) => {
      this.installSuccess = null;
      cx.notify();
    });
  }

  submitInput(cx) {
    const raw = this.urlInput?.value?.()?.trim();
    if (!raw) return;
    const playableUrl = normalizePlayableUrl(raw);
    if (playableUrl) {
      this.play(playableUrl, null, cx);
    } else if (!this.searching) {
      this.search(raw, cx);
    }
  }

  setSearchSource(source, cx) {
    const nextSource = source === "soundcloud" ? "soundcloud" : "youtube";
    if (typeof this.urlInput?.focus === "function") this.urlInput.focus();
    if (this.searchSource === nextSource) return;
    this.searchSource = nextSource;
    setShared(SEARCH_SOURCE_KEY, nextSource);
    this.selectedSearchIdx = -1;
    const raw = this.urlInput?.value?.()?.trim();
    if (raw && !normalizePlayableUrl(raw) && (this.searchResults !== null || this.searchError || this.searching)) {
      this.search(raw, cx);
      return;
    }
    if (cx) cx.notify();
  }

  clearSearch(cx) {
    this.searchReqId += 1;
    this.searching = false;
    this.searchError = null;
    this.searchResults = null;
    this.selectedSearchIdx = -1;
    setShared(SEARCH_STATE_KEY, null);
    if (typeof this.urlInput?.set_value === "function") this.urlInput.set_value("");
    if (typeof this.urlInput?.focus === "function") this.urlInput.focus();
    if (cx) cx.notify();
  }

  async search(query, cx) {
    const cleanQuery = (query || "").trim();
    if (!cleanQuery) return;
    const reqId = ++this.searchReqId;
    this.searching = true;
    this.error = null;
    this.searchError = null;
    this.selectedSearchIdx = -1;
    if (cx) cx.notify();

    try {
      const res = await runPlayer(["search", cleanQuery, this.searchSource, String(SEARCH_LIMIT)], 20000);
      if (reqId !== this.searchReqId) return;
      if (!res) {
        this.searchError = "Could not search right now. Please try again.";
      } else if (res.status === "error") {
        this.searchError = res.error || "Could not search right now. Please try again.";
      } else {
        this.searchError = null;
        this.searchResults = Array.isArray(res.results) ? res.results : [];
        setShared(SEARCH_STATE_KEY, {
          query: cleanQuery,
          source: this.searchSource,
          results: this.searchResults,
        });
      }
    } finally {
      if (reqId === this.searchReqId) {
        this.searching = false;
        if (cx) cx.notify();
      }
    }
  }

  platform() {
    const platform = hostPlatform || window()?.platform;
    if (platform) return platform;
    if (this.depStatus?.platform === "win32" || /^[A-Z]:[\\/]|^\\\\/i.test(appHome())) return "windows";
    return this.depStatus?.platform === "darwin" ? "macos" : "linux";
  }

  async runAutoInstall(targetOs, cx) {
    if (this.installing) return;
    const detectedPlatform = this.platform();
    if (targetOs !== detectedPlatform) {
      this.installMsg = `Cannot run ${targetOs} package manager on ${detectedPlatform}. Switch to ${detectedPlatform} tab.`;
      cx.notify();
      return;
    }

    let deps = await this.checkDeps(cx, this.showGuide);
    if (this.installing) return;

    const restorePlayer = deps.player_file_missing;
    if (restorePlayer) {
      this.installMsg = "Restoring MusicBox’s player.py…";
      cx.notify();
      const failure = await restorePlayerFile().catch(() => "Check write access to the Herdr app folder.");
      if (failure) {
        this.installMsg = `Could not restore MusicBox’s player.py. ${failure} Try Auto-Install again.`;
        cx.notify();
        return;
      }
      deps = await this.checkDeps(cx);
      if (deps.player_file_missing) {
        this.installMsg = "MusicBox’s player.py could not be opened after repair. Check the Herdr app home path, then click Re-check.";
        cx.notify();
        return;
      }
      if (this.installing) return;
    }

    const packages = missingPackages(deps);
    if (packages.length) {
      await this.installDependencies(targetOs, packages, false, cx);
    } else {
      this.installMsg = dependencyStatusMessage(deps);
      if (restorePlayer && deps.has_player) this.showInstallSuccess("MusicBox was restored. Audio engine is ready.", cx);
      cx.notify();
    }
  }

  async play(url, presetTitle, cx) {
    if (!url || !url.trim() || this.busy) return;
    const cleanUrl = url.trim();
    this.busy = true;
    this.error = null;
    this.searchError = null;

    const curMusic = shared("pixel-hq.music") || {};
    const safeTitle = presetTitle ? presetTitle.replace(/["\r\n\\|]/g, " ").trim() : null;
    const isExt = cleanUrl.includes("youtu") || cleanUrl.includes("soundcloud") || cleanUrl.includes("list=");
    const finalTitle = isExt ? null : safeTitle;

    setShared("pixel-hq.music", {
      ...curMusic,
      playing: false,
      status: "buffering",
      title: safeTitle || "Buffering stream...",
      url: cleanUrl,
      error: null,
      history: this.history && this.history.length > 0 ? this.history : (curMusic.history || [])
    });
    cx.notify();

    const args = finalTitle ? ["play", cleanUrl, finalTitle] : ["play", cleanUrl];

    let res = null;
    try {
      res = await runPlayer(args, 35000);

      if (res?.status === "error") {
        this.error = res.error;
        setShared("pixel-hq.music", {
          ...curMusic,
          playing: false,
          status: "error",
          title: "",
          url: cleanUrl,
          error: res.error,
          source: "direct",
          history: this.history && this.history.length > 0 ? this.history : (curMusic.history || [])
        });
        if (res.error.includes("Neither ffplay nor mpv found")) {
          this.depStatus = { ...this.depStatus, has_python: true, has_player: false };
          this.showGuide = true;
        }
      } else if (res) {
        this.error = null;
        if (Array.isArray(res.history)) {
          this.history = res.history;
        } else {
          this.loadHistory(cx);
        }
        setShared("pixel-hq.music", {
          ...res,
          history: Array.isArray(res.history) ? res.history : (this.history || curMusic.history || [])
        });
      } else {
        this.error = PLAYER_START_ERROR;
        setShared("pixel-hq.music", {
          ...curMusic,
          playing: false,
          status: "error",
          title: "",
          url: cleanUrl,
          error: this.error,
          source: "direct",
          history: this.history && this.history.length > 0 ? this.history : (curMusic.history || [])
        });
        if (this.depStatus?.has_player !== false && this.depStatus?.has_python !== false) {
          await this.checkDeps(cx);
        }
      }
    } finally {
      this.busy = false;
      if (cx) cx.notify();
    }
  }

  async pause(cx) {
    const res = await runPlayer(["pause"], 4000);
    if (res) setShared("pixel-hq.music", res);
    cx.notify();
  }

  async resume(cx) {
    const res = await runPlayer(["resume"], 35000);
    if (res) setShared("pixel-hq.music", res);
    cx.notify();
  }

  volumeLevel() {
    return this.volumeTarget ?? shared(VOLUME_KEY) ?? this.depStatus?.volume ?? 100;
  }

  changeVolume(step, cx) {
    const current = this.volumeLevel();
    const target = Math.min(100, Math.max(0, current + step));
    if (current === target) return;
    this.volumeTarget = target;
    this.volumeError = null;
    cx.notify();
    if (this.volumeBusy) return;
    this.volumeBusy = true;
    cx.spawn((cx) => this.flushVolume(cx));
  }

  async flushVolume(cx) {
    try {
      let sent;
      do {
        sent = this.volumeTarget;
        const res = await runPlayer(["volume", String(sent)], 35000);
        if (Number.isInteger(res?.volume)) setShared(VOLUME_KEY, res.volume);
        if (!res || res.status === "error") {
          this.volumeError = res?.error || "Could not change the volume.";
          break;
        }
        if (res.playing) setShared("pixel-hq.music", res);
      } while (this.volumeTarget !== sent);
    } finally {
      this.volumeBusy = false;
      this.volumeTarget = null;
      cx.notify();
    }
  }

  renderVolume() {
    const level = this.volumeLevel();
    const button = (label, step, atLimit, title) =>
      h_flex()
        .id(step < 0 ? "btn-volume-down" : "btn-volume-up")
        .relative()
        .w(24)
        .h(24)
        .items_center()
        .justify_center()
        .children(box("#45475a", "#313244", "#11111b"))
        .text_size(13)
        .font_bold()
        .text_color(atLimit ? "#6c7086" : "#cdd6f4")
        .tooltip(title)
        .when(!atLimit, (el) =>
          el.cursor_pointer().hover((s) => s.text_color("#ffffff"))
            .on_click((_e, cx) => this.changeVolume(step, cx))
        )
        .child(label);

    return h_flex()
      .flex_shrink_0()
      .gap(4)
      .items_center()
      .child(div().text_size(8.5).font_bold().text_color("#a6adc8").child("VOL"))
      .child(button("−", -VOLUME_STEP, level === 0, "Decrease volume"))
      .child(
        h_flex()
          .gap(2)
          .children(Array.from({ length: 10 }, (_, index) =>
            div().w(5).h(10).bg(level > index * VOLUME_STEP ? "#89b4fa" : "#313244")
          ))
      )
      .child(button("+", VOLUME_STEP, level === 100, "Increase volume"))
      .child(div().w(30).text_size(9.5).font_bold().text_color("#cdd6f4").child(`${level}%`));
  }

  async stop(cx) {
    if (this.actionBusy) return;
    this.actionBusy = true;
    try {
      const res = await runPlayer(["stop"], 4000);
      if (res) setShared("pixel-hq.music", res);
      this.error = null;
      if (cx) cx.notify();
    } finally {
      this.actionBusy = false;
    }
  }

  async next(cx) {
    if (this.actionBusy) return;
    this.actionBusy = true;
    try {
      const res = await runPlayer(["next"], 20000);
      if (res) setShared("pixel-hq.music", res);
      if (cx) cx.notify();
    } finally {
      this.actionBusy = false;
    }
  }

  async prev(cx) {
    if (this.actionBusy) return;
    this.actionBusy = true;
    try {
      const res = await runPlayer(["prev"], 20000);
      if (res) setShared("pixel-hq.music", res);
      if (cx) cx.notify();
    } finally {
      this.actionBusy = false;
    }
  }

  renderSetupGuide(t) {
    const isWindows = this.guideTab === "windows";
    const isMac = this.guideTab === "macos";
    const isLinux = this.guideTab === "linux";

    const detectedPlatform = this.platform();
    const isCurrentOsTab = this.guideTab === detectedPlatform;

    const pmLabel = isWindows ? (this.depStatus?.has_winget === false ? "direct download" : "winget") : isMac ? "brew" : "package manager";

    const setup = shared(SETUP_KEY);
    const isInstalling = Boolean(setup?.installing);
    const isChecking = this.setupChecking && !isInstalling;
    const setupBusy = isChecking || isInstalling;
    const showAutoInstall = setupBusy || !this.depStatus?.check_error || this.depStatus?.player_file_missing || missingPackages(this.depStatus).length > 0;
    const installMsg = setup?.logPath ? setup.msg : this.installMsg || setup?.msg;

    const copyBtn = (cmd, label) => {
      const isCopied = this.copiedCmd === cmd;
      return h_flex()
        .relative()
        .h(22)
        .px(8)
        .items_center()
        .children(box(isCopied ? "#a6e3a1" : "#45475a", isCopied ? "#a6e3a122" : "#313244", "#11111b"))
        .cursor_pointer()
        .hover((s) => s.text_color("#ffffff"))
        .on_click((_e, cx) => {
          cx.write_to_clipboard(cmd);
          this.copiedCmd = cmd;
          cx.notify();
          cx.timer.after(2000, () => {
            if (this.copiedCmd === cmd) {
              this.copiedCmd = null;
              cx.notify();
            }
          });
        })
        .child(
          div()
            .font_family(MONO)
            .font_bold()
            .text_size(9)
            .text_color(isCopied ? "#a6e3a1" : "#cdd6f4")
            .child(isCopied ? "COPIED" : label || "COPY"),
        );
    };

    const cmdBox = (cmd) =>
      h_flex()
        .w_full()
        .items_center()
        .justify_between()
        .p(6)
        .bg("#181825")
        .border_1()
        .border_color("#45475a")
        .child(div().font_family(MONO).text_size(11).text_color("#a6e3a1").child(cmd))
        .child(copyBtn(cmd));

    return v_flex()
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(props()?.overlay);
          cx.stop_propagation();
        }
      })
      .size_full()
      .min_h(0)
      .relative()
      .children(box("#45475a", "#181825", "#11111b"))
      .child(
        v_flex()
          .relative()
          .size_full()
          .p(12)
          .gap(10)
          .font_family(MONO)
          .text_color(t.foreground)
          .child(
            h_flex()
              .w_full()
              .pb(6)
              .border_b(1)
              .border_color("#313244")
              .items_center()
              .justify_between()
              .child(
                h_flex()
                  .gap(8)
                  .items_center()
                  .child(svg("mods/company-status/boombox.svg").size(15))
                  .child(
                    v_flex()
                      .gap(1)
                      .child(div().font_family(MONO).font_bold().text_size(12).text_color("#cdd6f4").child("AUDIO ENGINE SETUP"))
                      .child(div().text_size(9.5).text_color(t.dim).child("Requires Python and either FFplay or MPV"))
                  )
              )
              .child(
                h_flex()
                  .relative()
                  .h(22)
                  .px(8)
                  .items_center()
                  .cursor_pointer()
                  .children(box("#45475a", "#313244", "#11111b"))
                  .hover((s) => s.text_color("#ffffff"))
                  .on_click(() => closeOverlay(props()?.overlay))
                  .child(
                    div()
                      .text_size(9.5)
                      .font_bold()
                      .font_family(MONO)
                      .text_color("#a6adc8")
                      .child("ESC"),
                  ),
              ),
          )
      .child(
        h_flex()
          .w_full()
          .p(3)
          .bg("#11111b")
          .border_1()
          .border_color("#313244")
          .gap(4)
          .child(
            h_flex()
              .flex_1()
              .h(28)
              .items_center()
              .justify_center()
              .when(isMac, (el) => el.bg("#313244").border_1().border_color("#cba6f7"))
              .cursor_pointer()
              .text_size(11)
              .font_semibold()
              .text_color(isMac ? "#cba6f7" : t.dim)
              .on_click((_e, cx) => {
                this.guideTab = "macos";
                cx.notify();
              })
              .child("macOS (brew)")
          )
          .child(
            h_flex()
              .flex_1()
              .h(28)
              .items_center()
              .justify_center()
              .when(isWindows, (el) => el.bg("#313244").border_1().border_color("#89b4fa"))
              .cursor_pointer()
              .text_size(11)
              .font_semibold()
              .text_color(isWindows ? "#89b4fa" : t.dim)
              .on_click((_e, cx) => {
                this.guideTab = "windows";
                cx.notify();
              })
              .child("Windows (winget)")
          )
          .child(
            h_flex()
              .flex_1()
              .h(28)
              .items_center()
              .justify_center()
              .when(isLinux, (el) => el.bg("#313244").border_1().border_color("#a6e3a1"))
              .cursor_pointer()
              .text_size(11)
              .font_semibold()
              .text_color(isLinux ? "#a6e3a1" : t.dim)
              .on_click((_e, cx) => {
                this.guideTab = "linux";
                cx.notify();
              })
              .child("Linux")
          )
      )
      .child(
        v_flex()
          .w_full()
          .flex_1()
          .p(12)
          .bg("#11111b")
          .border_1()
          .border_color("#313244")
          .gap(10)
          .when(isWindows, (el) =>
            el
              .child(
                v_flex()
                  .gap(4)
                  .child(div().font_bold().text_size(11.5).text_color("#89b4fa").child("1. Required: Audio Engine (Direct Streams & Radio)"))
                  .child(div().text_size(10.5).text_color(t.muted).child(this.depStatus?.has_winget === false ? "WinGet was not found on this PC. Click Auto-Install above to download Python and FFmpeg directly instead:" : "Install Python and FFmpeg (includes ffplay) with WinGet:"))
                  .child(cmdBox(wingetCommand("python")))
                  .child(cmdBox(wingetCommand("ffmpeg")))
                  .child(div().text_size(9.5).text_color(t.dim).child("Or with Chocolatey: choco install ffmpeg · Or Scoop: scoop install ffmpeg"))
              )
              .child(
                v_flex()
                  .gap(4)
                  .child(div().font_bold().text_size(11.5).text_color("#cba6f7").child("2. Optional: Extractor (YouTube & SoundCloud)"))
                  .child(div().text_size(10.5).text_color(t.muted).child("yt-dlp is required only for extracting YouTube and SoundCloud streams:"))
                  .child(cmdBox(wingetCommand("yt-dlp")))
              )
          )
          .when(isMac, (el) =>
            el
              .child(
                v_flex()
                  .gap(4)
                  .child(div().font_bold().text_size(11.5).text_color("#cba6f7").child("1. Required: Audio Engine (Direct Streams & Radio)"))
                  .child(div().text_size(10.5).text_color(t.muted).child("Install Python and FFmpeg with Homebrew:"))
                  .child(cmdBox("brew install python ffmpeg"))
              )
              .child(
                v_flex()
                  .gap(4)
                  .child(div().font_bold().text_size(11.5).text_color("#89b4fa").child("2. Optional: Extractor (YouTube & SoundCloud)"))
                  .child(div().text_size(10.5).text_color(t.muted).child("Install yt-dlp via Homebrew:"))
                  .child(cmdBox("brew install yt-dlp"))
              )
          )
          .when(isLinux, (el) =>
            el
              .child(
                v_flex()
                  .gap(4)
                  .child(div().font_bold().text_size(11.5).text_color("#a6e3a1").child("1. Required: Audio Engine (Direct Streams & Radio)"))
                  .child(cmdBox("sudo apt install python3 ffmpeg"))
                  .child(cmdBox("sudo dnf install python3 mpv"))
                  .child(cmdBox("sudo pacman -S python ffmpeg"))
              )
              .child(
                v_flex()
                  .gap(4)
                  .child(div().font_bold().text_size(11.5).text_color("#89b4fa").child("2. Optional: Extractor (YouTube & SoundCloud)"))
                  .child(div().text_size(10.5).text_color(t.muted).child("Install yt-dlp with your distribution's package manager."))
              )
          )
      )
      .child(
        v_flex()
          .w_full()
          .gap(8)
          .when(Boolean(installMsg), (el) =>
            el.child(
              v_flex()
                .w_full()
                .px(10)
                .py(6)
                .bg("#f9e2af22")
                .border_1()
                .border_color("#f9e2af44")
                .gap(6)
                .child(div().w_full().whitespace_normal().text_size(10.5).font_medium().text_color("#f9e2af").child(installMsg))
                .when(Boolean(setup?.logPath), (row) => row.child(this.renderInstallProgress(setup)))
            )
          )
          .child(
            h_flex()
              .w_full()
              .items_center()
              .justify_between()
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .when(showAutoInstall, (row) => row.child(
                    div()
                      .id("music-setup-auto-install")
                      .h(28)
                      .px(10)
                      .when(isCurrentOsTab && !setupBusy, (el) =>
                        el
                          .bg("#89b4fa")
                          .text_color("#11111b")
                          .cursor_pointer()
                          .hover((s) => s.opacity(0.88))
                          .on_click((_e, cx) => this.runSetupCheck(true, cx))
                      )
                      .when(!isCurrentOsTab || setupBusy, (el) =>
                        el
                          .bg("#313244")
                          .border_1()
                          .border_color("#45475a")
                          .text_color(t.dim)
                          .when(!isCurrentOsTab, (button) => button.tooltip(`Switch to the ${detectedPlatform} tab to auto-install`))
                      )
                      .flex()
                      .items_center()
                      .font_bold()
                      .text_size(11)
                      .child(isInstalling ? `⏳ Installing (${pmLabel})...` : isChecking ? "⏳ Working…" : `⚡ Auto-Install (${pmLabel})`)
                  ))
                  .child(
                    div()
                      .id("music-setup-open-terminal")
                      .h(28)
                      .px(9)
                      .when(isCurrentOsTab && !setupBusy, (el) =>
                        el
                          .bg("#313244")
                          .border_1()
                          .border_color("#45475a")
                          .text_color("#cdd6f4")
                          .cursor_pointer()
                          .hover((s) => s.bg("#45475a"))
                          .on_click((_e, cx) => this.openTerminal(this.guideTab, cx))
                      )
                      .when(!isCurrentOsTab || setupBusy, (el) =>
                        el
                          .bg("#24273a")
                          .border_1()
                          .border_color("#313244")
                          .text_color(t.dim)
                      )
                      .flex()
                      .items_center()
                      .text_size(11)
                      .font_semibold()
                      .child(isWindows ? "🖥️ Open PowerShell" : "🖥️ Open Terminal")
                  )
                  .child(
                    div()
                      .id("music-setup-recheck")
                      .h(28)
                      .px(9)
                      .bg("#313244")
                      .border_1()
                      .border_color("#45475a")
                      .flex()
                      .items_center()
                      .text_size(11)
                      .font_semibold()
                      .text_color(setupBusy ? t.dim : "#cdd6f4")
                      .when(!setupBusy, (el) =>
                        el.cursor_pointer()
                          .hover((s) => s.bg("#45475a"))
                          .on_click((_e, cx) => this.runSetupCheck(false, cx)))
                      .child("🔄 Re-check")
                  )
              )
              .child(
                div()
                  .px(6)
                  .py(4)
                  .border_1()
                  .border_color("#313244")
                  .text_size(10.5)
                  .font_family(MONO)
                  .text_color(t.dim)
                  .when(!isChecking, (el) => el.cursor_pointer()
                    .hover((s) => s.text_color(t.foreground))
                    .on_click((_e, cx) => {
                      this.showGuide = false;
                      cx.notify();
                    }))
                  .child(this.depStatus?.has_player ? "Continue →" : "Skip →")
              )
          )
      )
  );
  }

  renderSearchResults(t, music) {
    const isPlaying = Boolean(music.playing);
    const results = Array.isArray(this.searchResults) ? this.searchResults : [];
    const sourceLabel = this.searchSource === "soundcloud" ? "SOUNDCLOUD" : "YOUTUBE";
    const headerText = this.searching
      ? `SEARCHING ${sourceLabel}...`
      : `SEARCH RESULTS (${results.length}) · ${sourceLabel}`;

    return v_flex()
      .flex_1()
      .min_h(0)
      .w_full()
      .gap(4)
      .child(
        h_flex()
          .w_full()
          .items_center()
          .justify_between()
          .child(
            div()
              .font_family(MONO)
              .text_size(9.5)
              .font_bold()
              .text_color("#89b4fa")
              .child(headerText)
          )
          .child(
            div()
              .id("btn-clear-search")
              .cursor_pointer()
              .px(5)
              .py(1)
              .bg("#313244")
              .border_1()
              .border_color("#45475a")
              .text_size(9)
              .font_family(MONO)
              .font_bold()
              .text_color("#a6adc8")
              .hover((s) => s.bg(t.hover))
              .on_click((_e, cx) => this.clearSearch(cx))
              .child("× CLEAR")
          )
      )
      .when(this.searching, (el) =>
        el.child(
          h_flex()
            .w_full()
            .p(12)
            .bg("#11111b")
            .border_1()
            .border_color("#313244")
            .items_center()
            .gap(8)
            .child(div().text_size(11).child("⏳"))
            .child(div().text_size(10.5).text_color("#cdd6f4").child(`Searching ${sourceLabel}...`))
        )
      )
      .when(!this.searching && results.length === 0, (el) =>
        el.child(
          h_flex()
            .w_full()
            .p(12)
            .bg("#11111b")
            .border_1()
            .border_color("#313244")
            .items_center()
            .child(
              div()
                .text_size(10.5)
                .text_color(t.dim)
                .child("No songs found. Try another keyword or switch YT / SC.")
            )
        )
      )
      .when(!this.searching && results.length > 0, (el) =>
        el.child(
          v_flex()
            .id("search-results-list")
            .flex_1()
            .min_h(0)
            .min_w(0)
            .w_full()
            .gap(4)
            .overflow_y_scrollbar()
            .children(
              results.map((item, idx) => {
                const active = music.url === item.url;
                const selected = this.selectedSearchIdx === idx;
                const isSc = item.source === "soundcloud";
                const badgeText = isSc ? "SC" : "YT";
                const badgeColor = isSc ? "#fab387" : "#f38ba8";
                const subtitle = item.uploader || (isSc ? "SoundCloud" : "YouTube");
                const durText = item.isLive ? "LIVE" : item.duration > 0 ? formatTime(item.duration) : "";

                return h_flex()
                  .id(`search-row-${idx}-${item.id}`)
                  .w_full()
                  .h(38)
                  .px(8)
                  .gap(7)
                  .items_center()
                  .justify_between()
                  .bg(active ? "#313244" : selected ? "#26283a" : "#11111b")
                  .border_1()
                  .border_color(active ? "#89b4fa" : selected ? "#cba6f7" : "#313244")
                  .cursor_pointer()
                  .hover((s) => s.border_color("#89b4fa"))
                  .on_click((_e, cx) => {
                    this.selectedSearchIdx = idx;
                    this.play(item.url, item.title, cx);
                  })
                  .child(
                    h_flex()
                      .gap(6)
                      .items_center()
                      .min_w(0)
                      .flex_1()
                      .child(
                        div()
                          .px(4)
                          .py(0.5)
                          .flex_shrink_0()
                          .bg(`${badgeColor}22`)
                          .border_1()
                          .border_color(`${badgeColor}55`)
                          .text_size(8)
                          .font_family(MONO)
                          .font_bold()
                          .text_color(badgeColor)
                          .child(badgeText)
                      )
                      .child(
                        v_flex()
                          .gap(1)
                          .min_w(0)
                          .flex_1()
                          .child(
                            div()
                              .font_bold()
                              .text_size(10.5)
                              .text_color(active ? "#89b4fa" : selected ? "#ffffff" : t.foreground)
                              .truncate()
                              .child(item.title)
                          )
                          .child(
                            div()
                              .text_size(8.5)
                              .font_family(MONO)
                              .text_color(t.dim)
                              .truncate()
                              .child(subtitle)
                          )
                      )
                  )
                  .child(
                    h_flex()
                      .gap(6)
                      .items_center()
                      .flex_shrink_0()
                      .when(Boolean(durText), (right) =>
                        right.child(
                          div()
                            .px(4)
                            .py(0.5)
                            .bg(item.isLive ? "#f38ba822" : "#181825")
                            .border_1()
                            .border_color(item.isLive ? "#f38ba855" : "#313244")
                            .text_size(8)
                            .font_family(MONO)
                            .font_bold()
                            .text_color(item.isLive ? "#f38ba8" : t.dim)
                            .child(durText)
                        )
                      )
                      .child(
                        div()
                          .px(5)
                          .py(1)
                          .bg(active && isPlaying ? "#a6e3a122" : "#181825")
                          .border_1()
                          .border_color(active && isPlaying ? "#a6e3a1" : "#313244")
                          .text_size(8.5)
                          .font_family(MONO)
                          .font_bold()
                          .text_color(active && isPlaying ? "#a6e3a1" : "#cdd6f4")
                          .child(active && isPlaying ? "● PLAYING" : "▶ PLAY")
                      )
                  );
              })
            )
        )
      );
  }

  render() {
    const t = theme();
    if (this.showGuide) {
      return this.renderSetupGuide(t);
    }

    const setup = shared(SETUP_KEY);
    const installMsg = setup?.logPath ? setup.msg : this.installMsg || setup?.msg;
    const music = shared("pixel-hq.music") ?? { playing: false, status: "idle", title: "", url: "" };
    const isPlaying = Boolean(music.playing);
    const isBuffering = music.status === "buffering" || this.busy;
    const isPaused = music.status === "paused";
    const currentTitle = music.title || (isPlaying ? "Audio Stream" : "No stream playing");

    const nowSec = Math.floor(Date.now() / 1000);
    const pauseElapsed = Number(music.elapsed || 0);
    const liveElapsed = isPlaying && music.startTime
      ? pauseElapsed + Math.max(0, nowSec - music.startTime)
      : Number(music.currentElapsed || pauseElapsed);
    const dur = Number(music.duration || 0);
    const percent = dur > 0 ? Math.min(100, Math.max(0, Math.round((liveElapsed / dur) * 100))) : 0;

    const missingPlayer = Boolean(this.depStatus && !this.depStatus.has_player);
    const missingYtDlp = Boolean(this.depStatus && !this.depStatus.has_ytdlp);
    const rawError = this.error || this.searchError || music.error;
    const isStalePlayerError = Boolean(this.depStatus?.has_player && rawError && rawError.includes("Neither ffplay nor mpv"));
    const isStaleYtDlpError = this.depStatus?.has_ytdlp && needsYtDlp(rawError);
    const activeError = this.volumeError || ((isStalePlayerError || isStaleYtDlpError) ? null : rawError);
    const needsSetupGuide = missingPlayer || activeError === PLAYER_START_ERROR;
    const showYtDlpInstall = !this.depStatus?.has_ytdlp && (needsYtDlp(activeError) ||
      activeError?.startsWith("Could not install yt-dlp.") || activeError?.startsWith("yt-dlp installation timed out."));
    const isMusicHidden = isMusicBoxHidden();
    const inputVal = this.urlInput?.value?.()?.trim() || "";
    const isUrlInput = Boolean(normalizePlayableUrl(inputVal));
    const showSearchPanel = this.searching || this.searchResults !== null;
    const actionLabel = this.searching
      ? "SEARCHING..."
      : this.busy
      ? "STARTING..."
      : isUrlInput || !inputVal
      ? "▶ PLAY"
      : "🔍 SEARCH";
    const actionDisabled = this.searching || this.busy;

    return v_flex()
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") {
          closeOverlay(props()?.overlay);
          cx.stop_propagation();
          return;
        }
        const list = this.searchResults;
        if (Array.isArray(list) && list.length > 0) {
          if (e.key === "down" || e.key === "arrow_down") {
            this.selectedSearchIdx = (this.selectedSearchIdx + 1) % list.length;
            cx.stop_propagation();
            cx.notify();
            return;
          }
          if (e.key === "up" || e.key === "arrow_up") {
            this.selectedSearchIdx = this.selectedSearchIdx <= 0 ? list.length - 1 : this.selectedSearchIdx - 1;
            cx.stop_propagation();
            cx.notify();
            return;
          }
        }
      })
      .size_full()
      .min_h(0)
      .relative()
      .children(box("#45475a", "#181825", "#11111b"))
      .child(
        v_flex()
          .relative()
          .size_full()
          .min_h(0)
          .p(12)
          .gap(8)
          .font_family(MONO)
          .text_color(t.foreground)
          .child(
            h_flex()
              .w_full()
              .pb(6)
              .border_b(1)
              .border_color("#313244")
              .items_center()
              .justify_between()
              .child(
                h_flex()
                  .gap(8)
                  .items_center()
                  .child(svg("mods/company-status/boombox.svg").size(15))
                  .child(div().font_family(MONO).font_bold().text_size(12).text_color("#89b4fa").child("PIXEL MUSICBOX"))
                  .child(
                    div()
                      .px(5)
                      .py(1)
                      .bg("#313244")
                      .border_1()
                      .border_color("#45475a")
                      .text_size(9)
                      .font_family(MONO)
                      .text_color("#a6adc8")
                      .child("AUDIO ONLY")
                  )
                  .when(missingPlayer, (el) =>
                    el.child(
                      div()
                        .px(5)
                        .py(1)
                        .bg("#f38ba833")
                        .border_1()
                        .border_color("#f38ba866")
                        .text_size(9)
                        .font_family(MONO)
                        .text_color("#f38ba8")
                        .cursor_pointer()
                        .hover((s) => s.bg("#f38ba855"))
                        .on_click((_e, cx) => {
                          this.showGuide = true;
                          cx.notify();
                        })
                        .child("⚠️ SETUP GUIDE")
                    )
                  )
              )
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .child(
                    div()
                      .id("btn-toggle-status-bar")
                      .cursor_pointer()
                      .px(6)
                      .py(2)
                      .border_1()
                      .border_color("#45475a")
                      .text_size(9.5)
                      .font_family(MONO)
                      .font_bold()
                      .bg(isMusicHidden ? "#45475a" : "#313244")
                      .text_color(isMusicHidden ? "#f9e2af" : t.dim)
                      .hover((s) => s.bg(t.hover).text_color(t.foreground))
                      .tooltip(isMusicHidden ? "Show on status bar" : "Hide MusicBox from status bar")
                      .on_click((_e, cx) => {
                        const nextVal = !isMusicBoxHidden();
                        try {
                          if (nextVal) {
                            localStorage.setItem("pixel-hq.musicbox.hidden", "true");
                          } else {
                            localStorage.removeItem("pixel-hq.musicbox.hidden");
                          }
                        } catch {}
                        setShared("pixel-hq.musicbox.hidden", nextVal);
                        cx.spawn(async () => {
                          await syncSettingsVisibility(nextVal);
                        });
                        cx.notify();
                      })
                      .child(isMusicHidden ? "STATUS: HIDDEN" : "STATUS: SHOWN")
                  )
                  .child(
                    h_flex()
                      .relative()
                      .h(22)
                      .px(8)
                      .pt(2)
                      .pb(4)
                      .items_center()
                      .cursor_pointer()
                      .children(box("#45475a", "#313244", "#11111b"))
                      .hover((s) => s.text_color("#ffffff"))
                      .on_click(() => closeOverlay(props()?.overlay))
                      .child(
                        div()
                          .text_size(9.5)
                          .font_family(MONO)
                          .font_bold()
                          .text_color("#a6adc8")
                          .child("ESC"),
                      ),
                  )
              )
          )
      .when(isMusicHidden, (el) =>
        el.child(
          h_flex()
            .w_full()
            .px(8)
            .py(3)
            .bg("#f9e2af15")
            .border_1()
            .border_color("#f9e2af33")
            .items_center()
            .gap(6)
            .child(div().text_size(10).child("💡"))
            .child(div().text_size(9.5).text_color("#f9e2af").child("MusicBox hidden from status bar. Reopen with Ctrl + Shift + M"))
        )
      )
      .child(
        v_flex()
          .gap(5)
          .w_full()
          .child(
            h_flex()
              .w_full()
              .gap(6)
              .items_center()
              .child(
                div()
                  .flex_1()
                  .min_w(0)
                  .h(28)
                  .px(7)
                  .flex()
                  .items_center()
                  .bg("#11111b")
                  .border_1()
                  .border_color("#313244")
                  .child(Input.new(this.urlInput).font_family(MONO).text_size(11).size_full().text_color(t.foreground))
              )
              .child(
                h_flex()
                  .gap(2)
                  .items_center()
                  .flex_shrink_0()
                  .children(
                    ["youtube", "soundcloud"].map((src) => {
                      const active = this.searchSource === src;
                      const label = src === "youtube" ? "YT" : "SC";
                      const accent = src === "youtube" ? "#f38ba8" : "#fab387";
                      return h_flex()
                        .id(`btn-source-${src}`)
                        .h(28)
                        .px(7)
                        .items_center()
                        .justify_center()
                        .cursor_pointer()
                        .bg(active ? `${accent}22` : "#11111b")
                        .border_1()
                        .border_color(active ? accent : "#313244")
                        .text_size(9.5)
                        .font_family(MONO)
                        .font_bold()
                        .text_color(active ? accent : "#6c7086")
                        .hover((s) => s.text_color("#cdd6f4").border_color(accent))
                        .tooltip(src === "youtube" ? "YouTube" : "SoundCloud")
                        .on_click((_e, cx) => this.setSearchSource(src, cx))
                        .child(label);
                    })
                  )
              )
              .child(
                h_flex()
                  .id("btn-play-custom")
                  .relative()
                  .h(28)
                  .px(10)
                  .flex_shrink_0()
                  .items_center()
                  .cursor_pointer()
                  .children(box(actionDisabled ? "#45475a" : "#89b4fa", actionDisabled ? "#313244" : "#89b4fa", "#11111b"))
                  .hover((s) => s.opacity(0.88))
                  .on_click((_e, cx) => this.submitInput(cx))
                  .child(
                    div()
                      .font_bold()
                      .font_family(MONO)
                      .text_size(10)
                      .text_color(actionDisabled ? "#cdd6f4" : "#11111b")
                      .child(actionLabel),
                  ),
              )
          )
      )
      .when(Boolean(this.installSuccess), (el) =>
        el.child(
          h_flex()
            .w_full()
            .px(8)
            .py(5)
            .bg("#a6e3a122")
            .border_1()
            .border_color("#a6e3a155")
            .gap(6)
            .items_center()
            .child(div().text_size(10).child("✓"))
            .child(div().font_bold().text_size(10).text_color("#a6e3a1").child(this.installSuccess))
        )
      )
      .when(Boolean(activeError || this.installing), (el) =>
        el.child(
          v_flex()
            .w_full()
            .px(8)
            .py(6)
            .bg(this.installing ? "#f9e2af1a" : "#f38ba822")
            .border_1()
            .border_color(this.installing ? "#f9e2af44" : "#f38ba855")
            .gap(4)
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(div().text_size(10).child(this.installing ? "⏳" : "⚠️"))
                .child(div().font_bold().text_size(10.5).text_color(this.installing ? "#f9e2af" : "#f38ba8").child(this.installing ? "INSTALLING AUDIO EXTRACTOR..." : this.searchError && !this.error && !music.error ? "SEARCH NOTICE" : "AUDIO PLAYER ERROR"))
                .child(div().flex_1())
                .when(Boolean(showYtDlpInstall || this.installing), (headEl) =>
                  headEl.child(
                    div()
                      .when(this.installing, (b) =>
                        b
                          .px(6)
                          .py(1)
                          .bg("#313244")
                          .border_1()
                          .border_color("#45475a")
                          .text_size(9.5)
                          .font_bold()
                          .text_color("#f9e2af")
                          .child("INSTALLING...")
                      )
                      .when(!this.installing, (b) =>
                        b
                          .cursor_pointer()
                          .px(6)
                          .py(1)
                          .bg("#89b4fa22")
                          .border_1()
                          .border_color("#89b4fa55")
                          .text_size(9.5)
                          .font_bold()
                          .text_color("#89b4fa")
                          .hover((s) => s.bg("#89b4fa44"))
                          .on_click((_e, cx) => cx.spawn((cx) => this.installYtDlpOnly(cx)))
                          .child("⚡ INSTALL YT-DLP")
                      )
                  )
                )
                .when(needsSetupGuide && !this.installing, (headEl) =>
                  headEl.child(
                    div()
                      .cursor_pointer()
                      .px(6)
                      .py(1)
                      .bg("#f38ba833")
                      .border_1()
                      .border_color("#f38ba866")
                      .text_size(9.5)
                      .font_bold()
                      .text_color("#f38ba8")
                      .hover((s) => s.bg("#f38ba855"))
                      .on_click((_e, cx) => {
                        this.showGuide = true;
                        cx.notify();
                      })
                      .child("SETUP GUIDE →")
                  )
                )
            )
            .when(this.installing, (bodyEl) =>
              bodyEl.child(
                v_flex()
                  .w_full()
                  .gap(3)
                  .child(div().text_size(10).text_color("#f9e2af").child(installMsg || "Installing yt-dlp..."))
                  .when(Boolean(setup?.logPath), (row) => row.child(this.renderInstallProgress(setup)))
              )
            )
            .when(!this.installing, (bodyEl) =>
              bodyEl.child(div().text_size(10).text_color("#eba0ac").child(activeError || ""))
            )
        )
      )
      .child(
        v_flex()
          .w_full()
          .p(8)
          .bg("#0a0e14")
          .border_1()
          .border_color("#24273a")
          .gap(6)
          .child(
            h_flex()
              .w_full()
              .items_center()
              .justify_between()
              .child(
                h_flex()
                  .gap(6)
                  .items_center()
                  .child(
                    div()
                      .font_family(MONO)
                      .text_size(10)
                      .font_bold()
                      .text_color("#585b70")
                      .child("(◎) ══════════ (◎)")
                  )
              )
              .child(
                div()
                  .px(6)
                  .py(1)
                  .border_1()
                  .border_color(
                    isPlaying
                      ? "#a6e3a1"
                      : isBuffering
                      ? "#f9e2af"
                      : isPaused
                      ? "#cba6f7"
                      : "#313244"
                  )
                  .text_size(8.5)
                  .font_family(MONO)
                  .font_bold()
                  .bg(
                    isPlaying
                      ? "#a6e3a122"
                      : isBuffering
                      ? "#f9e2af22"
                      : isPaused
                      ? "#cba6f722"
                      : "#181825"
                  )
                  .text_color(
                    isPlaying
                      ? "#a6e3a1"
                      : isBuffering
                      ? "#f9e2af"
                      : isPaused
                      ? "#cba6f7"
                      : "#6c7086"
                  )
                  .child(
                    isPlaying
                      ? "● PLAYING [STEREO]"
                      : isBuffering
                      ? "⏳ BUFFERING..."
                      : isPaused
                      ? "⏸ PAUSED"
                      : "■ STANDBY"
                  )
              )
          )
          .child(
            v_flex()
              .w_full()
              .gap(1)
              .child(div().text_size(8.5).font_bold().font_family(MONO).text_color(isPlaying ? "#a6e3a1" : t.dim).child("AUDIO OUTPUT // DECK A"))
              .child(div().font_bold().font_family(MONO).text_size(11.5).text_color(isPlaying ? "#a6e3a1" : "#cdd6f4").truncate().child(currentTitle))
          )
          .child(
            v_flex()
              .w_full()
              .gap(4)
              .child(
                div()
                  .w_full()
                  .h(6)
                  .bg("#11111b")
                  .border_1()
                  .border_color("#313244")
                  .overflow_hidden()
                  .child(
                    div()
                      .h_full()
                      .bg(isPlaying ? "#a6e3a1" : "#585b70")
                      .w(`${Math.max(2, percent)}%`)
                  )
              )
              .child(
                h_flex()
                  .w_full()
                  .items_center()
                  .justify_between()
                  .child(
                    h_flex()
                      .gap(6)
                      .items_center()
                      .child(
                        div()
                          .text_size(9)
                          .font_family(MONO)
                          .font_bold()
                          .text_color(isPlaying ? "#a6e3a1" : t.dim)
                          .child(
                            dur > 0
                              ? `TAPE TIME: ${formatTime(liveElapsed)} / ${formatTime(dur)}`
                              : `LIVE STREAM: ${formatTime(liveElapsed)}`
                          )
                      )
                  )
                  .child(
                    h_flex()
                      .gap(2)
                      .items_center()
                      .children(
                        [3, 5, 8, 12, 10, 6, 9, 11, 7, 4].map((h, idx) =>
                          div()
                            .w(2)
                            .h(isPlaying ? h : 2)
                            .bg(isPlaying ? (idx > 7 ? "#f38ba8" : idx > 5 ? "#f9e2af" : "#a6e3a1") : "#313244")
                        )
                      )
                  )
              )
          )
          .child(
            h_flex()
              .gap(6)
              .items_center()
              .pt(2)
              .when(isPlaying || isPaused, (el) =>
                el.child(
                  h_flex()
                    .relative()
                    .h(24)
                    .px(8)
                    .items_center()
                    .cursor_pointer()
                    .children(box("#45475a", "#313244", "#11111b"))
                    .hover((s) => s.text_color("#ffffff"))
                    .tooltip("Previous track / station")
                    .on_click((_e, cx) => this.prev(cx))
                    .child(
                      div()
                        .text_size(9.5)
                        .font_family(MONO)
                        .font_bold()
                        .text_color("#cdd6f4")
                        .child("⏮ PREV"),
                    ),
                ),
              )
              .when(isPlaying, (el) =>
                el.child(
                  h_flex()
                    .relative()
                    .h(24)
                    .px(9)
                    .items_center()
                    .cursor_pointer()
                    .children(box("#45475a", "#313244", "#11111b"))
                    .hover((s) => s.text_color("#ffffff"))
                    .on_click((_e, cx) => this.pause(cx))
                    .child(
                      div()
                        .text_size(9.5)
                        .font_family(MONO)
                        .font_bold()
                        .text_color("#cdd6f4")
                        .child("⏸ PAUSE"),
                    ),
                ),
              )
              .when(isPaused, (el) =>
                el.child(
                  h_flex()
                    .relative()
                    .h(24)
                    .px(9)
                    .items_center()
                    .cursor_pointer()
                    .children(box("#a6e3a1", "#a6e3a122", "#11111b"))
                    .hover((s) => s.text_color("#ffffff"))
                    .on_click((_e, cx) => this.resume(cx))
                    .child(
                      div()
                        .text_size(9.5)
                        .font_family(MONO)
                        .font_bold()
                        .text_color("#a6e3a1")
                        .child("▶ RESUME"),
                    ),
                ),
              )
              .when(isPlaying || isPaused || isBuffering, (el) =>
                el.child(
                  h_flex()
                    .relative()
                    .h(24)
                    .px(9)
                    .items_center()
                    .cursor_pointer()
                    .children(box("#f38ba8", "#f38ba822", "#11111b"))
                    .hover((s) => s.text_color("#ffffff"))
                    .on_click((_e, cx) => this.stop(cx))
                    .child(
                      div()
                        .text_size(9.5)
                        .font_family(MONO)
                        .font_bold()
                        .text_color("#f38ba8")
                        .child("⏹ STOP"),
                    ),
                ),
              )
              .when(isPlaying || isPaused, (el) =>
                el.child(
                  h_flex()
                    .relative()
                    .h(24)
                    .px(8)
                    .items_center()
                    .cursor_pointer()
                    .children(box("#45475a", "#313244", "#11111b"))
                    .hover((s) => s.text_color("#ffffff"))
                    .tooltip("Next track / station")
                    .on_click((_e, cx) => this.next(cx))
                    .child(
                      div()
                        .text_size(9.5)
                        .font_family(MONO)
                        .font_bold()
                        .text_color("#cdd6f4")
                        .child("⏭ NEXT"),
                    ),
                ),
              )
              .child(div().flex_1())
              .child(this.renderVolume())
          )
      )
      .when(showSearchPanel, (el) => el.child(this.renderSearchResults(t, music)))
      .when(!showSearchPanel && Boolean(this.history && this.history.length > 0), (el) =>
        el.child(
          v_flex()
            .gap(4)
            .w_full()
            .child(
              h_flex()
                .w_full()
                .items_center()
                .justify_between()
                .child(
                  div()
                    .font_family(MONO)
                    .text_size(9.5)
                    .font_bold()
                    .text_color(t.dim)
                    .child(`RECENTLY PLAYED (${this.history.length})`)
                )
                .child(
                  div()
                    .cursor_pointer()
                    .px(5)
                    .py(1)
                    .bg("#313244")
                    .border_1()
                    .border_color("#45475a")
                    .text_size(9)
                    .font_family(MONO)
                    .font_bold()
                    .text_color("#a6adc8")
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => this.clearHistory(cx))
                    .child("× CLEAR")
                )
            )
            .child(
              v_flex()
                .w_full()
                .gap(3)
                .max_h(120)
                .overflow_y_scrollbar()
                .children(
                  this.history.map((h) => {
                    const active = music.url === h.url;
                    const isMedia = h.url.includes("youtube.com") || h.url.includes("youtu.be") || h.url.includes("soundcloud.com");
                    const icon = isMedia ? "🎬" : "📻";
                    const badgeText = h.url.includes("soundcloud") ? "SOUNDCLOUD" : isMedia ? "YOUTUBE" : "DIRECT";
                    const badgeColor = isMedia ? "#f38ba8" : "#89b4fa";

                    return h_flex()
                      .id(h.url)
                      .w_full()
                      .h(32)
                      .px(8)
                      .gap(7)
                      .items_center()
                      .justify_between()
                      .bg(active ? "#313244" : "#11111b")
                      .border_1()
                      .border_color(active ? "#89b4fa" : "#313244")
                      .cursor_pointer()
                      .hover((s) => s.border_color("#89b4fa"))
                      .on_click((_e, cx) => {
                        this.urlInput.set_value(h.url);
                        this.play(h.url, isMedia ? null : h.title, cx);
                      })
                      .child(
                        h_flex()
                          .gap(6)
                          .items_center()
                          .min_w(0)
                          .flex_1()
                          .child(
                            div()
                              .px(4)
                              .py(0.5)
                              .bg(`${badgeColor}22`)
                              .border_1()
                              .border_color(`${badgeColor}55`)
                              .text_size(8)
                              .font_family(MONO)
                              .font_bold()
                              .text_color(badgeColor)
                              .child(`${icon} ${badgeText}`)
                          )
                          .child(
                            v_flex()
                              .gap(1)
                              .min_w(0)
                              .flex_1()
                              .child(
                                div()
                                  .font_bold()
                                  .text_size(10.5)
                                  .text_color(active ? "#89b4fa" : t.foreground)
                                  .truncate()
                                  .child(h.title || h.url)
                              )
                              .child(
                                div()
                                  .text_size(8.5)
                                  .font_family(MONO)
                                  .text_color(t.dim)
                                  .truncate()
                                  .child(h.url)
                              )
                          )
                      )
                      .child(
                        div()
                          .px(5)
                          .py(1)
                          .bg(active && isPlaying ? "#a6e3a122" : "#181825")
                          .border_1()
                          .border_color(active && isPlaying ? "#a6e3a1" : "#313244")
                          .text_size(8.5)
                          .font_family(MONO)
                          .font_bold()
                          .text_color(active && isPlaying ? "#a6e3a1" : "#cdd6f4")
                          .child(active && isPlaying ? "● PLAYING" : "▶ PLAY")
                      );
                  })
                )
            )
        )
      )
      .when(!showSearchPanel, (el) =>
        el.child(
          v_flex()
            .gap(5)
            .w_full()
            .child(
              h_flex()
                .w_full()
                .items_center()
                .justify_between()
                .child(
                  div()
                    .font_family(MONO)
                    .text_size(9.5)
                    .font_bold()
                    .text_color("#89b4fa")
                    .child("■ SYNTHESIZER SOUND BANKS // DIRECT STREAM ■")
                )
            )
            .children(
              PRESETS.map((p, idx) => {
                const active = music.url === p.url;
                return h_flex()
                  .id(p.id)
                  .w_full()
                  .h(32)
                  .px(8)
                  .gap(8)
                  .items_center()
                  .justify_between()
                  .bg(active ? "#313244" : "#11111b")
                  .border_1()
                  .border_color(active ? "#89b4fa" : "#313244")
                  .cursor_pointer()
                  .hover((s) => s.border_color(active ? "#89b4fa" : "#585b70"))
                  .on_click((_e, cx) => this.play(p.url, p.title, cx))
                  .child(
                    h_flex()
                      .gap(8)
                      .items_center()
                      .min_w(0)
                      .child(
                        div()
                          .px(4)
                          .py(1)
                          .bg(active ? "#89b4fa33" : "#181825")
                          .border_1()
                          .border_color(active ? "#89b4fa" : "#45475a")
                          .font_family(MONO)
                          .font_bold()
                          .text_size(8.5)
                          .text_color(active ? "#89b4fa" : "#a6adc8")
                          .child(`0${idx + 1}`)
                      )
                      .when(active, (el) => el.child(div().font_family(MONO).font_bold().text_size(10).text_color("#89b4fa").child("▶")))
                      .child(div().font_bold().font_family(MONO).text_size(10.5).text_color(active ? "#89b4fa" : t.foreground).truncate().child(p.title))
                      .child(div().text_size(9).font_family(MONO).text_color(t.dim).child(`· ${p.desc}`))
                  )
                  .child(
                    div()
                      .px(6)
                      .py(1.5)
                      .bg(active ? "#89b4fa22" : "#181825")
                      .border_1()
                      .border_color(active ? "#89b4fa" : "#313244")
                      .text_size(8.5)
                      .font_family(MONO)
                      .font_bold()
                      .text_color(active ? "#89b4fa" : "#6c7086")
                      .child(active && isPlaying ? "● ON AIR" : p.tag)
                  );
              })
            )
        )
      )
  );
  }
}
