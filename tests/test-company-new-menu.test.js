const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

function element() {
  const node = { items: [], attrs: {} };
  const view = new Proxy(node, {
    get(target, name) {
      if (name in target) return target[name];
      return (value, configure) => {
        switch (name) {
          case "child":
            target.items.push(value);
            break;
          case "children":
            target.items.push(...value);
            break;
          case "when":
            if (value) configure(view);
            break;
          default:
            if (value !== undefined) target.attrs[name] = value;
            break;
        }
        return view;
      };
    },
  });
  return view;
}

function find(root, id) {
  if (root.attrs.id === id) return root;
  for (const child of root.items) {
    if (typeof child !== "string") {
      const match = find(child, id);
      if (match) return match;
    }
  }
}

function texts(root) {
  return root.items.flatMap(child => typeof child === "string" ? [child] : texts(child));
}

const SELECTED = "#313244";
const host = {
  platform: "linux",
  keys: [],
  spaces: [{ id: "space-1", active: true }],
  panes: [{ focused: true, cwd: "/repo" }],
  calls: [],
  knownAgents: async () => [],
};
let NewMenu;

function resetHost() {
  host.platform = "linux";
  host.keys = [];
  host.spaces = [{ id: "space-1", active: true }];
  host.panes = [{ focused: true, cwd: "/repo" }];
  host.calls = [];
  host.knownAgents = async () => [];
}

function keyEvent(key, modifiers = {}) {
  return {
    key,
    modifiers: { control: false, platform: false, alt: false, shift: false, ...modifiers },
  };
}

function highlightedIds(tree, ids) {
  return ids.filter(id => find(tree, id)?.attrs.bg === SELECTED);
}

test.before(async () => {
  const file = path.join(__dirname, "../mods/company-new-menu/main.js");
  const source = fs.readFileSync(file, "utf8").replace(
    /^import (\{.*?\}) from "(?:gpui-kit|gpui-base|herdr)";$/gm,
    "const $1 = globalThis.companyNewMenuTestStubs;",
  );
  globalThis.companyNewMenuTestStubs = {
    View: class {},
    div: element, svg: element, image: element, h_flex: element, v_flex: element,
    theme: () => ({
      foreground: "#cdd6f4", dim: "#6c7086", selected: SELECTED, border: "#45475a",
    }),
    spaces: () => host.spaces,
    panes: () => host.panes,
    knownAgents: opts => host.knownAgents(opts),
    run: (cmd, args) => host.calls.push(["run", cmd, args]),
    openOverlay: opts => host.calls.push(["openOverlay", opts]),
    closeOverlay: overlay => host.calls.push(["closeOverlay", overlay]),
    props: () => ({ overlay: { id: "new-menu" } }),
    window: () => ({ platform: host.platform }),
    keys: () => host.keys,
    shared: () => undefined,
    setShared: () => {},
  };
  try {
    ({ default: NewMenu } = await import(
      "data:text/javascript;base64," + Buffer.from(source).toString("base64")
    ));
  } finally {
    delete globalThis.companyNewMenuTestStubs;
  }
});

test.beforeEach(resetHost);

function shortcutLabels(platform) {
  host.platform = platform;
  host.keys = [
    { section: "global", action: "tab.new", keys: "win-n" },
    { section: "global", action: "space.new", keys: "win-n" },
  ];

  const view = new NewMenu();
  view.agents = [];
  view.failed = false;
  const tree = view.render();

  return {
    terminal: texts(find(tree, "terminal")),
    space: texts(find(tree, "space")),
  };
}

for (const [platform, expected] of [
  ["windows", "Win N"],
  ["linux", "Super N"],
  ["macos", "⌘N"],
]) {
  test(`${platform} shows win-n in New menu as ${expected}`, () => {
    const labels = shortcutLabels(platform);
    assert.ok(labels.terminal.includes(expected), `terminal: ${labels.terminal.join(" | ")}`);
    assert.ok(labels.space.includes(expected), `new space: ${labels.space.join(" | ")}`);
  });
}

test("init focuses the menu and highlights Terminal by default", () => {
  let focused = false;
  const view = new NewMenu();
  view.init({}, {
    focus_handle: () => ({ focus: () => { focused = true; } }),
    spawn: () => {},
  });

  assert.equal(focused, true);
  const tree = view.render();
  assert.deepEqual(
    highlightedIds(tree, ["terminal", "space", "worktree", "worktree-open"]),
    ["terminal"],
  );
});

test("Down and Up move the highlight, skip uninstalled agents, and wrap around", () => {
  const view = new NewMenu();
  view.agents = [
    { key: "claude", name: "Claude", icon: "claude.svg", tint: true, installed: true, run: ["claude"] },
    { key: "codex", name: "Codex", icon: "codex.svg", tint: true, installed: false, run: ["codex"] },
    { key: "gemini", name: "Gemini", icon: "gemini.svg", tint: true, installed: true, run: ["gemini"] },
  ];
  view.failed = false;

  const allIds = ["terminal", "claude", "codex", "gemini", "space", "worktree", "worktree-open"];
  const expectedOrder = ["terminal", "claude", "gemini", "space", "worktree", "worktree-open"];
  let notifies = 0;
  const cx = { notify: () => { notifies++; } };

  let tree = view.render();
  assert.deepEqual(highlightedIds(tree, allIds), ["terminal"]);

  for (let i = 1; i < expectedOrder.length; i++) {
    find(tree, "new-menu").attrs.on_key_down(keyEvent("down"), cx);
    tree = view.render();
    assert.deepEqual(highlightedIds(tree, allIds), [expectedOrder[i]]);
  }

  // Wrap from last item back to Terminal
  find(tree, "new-menu").attrs.on_key_down(keyEvent("down"), cx);
  tree = view.render();
  assert.deepEqual(highlightedIds(tree, allIds), ["terminal"]);

  // Wrap from Terminal back to Open worktree
  find(tree, "new-menu").attrs.on_key_down(keyEvent("up"), cx);
  tree = view.render();
  assert.deepEqual(highlightedIds(tree, allIds), ["worktree-open"]);

  // Move up twice: skips uninstalled codex? Next up is worktree, then space, then gemini
  find(tree, "new-menu").attrs.on_key_down(keyEvent("up"), cx);
  tree = view.render();
  assert.deepEqual(highlightedIds(tree, allIds), ["worktree"]);
  find(tree, "new-menu").attrs.on_key_down(keyEvent("up"), cx);
  tree = view.render();
  assert.deepEqual(highlightedIds(tree, allIds), ["space"]);
  find(tree, "new-menu").attrs.on_key_down(keyEvent("up"), cx);
  tree = view.render();
  assert.deepEqual(highlightedIds(tree, allIds), ["gemini"]);
  find(tree, "new-menu").attrs.on_key_down(keyEvent("up"), cx);
  tree = view.render();
  assert.deepEqual(highlightedIds(tree, allIds), ["claude"]);
  assert.equal(notifies, 11);
});

test("Enter runs Terminal, installed agent, New space, New worktree, and Open worktree", () => {
  const agents = [
    { key: "claude", name: "Claude", icon: "claude.svg", tint: true, installed: true, run: ["claude"] },
  ];

  const cases = [
    { downs: 0, expect: ["run", "tab.new", { space: "space-1" }] },
    { downs: 1, expect: ["run", "tab.new", { space: "space-1", argv: ["claude"] }] },
    { downs: 2, expect: ["run", "space.new", undefined] },
    {
      downs: 3,
      expect: [
        "openOverlay",
        {
          mod: "company-worktree",
          kind: "dialog",
          frame: "none",
          width: 460,
          height: 280,
          props: { space: "space-1", folder: "/repo", action: "new" },
        },
      ],
    },
    {
      downs: 4,
      expect: [
        "openOverlay",
        {
          mod: "company-worktree",
          kind: "dialog",
          frame: "none",
          width: 560,
          height: 480,
          props: { space: "space-1", folder: "/repo", action: "open" },
        },
      ],
    },
  ];

  for (const tc of cases) {
    host.calls = [];
    const view = new NewMenu();
    view.agents = agents;
    view.failed = false;
    let tree = view.render();
    for (let i = 0; i < tc.downs; i++) {
      find(tree, "new-menu").attrs.on_key_down(keyEvent("down"), { notify: () => {} });
      tree = view.render();
    }
    find(tree, "new-menu").attrs.on_key_down(keyEvent("enter"), { notify: () => {} });
    assert.deepEqual(host.calls, [["closeOverlay", { id: "new-menu" }], tc.expect]);
  }
});

test("skips disabled worktree items when there is no active space", () => {
  host.spaces = [];
  const view = new NewMenu();
  view.agents = [];
  view.failed = false;
  const allIds = ["terminal", "space", "worktree", "worktree-open"];

  let tree = view.render();
  assert.deepEqual(highlightedIds(tree, allIds), ["terminal"]);

  find(tree, "new-menu").attrs.on_key_down(keyEvent("down"), { notify: () => {} });
  tree = view.render();
  assert.deepEqual(highlightedIds(tree, allIds), ["space"]);

  find(tree, "new-menu").attrs.on_key_down(keyEvent("down"), { notify: () => {} });
  tree = view.render();
  assert.deepEqual(highlightedIds(tree, allIds), ["terminal"]);
});

test("number keys still launch installed agents and respect modifiers", () => {
  const view = new NewMenu();
  view.agents = [
    { key: "claude", name: "Claude", icon: "claude.svg", tint: true, installed: true, run: ["claude"] },
    { key: "codex", name: "Codex", icon: "codex.svg", tint: true, installed: false, run: ["codex"] },
    { key: "gemini", name: "Gemini", icon: "gemini.svg", tint: true, installed: true, run: ["gemini"] },
  ];
  view.failed = false;
  const tree = view.render();
  const onKey = find(tree, "new-menu").attrs.on_key_down;

  // Modified keys are ignored
  onKey(keyEvent("1", { control: true }), { notify: () => {} });
  onKey(keyEvent("down", { platform: true }), { notify: () => {} });
  onKey(keyEvent("enter", { alt: true }), { notify: () => {} });
  onKey(keyEvent("9"), { notify: () => {} });
  assert.deepEqual(host.calls, []);

  // Key "2" launches the second *installed* agent (gemini), not uninstalled codex
  onKey(keyEvent("2"), { notify: () => {} });
  assert.deepEqual(host.calls, [
    ["closeOverlay", { id: "new-menu" }],
    ["run", "tab.new", { space: "space-1", argv: ["gemini"] }],
  ]);
});

test("Escape closes the overlay without running any action", () => {
  const view = new NewMenu();
  view.agents = [];
  view.failed = false;
  const tree = view.render();

  let notified = false;
  find(tree, "new-menu").attrs.on_key_down(keyEvent("escape"), { notify: () => { notified = true; } });
  assert.deepEqual(host.calls, [["closeOverlay", { id: "new-menu" }]]);
  assert.equal(notified, false);
});

test("highlight stays on a valid item when agents load or change", () => {
  const view = new NewMenu();
  view.agents = [];
  view.failed = false;

  // Move to New space before agents finish loading
  let tree = view.render();
  find(tree, "new-menu").attrs.on_key_down(keyEvent("down"), { notify: () => {} });
  tree = view.render();
  assert.deepEqual(highlightedIds(tree, ["terminal", "space"]), ["space"]);

  // Agents arrive above New space: highlight stays on New space
  view.agents = [
    { key: "claude", name: "Claude", icon: "claude.svg", tint: true, installed: true, run: ["claude"] },
    { key: "gemini", name: "Gemini", icon: "gemini.svg", tint: true, installed: true, run: ["gemini"] },
  ];
  tree = view.render();
  assert.deepEqual(highlightedIds(tree, ["terminal", "claude", "gemini", "space"]), ["space"]);

  // Move to claude, then claude disappears: highlight falls back to Terminal
  find(tree, "new-menu").attrs.on_key_down(keyEvent("up"), { notify: () => {} });
  tree = view.render();
  find(tree, "new-menu").attrs.on_key_down(keyEvent("up"), { notify: () => {} });
  tree = view.render();
  assert.deepEqual(highlightedIds(tree, ["terminal", "claude", "gemini", "space"]), ["claude"]);

  view.agents = [
    { key: "claude", name: "Claude", icon: "claude.svg", tint: true, installed: false, run: ["claude"] },
    { key: "gemini", name: "Gemini", icon: "gemini.svg", tint: true, installed: true, run: ["gemini"] },
  ];
  tree = view.render();
  assert.deepEqual(highlightedIds(tree, ["terminal", "claude", "gemini", "space"]), ["terminal"]);
});

test("mouse clicks work for enabled rows and ignore disabled rows", () => {
  const view = new NewMenu();
  view.agents = [
    { key: "codex", name: "Codex", icon: "codex.svg", tint: true, installed: false, run: ["codex"] },
  ];
  view.failed = false;
  const tree = view.render();

  find(tree, "codex").attrs.on_click();
  assert.deepEqual(host.calls, []);

  find(tree, "space").attrs.on_click();
  assert.deepEqual(host.calls, [
    ["closeOverlay", { id: "new-menu" }],
    ["run", "space.new", undefined],
  ]);
});
