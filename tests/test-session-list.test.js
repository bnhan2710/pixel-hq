const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

function element() {
  const node = { items: [], key: null, click: null };
  const view = new Proxy(node, {
    get(target, name) {
      if (name in target) return target[name];
      return (value, configure) => {
        if (name === "id") target.key = value;
        if (name === "on_click") target.click = value;
        if (name === "child") target.items.push(value);
        if (name === "children") target.items.push(...value);
        if (name === "when" && value) configure(view);
        return view;
      };
    },
  });
  return view;
}

function nodes(view) {
  if (!view || typeof view === "string") return [];
  return [view, ...view.items.flatMap(nodes)];
}

test("saved sessions keep child rows inline and open the selected provider once", async () => {
  const folder = "/projects/example";
  const child = { id: "claude:child", cliId: "child", provider: "claude", title: "Child task",
    folder: folder + "/.claude/worktrees/task", available: true, terminal: "t2", children: [] };
  const parent = { ...child, id: "claude:parent", cliId: "parent", title: "Main plan",
    folder, terminal: null, children: [child] };
  const codex = { ...parent, id: "codex:code", cliId: "code", provider: "codex", title: "Codex task", children: [] };
  const gemini = { ...codex, id: "gemini:gem", cliId: "gem", provider: "gemini", title: "Gemini task" };
  const calls = [];
  let query = "";
  let scan;
  const host = {
    appHome: () => "/app",
    agents: () => [],
    checking: () => false,
    exec: async (bin, [, script, args]) => {
      assert.equal(bin, "python3");
      assert.equal(script, "/app/mods/company-agents/session-history.py");
      assert.deepEqual(JSON.parse(args).folders, [folder]);
      return { code: 0, stdout: JSON.stringify([parent, codex, gemini]) };
    },
    focused: () => ({ cwd: folder, terminal: "t1" }),
    home: () => "/home",
    panes: () => [],
    run: (name, args) => calls.push({ name, args }),
    spaces: () => [{ id: "example", active: true, tabs: [] }],
    terminals: () => [{ address: "t2", state: "live" }],
    window: () => ({ platform: "macos", visible: true }),
  };

  const file = path.join(__dirname, "../mods/company-agents/linked-sessions.js");
  const source = fs.readFileSync(file, "utf8").replace(/^import .*;$/gm, "").replace("export class", "class");
  const create = new Function("div", "h_flex", "v_flex", "InputState", "Input", ...Object.keys(host),
    source + "\nreturn new SessionHistory();");
  const list = create(element, element, element, { new: () => ({ on() {}, value: () => query }) },
    { new: element }, ...Object.values(host));
  const cx = { notify() {}, spawn(callback) { scan = callback(cx); } };
  const render = () => nodes(list.render(cx, {}));
  const rows = (view) => view.map((node) => node.key).filter((key) => key?.startsWith("session-open-"));
  const click = (key) => {
    const node = render().find((item) => item.key === key);
    assert.equal(typeof node?.click, "function", key);
    node.click(null, cx);
  };

  assert.equal(list.render(cx, {}), null);
  await scan;
  assert.deepEqual(rows(render()), ["session-open-claude:parent", "session-open-claude:child",
    "session-open-codex:code", "session-open-gemini:gem"]);
  click("session-fold-claude:parent");
  assert.ok(!rows(render()).includes("session-open-claude:child"));

  query = "Child task";
  assert.deepEqual(rows(render()), ["session-open-claude:parent", "session-open-claude:child"]);
  click("session-open-claude:child");
  assert.deepEqual(calls.pop(), { name: "agent.focus", args: { terminal: "t2" } });

  query = "";
  click("session-provider-codex");
  assert.deepEqual(rows(render()), ["session-open-codex:code"]);
  const resume = render().find((node) => node.key === "session-open-codex:code").click;
  resume(null, cx);
  resume(null, cx);

  click("session-provider-gemini");
  assert.deepEqual(rows(render()), ["session-open-gemini:gem"]);
  click("session-open-gemini:gem");
  assert.deepEqual(calls.map(({ name, args }) => [name, args.folder, args.argv]), [
    ["tab.new", folder, ["codex", "resume", "code"]],
    ["tab.new", folder, ["gemini", "--resume", "gem"]],
  ]);
});
