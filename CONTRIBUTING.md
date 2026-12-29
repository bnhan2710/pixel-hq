# Contributing to Pixel HQ

Thanks for helping. This page takes you from a clone to a tested pull request.

## Run it

You need [Herdr](https://herdr.dev). Mods are plain JavaScript: there is no build step and nothing to install with npm.

```bash
git clone https://github.com/bnhan2710/pixel-hq.git
cd pixel-hq
mkdir -p ~/.config/herdr-app
cp -R layouts mods themes ~/.config/herdr-app/
```

Quit and reopen Herdr once, then pick **pixel-hq** in Settings > Look.

To see a change, edit the file in your clone, run the `cp` line again, and quit and reopen Herdr if the window does not refresh.
The copy overwrites the Pixel HQ files you have installed, including any edits you made there. **Update now** in the status bar does the same with the released files, so copy again after an update.

Pixel HQ also writes a few files outside its own folders. The README [lists them](README.md#what-it-writes-outside-its-own-folders).

## Find your way around

`layouts/pixel-hq.json` places the mods in the window and `themes/pixel-hq.json` holds the terminal colors. Each folder in `mods/` is one mod, and its code starts in `main.js`:

| Folder | What it is |
| --- | --- |
| `company-agents` | The office: desks, pets, hiring, agent status and updates |
| `company-brand` | The logo block at the top of the sidebar and the buttons at the bottom |
| `company-changes` | The Changes panel: Git changes and diffs |
| `company-files` | The Files panel: browse and preview the focused pane's folder |
| `company-hotkeys` | The list of keyboard shortcuts |
| `company-machine-add` | The dialog that adds a machine |
| `company-menu` | The right-click menus |
| `company-music` | Pixel MusicBox, the music player |
| `company-new-menu` | The menu that opens a new terminal, agent or worktree |
| `company-pane` | The header above each pane, with its pet |
| `company-spaces` | The floors list in the sidebar: machines and their spaces |
| `company-status` | The status bar |
| `company-switcher` | The Floor Switcher |
| `company-tabs` | The tab bar |
| `company-toast` | Notifications |
| `company-worktree` | The dialog that creates, opens or removes a worktree |

[RECIPE.md](RECIPE.md) explains the design in more detail.

## Test it

You need Node.js and Python 3. CI uses Node.js 24 and Python 3.12 on Ubuntu. On Windows, run the tests in WSL: some of them fail in Git Bash.

```bash
bash tests/run-all.sh
```

The run stops at the first test file that fails. To run one test, call its file directly:

```bash
node tests/test-company-menu.test.js
python3 tests/test-settings-atomic.test.py
bash tests/test-statusline.test.sh
```

The live test, `test-live-e2e.test.sh`, needs Herdr's `hc` command. Without `hc` it is skipped, and the last lines of the run say so. That is fine for a pull request.

## Open a pull request

- Link the issue, for example `Fixes #123`.
- Keep to one change.
- Add a test for a bug fix.
- Add a screenshot for anything visible.
- Run `bash tests/run-all.sh` first. CI runs it on every pull request.

## Good to know

- `mods/company-agents/duck.js` and `mods/company-pane/duck.js` must stay identical. After you change one, copy it over the other. A test checks this.
- `mods/company-files/main.js` and `mods/company-changes/main.js` each have a copy of the `scans` map and `repoStatus()`. Both panels read each other's scans, so keep the two copies identical. A test checks this too.
- `tests/run-all.sh` lists every test by name. Add your new test file there, or CI will not run it.
