import { div } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { agents, appHome, checking, exec, focused, hc, home, notify, panes, run, spaces, terminals, window } from "herdr";

const TITLE = "All sessions";
const PROVIDERS = { all: "All", claude: "Claude", codex: "Codex", gemini: "Gemini" };
const ROW = 26;
const MAX_ROWS = 6;

function providerOf(agent) {
  const kinds = [agent.app, agent.program?.key];
  if (kinds.includes("claude-code") || kinds.includes("claude")) return "claude";
  if (kinds.includes("codex")) return "codex";
  if (kinds.includes("gemini-cli") || kinds.includes("gemini")) return "gemini";
  return null;
}

function sessionContext() {
  if (checking() || window()?.platform !== "macos") return null;
  const space = spaces().find((item) => item.active && !item.machine);
  if (!space) return null;

  const focus = focused();
  const tabIds = new Set(space.tabs.map((tab) => tab.id));
  const homeFolder = home();
  const paneFolders = panes().filter((pane) => tabIds.has(pane.tab))
    .map((pane) => pane.cwd).filter((folder) => folder && folder !== homeFolder);
  const currentFolder = focus?.cwd && focus.cwd !== homeFolder ? focus.cwd : null;
  const locations = currentFolder ? [currentFolder] : paneFolders.length ? paneFolders : [space.folder];
  const folders = [...new Set(locations.filter(Boolean).map((folder) => folder.split("/.claude/worktrees/")[0]))];
  if (!folders.length) return null;

  const candidates = agents().flatMap((agent) => {
    if (agent.address.includes("/")) return [];
    const provider = providerOf(agent);
    return provider ? [{ address: agent.address, provider }] : [];
  });
  return {
    space: space.id,
    scope: JSON.stringify([space.id, ...folders]),
    folders,
    focused: focus?.shown ?? focus?.terminal ?? null,
    candidates,
  };
}

async function liveDetails(candidate) {
  try {
    const result = await hc(["get", candidate.address, "--json"]);
    if (result.code !== 0) return null;
    const terminal = JSON.parse(result.stdout);
    if (terminal.state !== "live") return null;
    return {
      ...candidate,
      pid: terminal.foreground?.pid ?? terminal.pid,
      argv: terminal.foreground?.argv ?? terminal.argv,
    };
  } catch {
    return null;
  }
}

function liveKeys(row) {
  return [...(row.terminal ? [row.id] : []), ...row.children.flatMap(liveKeys)];
}

function matchingTree(rows, query) {
  return rows.flatMap((row) => {
    if (`${row.title} ${row.folder}`.toLowerCase().includes(query)) return [row];
    const children = matchingTree(row.children, query);
    return children.length ? [{ ...row, children }] : [];
  });
}

export class SessionHistory {
  constructor() {
    this.provider = "all";
    this.result = null;
    this.folded = new Set();
    this.opening = new Map();
    this.pending = false;
    this.requestKey = null;
    this.lastScan = 0;
    this.search = InputState.new({ placeholder: "Find a session" });
    this.search.on("change", (_event, cx) => cx.notify());
  }

  refresh(cx, periodic = false, request = sessionContext()) {
    if (!request || this.pending || (periodic && window()?.visible === false)) return;
    const key = JSON.stringify(request);
    if (this.requestKey === key && (!periodic || Date.now() - this.lastScan < 12000)) return;
    this.requestKey = key;
    this.lastScan = Date.now();
    this.pending = true;

    cx.spawn(async (cx) => {
      const currentKey = () => JSON.stringify(sessionContext());
      try {
        const live = (await Promise.all(request.candidates.map(liveDetails))).filter(Boolean);
        const script = appHome() + "/mods/company-agents/session-history.py";
        const args = { folders: request.folders, focused: request.focused, live };
        const result = await exec("python3", ["-B", script, JSON.stringify(args)], { timeout: 7500 });
        if (result.code !== 0) throw new Error("Could not load saved sessions");
        const rows = JSON.parse(result.stdout);
        if (currentKey() !== key) return;

        const snapshot = JSON.stringify(rows);
        let changed = this.result?.scope !== request.scope || this.result?.snapshot !== snapshot;
        this.result = { scope: request.scope, snapshot, rows };
        const active = new Set(rows.flatMap(liveKeys));
        for (const [id, started] of this.opening) {
          if (active.has(id) || Date.now() - started > 18000) {
            this.opening.delete(id);
            changed = true;
          }
        }
        if (changed) cx.notify();
      } catch {
        // Python and local provider histories are optional.
        if (this.result && currentKey() === key) {
          this.result = null;
          cx.notify();
        }
      } finally {
        this.pending = false;
        if (currentKey() !== key) cx.notify();
      }
    });
  }

  open(row, cx) {
    const request = sessionContext();
    if (!request || this.opening.has(row.id)) return;
    if (row.terminal && terminals().some((terminal) => terminal.address === row.terminal && terminal.state === "live")) {
      run("agent.focus", { terminal: row.terminal });
      return;
    }
    if (!row.available || !row.cliId) return;

    const argv = [row.provider, row.provider === "codex" ? "resume" : "--resume", row.cliId];
    this.opening.set(row.id, Date.now());
    cx.notify();
    try {
      run("tab.new", { space: request.space, name: row.title, folder: row.folder, argv });
    } catch {
      this.opening.delete(row.id);
      notify({ title: TITLE, body: "Could not open this session.", level: "error" });
      cx.notify();
    }
  }

  rows(row, depth, t, searching) {
    const folded = !searching && this.folded.has(row.id);
    const opening = this.opening.has(row.id);
    const available = Boolean(row.terminal || row.available);
    const line = h_flex().id("session-" + row.id).h(ROW).pl(5 + Math.min(depth, 4) * 12).pr(6)
      .gap(3).items_center().flex_none()
      .when(row.active, (el) => el.bg(t.raised));
    if (row.children.length) {
      line.child(div().id("session-fold-" + row.id).w(16).h(20).flex().items_center().justify_center()
        .flex_none().text_color(t.muted)
        .when(!searching, (el) => el.cursor_pointer()
          .tooltip(folded ? "Show child sessions" : "Hide child sessions")
          .on_click((_event, cx) => {
            if (folded) this.folded.delete(row.id);
            else this.folded.add(row.id);
            cx.notify();
          }))
        .child(folded ? "▸" : "▾"));
    } else {
      line.child(div().w(16).h(20).flex().items_center().justify_center().flex_none()
        .when(depth > 0, (el) => el.child(div().w(8).h(9).mb(5).border_l(1).border_b(1).border_color(t.border))));
    }

    const label = opening ? "Opening " + row.title : row.title;
    const tip = [row.title, row.folder];
    if (!available) tip.push("Saved transcript or worktree unavailable");
    line.child(h_flex().id("session-open-" + row.id).flex_1().min_w(0).h_full().gap(5).items_center()
      .tooltip(tip.join(" · "))
      .when(available && !opening, (el) => el.hover((s) => s.bg(t.hover)).cursor_pointer()
        .on_click((_event, cx) => this.open(row, cx)))
      .child(div().w(40).flex_none().text_size(9)
        .font_family("JetBrains Mono").text_color(t.accent).child(PROVIDERS[row.provider]))
      .child(div().flex_1().min_w(0).truncate().text_size(12)
        .text_color(available && !opening ? t.foreground : t.muted).child(label))
      .when(Boolean(row.terminal), (el) => el.child(div().w(5).h(5).bg(t.accent).flex_none())));

    return [line, ...(folded ? [] : row.children.flatMap((child) => this.rows(child, depth + 1, t, searching)))];
  }

  providerButton(id, label, t) {
    const selected = id === this.provider;
    return div().id("session-provider-" + id).h(21).px(6).flex().items_center().flex_none()
      .font_family("JetBrains Mono").text_size(10).cursor_pointer()
      .text_color(selected ? t.accent : t.muted)
      .when(selected, (el) => el.bg(t.raised))
      .hover((s) => s.bg(t.hover))
      .on_click((_event, cx) => {
        this.provider = id;
        cx.notify();
      }).child(label);
  }

  render(cx, t) {
    const request = sessionContext();
    if (!request) return null;
    this.refresh(cx, false, request);
    if (this.result?.scope !== request.scope || !this.result.rows.length) return null;

    const data = this.result.rows;
    const query = this.search.value().toLowerCase().trim();
    const filtered = this.provider === "all" ? data : data.filter((row) => row.provider === this.provider);
    const visible = query ? matchingTree(filtered, query) : filtered;
    const rows = visible.flatMap((row) => this.rows(row, 0, t, Boolean(query)));
    const empty = query ? "No matching sessions" : "No " + PROVIDERS[this.provider] + " sessions in this project";

    return v_flex().id("saved-session-panel").mx(10).mt(6).border_1().border_color(t.border).flex_none()
      .child(div().h(24).px(6).flex().items_center().font_family("JetBrains Mono")
        .font_bold().text_size(10).text_color(t.accent).child(TITLE))
      .child(h_flex().h(24).px(4).gap(3).flex_none().items_center().children(
        Object.entries(PROVIDERS).map(([id, label]) => this.providerButton(id, label, t))))
      .child(h_flex().h(27).px(6).items_center().flex_none()
        .child(div().w_full().h(23).px(6).border_1().border_color(t.border)
          .child(Input.new(this.search).h_full().text_size(11))))
      .when(rows.length > 0, (el) => el.child(v_flex().id("saved-session-rows").h(ROW * Math.min(MAX_ROWS, rows.length))
        .min_h(0).overflow_y_scrollbar().children(rows)))
      .when(rows.length === 0, (el) => el.child(
        div().h(ROW).px(6).flex().items_center().text_size(11).text_color(t.muted).child(empty)));
  }
}
