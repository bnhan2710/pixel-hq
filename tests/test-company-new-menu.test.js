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

const host = { platform: "linux", keys: [] };
let NewMenu;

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
      foreground: "#cdd6f4", dim: "#6c7086", selected: "#313244", border: "#45475a",
    }),
    spaces: () => [{ id: "space-1", active: true }],
    panes: () => [],
    knownAgents: async () => [],
    run: () => {},
    openOverlay: () => {},
    closeOverlay: () => {},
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