import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, appHome, checking, exec, focused, hc, home, notify, panes, run, spaces, terminals, window } from "herdr";

const TITLE = "Sessions with child sessions";
const ROW = 26;
const MAX_ROWS = 6;

function sessionContext() {
  const win = window();
  if (checking() || win?.platform !== "macos" || !win.visible) return null;
  const space = spaces().find((item) => item.active && !item.machine);
  if (!space) return null;

  const focus = focused();
  const tabs = new Set(space.tabs.map((tab) => tab.id));
  const paneFolders = panes().filter((pane) => tabs.has(pane.tab))
    .map((pane) => pane.cwd).filter((folder) => folder && folder !== home());
  const folders = focus?.cwd && focus.cwd !== home() ? [focus.cwd] : paneFolders;
  const roots = [...new Set((folders.length ? folders : [space.folder])
    .filter(Boolean).map((folder) => folder.split("/.claude/worktrees/")[0]))];
  const addresses = agents()
    .filter((agent) => agent.app === "claude-code" && !agent.address.includes("/"))
    .map((agent) => agent.address);

  return { space: space.id, folders: roots, focused: focus?.shown ?? focus?.terminal ?? null, addresses };
}

async function claudeProcess(address) {
  try {
    const result = await hc(["get", address, "--json"]);
    if (result.code !== 0) return null;
    const terminal = JSON.parse(result.stdout);
    const pid = terminal.foreground?.pid ?? terminal.pid;
    if (terminal.state === "live" && Number.isInteger(pid)) return { address, pid };
  } catch {}
  return null;
}

function containsActive(row) {
  return row.active || row.children.some(containsActive);
}

function openIds(row) {
  return [...(row.terminal ? [row.id] : []), ...row.children.flatMap(openIds)];
}

export class ClaudeLinkedSessions {
  constructor() {
    this.families = [];
    this.folded = new Set();
    this.opening = new Map();
    this.pending = false;
    this.contextKey = null;
    this.loadedScope = null;
  }

  refresh(cx, force = false, context = sessionContext()) {
    if (!context || this.pending) return;
    const key = JSON.stringify(context);
    if (!force && key === this.contextKey) return;
    this.contextKey = key;
    this.pending = true;

    cx.spawn(async (cx) => {
      try {
        const live = (await Promise.all(context.addresses.map(claudeProcess))).filter(Boolean);
        const script = appHome() + "/mods/company-agents/claude-linked-sessions.py";
        const request = JSON.stringify({ folders: context.folders, focused: context.focused, live });
        const result = await exec("python3", [script, request], { timeout: 6000 });
        const families = result.code === 0 ? JSON.parse(result.stdout) : [];
        if (JSON.stringify(sessionContext()) !== key) return;

        const scope = JSON.stringify([context.space, context.folders]);
        const next = JSON.stringify(families);
        const open = new Set(families.flatMap(openIds));
        let changed = scope !== this.loadedScope || next !== this.lastSnapshot;
        this.loadedScope = scope;
        this.lastSnapshot = next;
        this.families = families;
        for (const [id, since] of this.opening) {
          if (open.has(id) || Date.now() - since > 15000) {
            this.opening.delete(id);
            changed = true;
          }
        }
        if (changed) cx.notify();
      } catch {
        // Claude Desktop and Python are optional on this host.
        if (this.families.length && JSON.stringify(sessionContext()) === key) {
          this.families = [];
          this.lastSnapshot = null;
          cx.notify();
        }
      } finally {
        this.pending = false;
        if (JSON.stringify(sessionContext()) !== key) cx.notify();
      }
    });
  }

  open(row, cx) {
    const context = sessionContext();
    if (!context || this.opening.has(row.id)) return;
    if (row.terminal && terminals().some((term) => term.address === row.terminal && term.state === "live")) {
      run("agent.focus", { terminal: row.terminal });
      return;
    }
    if (!row.available) return;

    this.opening.set(row.id, Date.now());
    cx.notify();
    try {
      run("tab.new", { space: context.space, name: row.title, folder: row.folder, argv: ["claude", "--resume", row.cliId] });
    } catch {
      this.opening.delete(row.id);
      notify({ title: TITLE, body: "Could not open this session.", level: "error" });
      cx.notify();
    }
  }

  rows(row, depth, t) {
    const folded = this.folded.has(row.id);
    const opening = this.opening.has(row.id);
    const available = Boolean(row.terminal || row.available);
    const line = h_flex().id("linked-" + row.id).h(ROW).pl(5 + Math.min(depth, 4) * 12).pr(6)
      .gap(3).items_center().flex_none()
      .when(row.active, (el) => el.bg(t.raised));
    if (row.children.length) {
      line.child(div().id("linked-fold-" + row.id).w(16).h(20).flex().items_center().justify_center()
        .flex_none().cursor_pointer().text_color(t.muted)
        .tooltip(folded ? "Expand linked sessions" : "Collapse linked sessions")
        .on_click((_event, cx) => {
          if (folded) this.folded.delete(row.id);
          else this.folded.add(row.id);
          cx.notify();
        })
        .child(folded ? "▸" : "▾"));
    } else {
      line.child(div().w(8).h(9).mb(5).border_l(1).border_b(1).border_color(t.border).flex_none());
    }

    const label = opening ? "Opening " + row.title : row.title;
    const tip = available ? row.title : row.title + " · Saved transcript or worktree unavailable";
    line.child(h_flex().id("linked-open-" + row.id).flex_1().min_w(0).h_full().gap(6).items_center()
      .tooltip(tip)
      .when(available && !opening, (el) => el.hover((s) => s.bg(t.hover)).cursor_pointer()
        .on_click((_event, cx) => this.open(row, cx)))
      .child(div().flex_1().min_w(0).truncate().text_size(12)
        .text_color(available && !opening ? t.foreground : t.muted).child(label))
      .when(Boolean(row.terminal), (el) => el.child(div().w(5).h(5).bg(t.accent).flex_none())));

    return [line, ...(folded ? [] : row.children.flatMap((child) => this.rows(child, depth + 1, t)))];
  }

  render(cx, t) {
    const context = sessionContext();
    if (!context) return null;
    this.refresh(cx, false, context);
    if (this.loadedScope !== JSON.stringify([context.space, context.folders])) return null;
    const selected = this.families.find(containsActive);
    const rows = (selected ? [selected] : this.families).flatMap((row) => this.rows(row, 0, t));
    if (!rows.length) return null;

    return v_flex().id("claude-linked-sessions").mx(10).mt(6).border_1().border_color(t.border).flex_none()
      .child(div().h(23).px(6).flex().items_center().font_family("JetBrains Mono")
        .font_bold().text_size(10).text_color(t.accent).child(TITLE.toUpperCase()))
      .child(v_flex().id("claude-linked-rows").h(ROW * Math.min(MAX_ROWS, rows.length)).min_h(0)
        .overflow_y_scrollbar().children(rows));
  }
}
