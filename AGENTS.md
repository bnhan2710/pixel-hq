# AGENTS.md — Working on Pixel HQ

Pixel HQ is a Herdr layout plus a set of Herdr mods that draw your coding agents as
pixel pets in a small office. The mods are plain JavaScript ES modules and Python —
**there is no build step, no bundler, and no package manager**. If you can run Node
and Python 3, you can run every test in `tests/`.

This file is the operational memory for agents (and humans) working in this repo:
where things live, how to test a change for real, and the traps that have already
bitten here. Read it before your first change.

## Repo map

| Path | What it is |
|---|---|
| `mods/company-agents/` | The office floor. `main.js` is the view + `render()`; siblings: `helpers.js` (shared pre-class helpers), `integrations.js` (OpenCode/Claude/Codex/Antigravity/Hermes status integrations), `hire.js` (hire-a-worktree flow), `dialogs.js` (sort/needs-you/workload/today/changelog renders), `updater.js` (self-update from GitHub releases), `editor.js`, `scene.js`, `duck.js`, `figures.js`, `crew.js`, `animate.js`, `linked-sessions.js` |
| `mods/company-music/` | MusicBox. `main.js` is the view + playback wiring; siblings: `deps.js` (dependency detection/install), `setup.js` (setup flow), `guide.js` (setup guide render), `search.js` (presets + search results), `ui.js` (shared render primitives), `player.py` (the actual audio/search worker, run by the detected Python), `find-python.ps1` (Windows Python discovery) |
| `mods/company-status/` | The bottom status bar (update pill, CHECK UPDATE / CHANGELOG buttons, music controls). It carries its own copy of the Python resolver — keep it in sync when detection logic changes in company-music |
| `mods/company-pane/`, `company-spaces/`, `company-switcher/`, `company-toast/`, `company-brand/`, `company-hotkeys/`, `company-status/` | Smaller mods; each is a `main.js` (+ `mod.json`) |
| `layouts/` | The saved Herdr layout (`pixel-hq.json` + preview) |
| `tests/` | Node/Python/shell test suites (see Testing) |

Mods talk to Herdr through three bare specifiers provided by the host at load time:
`herdr` (API: `exec`, `shared`/`setShared`, `openOverlay`, `run`, `appHome`, …),
`gpui-kit` (`View`, `div`, `svg`, `image`) and `gpui-base` (`v_flex`, `h_flex`,
`InputState`, `Input`, `TextView`). Sibling files import each other with relative
paths (`./deps.js`) — that is the normal way to split a mod. **Never import across
mods** (e.g. company-status does not import from company-music; the small resolver
duplication there is intentional).

## How Herdr loads code (read this first)

- Herdr runs the **installed copy** under `~/.config/herdr-app/mods/<mod>/`
  (Windows: the same layout under the user profile). Editing the repo does nothing
  to a running app until the changed files are copied there (or shipped via a
  release and pulled by the in-app updater).
- Writing a mod's files makes Herdr reload that mod; a broken file shows an error
  overlay in the pane instead of the UI ("Fix the files; Herdr retries on save").
- `herdr-app check <mod-dir>` validates a mod without opening the app when the
  binary is available.
- The in-app updater (`company-agents/updater.js`) downloads release files pinned
  to the release tag's commit: it reads the git tree when available and falls back
  to the hardcoded `PIXEL_HQ_FILES` list. **Every new file added under
  `layouts/`, `mods/`, or `themes/` must be added to `PIXEL_HQ_FILES`** or it will
  silently not ship to fallback-path installs.

## The dev loop that works here

1. **Branch + PR per change.** Branch prefixes in use: `fix/…`, `feat/…`,
   `refactor/…`, `docs/…`. Squash-merge to `main` with the PR title as the commit
   subject (`type: description`, e.g. `fix: retry dropped updater response bodies
   with exponential backoff`). One concern per PR; refactoring PRs must not change
   behavior (move code verbatim, keep UI text identical).
2. **Run the automated suites** (see Testing) until green.
3. **Sync the installed copy** so the change is testable in the real app:
   back up the files you are about to overwrite (e.g. under
   `~/.config/herdr-app/backups/<topic>-<timestamp>/`), copy the changed files,
   then `diff -q` repo vs installed to prove they are identical.
4. **Verify in the live Herdr window** the agy way (details below), and/or hand the
   user a short manual checklist (open the panel, click the touched buttons, watch
   the result). Do not merge UI-touching changes on automated tests alone — the
   owner verifies in the real app first.
5. **Merge, then verify the content actually landed on `main`** (grep for a new
   symbol/file). Stacked PRs are the trap here: if a base branch squash-merges
   first, a stacked PR can silently merge into the dead base branch and never reach
   `main`. Recovery is a cherry-pick PR onto `main` (see `fix/manual-update-check-main`).

### Live verification from WSL/agent shells (the agy method)

The repo ships two live suites built for this, run them from WSL/bash:

- `tests/test-live-mod-visual.sh` — focuses the real Herdr window via PowerShell
  (`powershell.exe` through `/mnt/c`), sends keys with `SendKeys` (e.g. Ctrl+P for
  the floor switcher), captures the window with `CopyFromScreen`, and fails if a
  GPUI error banner (many red/white pixels) is present. It skips cleanly when
  `powershell.exe` or a running Herdr window is absent.
- `tests/test-live-e2e.test.sh` — drives the real `hc` daemon: creates a terminal,
  feeds statusline JSON for Claude/agy/Codex, reads labels back with `hc get`.

Extending this pattern works well: focus the window with Win32
`SetForegroundWindow`, click by fraction of the window rect
(`SetCursorPos` + `mouse_event` after a hover pause), screenshot, and **read the
screenshot yourself** before deciding the next click. Measure button centers from
the full-resolution capture (e.g. find pixels of the button color with Pillow)
instead of eyeballing thumbnails — small buttons are easy to miss by 20 px.
Known limitation: fully synthetic clicks are unreliable for small buttons and for
focusing GPUI text inputs (GPUI wants a continuous move/down/up like a real
mouse). Large targets (status-bar chips, tabs, preset rows) work; for the rest,
rely on the automated harnesses (they click the real `_click` handlers in the
render tree) plus a human smoke test.

## Testing

Run from the repo root; every suite is independent and must exit 0:

```sh
node tests/test-update-system.test.js     # updater behavior + sibling-import coverage
node tests/test-music-timer.test.js       # MusicBox logic (mocked host, both OS paths)
python3 -B tests/test-music-player.test.py
node tests/test-mod-integrity.test.js     # scans every file under mods/ (syntax, GPUI API, assets)
bash tests/test-syntax.test.sh            # syntax of all JS/JSON/Python/shell in the repo
bash tests/run-all.sh                     # everything, incl. the two live suites at the end
```

Harness facts worth knowing before you refactor:

- Several harnesses **read the mod sources as text** and evaluate them in a VM with
  mocked host globals (`test-music-timer.test.js`, `test-update-system.test.js`).
  They strip `import`/`export` lines and concatenate sibling files — concatenated
  scope hides missing-import bugs that the real ESM loader will hit. That is why
  `test-update-system.test.js` also asserts statically that every relative named
  import resolves to a real export in the target file. Keep that assert green.
- Some harnesses slice sources by marker (`let detectedPythonBin` …
  `function formatTime`). Moving code across files can break the slice — update
  the harness in the same PR.
- String-match asserts on `main.js` source (button labels, command names,
  `checkPixelHqUpdate(true)`, …) are the regression net for not-yet-executed UI
  paths. When you move code between files, move the assert to the new file in the
  same PR.

## Hard-won rules

- **`PLAYER_BLOB` must match `player.py` byte-for-byte.** Any edit to
  `mods/company-music/player.py` changes its git blob hash
  (`git hash-object mods/company-music/player.py`). Update the constant in **both**
  `mods/company-music/main.js` and `mods/company-status/main.js`, or the
  player-recovery path fetches the wrong blob from GitHub.
- **`exec()` does not necessarily run on the window's OS.** With WSL active the
  window reports `windows` while `exec()` runs in the distro. Detect the exec host
  with `uname -s` (fall back to the window platform), never force
  `sys.platform == 'win32'`, and translate `appHome()` paths for exec arguments
  (`wslpath`, remembered per home). See `detectHostPlatform`/`hostAppHome` in
  `company-music/deps.js`.
- **Spawning players on Windows:** `CREATE_BREAKAWAY_FROM_JOB` lets a child outlive
  its job, but Windows rejects it (`ERROR_ACCESS_DENIED`) when the surrounding job
  disallows breakaway. Retry the spawn without the flag on `WinError 5` and
  remember the result (`player.py`).
- **Windows dependency installs:** winget is the primary path; when it is absent,
  fall back to direct downloads from official sources (yt-dlp single exe from
  GitHub releases, Gyan FFmpeg essentials zip, python.org per-user silent
  installer) into `<appHome>/tools/`, which `player.py` and `find-python.ps1`
  search explicitly so no PATH refresh is needed. Probe for winget before
  installing, keep the install log on failure (delete it only on success), and
  make the Python step idempotent (a re-run can return exit 1625 even when Python
  is already installed — verify the executable instead of trusting the code).
  Detection is the usual failure: probe PATH, absolute install locations, then
  the registry/filesystem scan in `find-python.ps1`; a cold PowerShell can exceed
  naive timeouts, so the probe allows 15 s and retries once.
- **Updater retries:** retry only when `fetch` itself throws (network errors),
  never on HTTP statuses; include response-body reads (`text()`/`json()`) in the
  retry unit; back off exponentially (250 ms doubling); stop retrying once the
  update deadline (`active()`) expires; download everything before writing
  anything, so a failed update leaves no partial files.
- **Splits must be mechanical.** Moving code between files is a separate concern
  from changing it. Keep moved bodies verbatim (the only intended delta is
  `this.` → `self.` when a method becomes a free function, plus one-line wrappers).
  If a diff hunk changes logic, it belongs in its own PR.
- **Verify merges on `main`, not on the PR.** After merging, grep `origin/main`
  for the change you expected (see the stacked-PR trap above).

## Style

- Match the surrounding code: compact helpers, `camelCase` functions, `SCREAMING`
  constants, arrow-function consts for small pure helpers. Dash-case file names
  (`linked-sessions.js`); entry points stay `main.js`.
- Comments exist where the "why" is not obvious (WSL exec-host detection, spawn
  flags, installer quirks) — keep that bar: explain constraints a reader cannot
  see from the code, don't narrate the code.
- User-facing strings are English (UI was translated wholesale; keep it that way).
- Commit/PR titles: `type: description` under ~200 chars, no body needed for
  squash merges beyond the PR description.

## Releases and updates (context)

- The updater checks for releases at startup, every 6 hours, and on demand via the
  status-bar **CHECK UPDATE** button. Manual checks always report a result
  (update available even if previously dismissed, up-to-date with the installed
  version, failure with the error, or already-in-progress) and are deduplicated
  for 30 s via the `pixel-hq.checking-update` shared timestamp.
- Downloads are pinned to the release tag's commit and written in an order that
  reloads mods safely (MusicBox entry before its player, agents last). A missing
  `player.py` after an interrupted install is restored from the GitHub blob API
  (`PLAYER_RECOVERY_FILE`) during the next setup check.
