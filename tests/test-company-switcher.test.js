const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

function element() {
  const view = new Proxy({ items: [], attrs: {} }, {
    get(target, name) {
      if (name in target) return target[name];
      if (name === "when") {
        return (cond, fn) => {
          if (cond) fn(view);
          return view;
        };
      }
      return (value) => {
        if (name === "child") target.items.push(value);
        else if (name === "children") target.items.push(...value);
        else target.attrs[name] = value;
        return view;
      };
    },
  });
  return view;
}

function find(root, id) {
  if (!root || typeof root === "string") return undefined;
  if (root.attrs?.id === id) return root;
  for (const child of root.items ?? []) {
    const match = find(child, id);
    if (match) return match;
  }
}

const texts = (root) => {
  if (!root) return [];
  if (typeof root === "string") return [root];
  return (root.items ?? []).flatMap(texts);
};

const host = {};
let CompanySwitcher;

test.before(async () => {
  const file = path.join(__dirname, "../mods/company-switcher/main.js");
  const source = fs.readFileSync(file, "utf8").replace(
    /^import (\{.*?\}) from "(?:gpui-kit|gpui-base|herdr)";$/gm,
    "const $1 = globalThis.companySwitcherTestStubs;",
  );
  globalThis.companySwitcherTestStubs = {
    View: class {},
    div: element,
    svg: element,
    h_flex: element,
    v_flex: element,
    InputState: {
      new: () => ({
        on() {},
        focus() {},
        value: () => host.inputValue,
      }),
    },
    Input: { new: () => element() },
    spaces: () => host.spaces,
    agents: () => host.agents,
    run: (action, args) => host.runs.push({ action, args }),
    theme: () => ({}),
    props: () => host.props,
    closeOverlay: (overlay) => host.closed.push(overlay),
    nextCommand: () => new Promise(() => {}),
    window: () => ({ platform: host.platform }),
  };
  try {
    const mod = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
    CompanySwitcher = mod.default;
  } finally {
    delete globalThis.companySwitcherTestStubs;
  }
});

test.beforeEach(() => {
  Object.assign(host, {
    platform: "linux",
    inputValue: "",
    props: { overlay: "switcher-test" },
    spaces: [
      { id: "s1", name: "api", folder: "/work/api", active: true },
      { id: "s2", name: "web", folder: "/work/web", active: false },
      { id: "s3", name: "docs", folder: "/work/docs", active: false },
    ],
    agents: [],
    runs: [],
    closed: [],
  });
});

function openView() {
  const view = new CompanySwitcher();
  const cx = {
    focus_handle: () => ({ focus() {}, release() {} }),
    timer: { after() {} },
    spawn() {},
    notify() {},
    stop_propagation() {},
  };
  view.init({}, cx);
  return { view, render: () => view.render(cx), cx };
}

test("searching preserves original floor numbers and shortcut badges", () => {
  const { view, render } = openView();
  view.filter = "docs";
  const tree = render();
  const row = find(tree, "space-row-s3");
  assert.ok(row, "docs row should be rendered");
  const rowTexts = texts(row);
  assert.ok(rowTexts.includes("F3"), `expected F3, got ${JSON.stringify(rowTexts)}`);
  assert.ok(rowTexts.includes("ALT+3"), `expected ALT+3, got ${JSON.stringify(rowTexts)}`);
  assert.ok(!rowTexts.includes("F1"));
  assert.ok(!rowTexts.includes("ALT+1"));

  view.filter = "3";
  const byNum = texts(find(render(), "space-row-s3"));
  assert.ok(byNum.includes("F3"));
  assert.ok(byNum.includes("ALT+3"));
});

test("macOS shows CTRL+n while Linux and Windows show ALT+n", () => {
  const { view, render } = openView();

  host.platform = "macos";
  let rowTexts = texts(find(render(), "space-row-s2"));
  assert.ok(rowTexts.includes("CTRL+2"), `expected CTRL+2 on macOS, got ${JSON.stringify(rowTexts)}`);
  assert.ok(!rowTexts.includes("ALT+2"));

  host.platform = "windows";
  rowTexts = texts(find(render(), "space-row-s2"));
  assert.ok(rowTexts.includes("ALT+2"), `expected ALT+2 on windows, got ${JSON.stringify(rowTexts)}`);
  assert.ok(!rowTexts.includes("CTRL+2"));

  host.platform = "linux";
  rowTexts = texts(find(render(), "space-row-s2"));
  assert.ok(rowTexts.includes("ALT+2"), `expected ALT+2 on linux, got ${JSON.stringify(rowTexts)}`);
  assert.ok(!rowTexts.includes("CTRL+2"));
});

test("hides shortcut badge for floor 10 and above", () => {
  host.spaces = Array.from({ length: 11 }, (_, idx) => ({
    id: `s${idx + 1}`,
    name: `floor-${idx + 1}`,
    folder: `/work/floor-${idx + 1}`,
    active: idx === 0,
  }));
  const { render } = openView();
  const tree = render();

  const row9 = texts(find(tree, "space-row-s9"));
  assert.ok(row9.includes("F9"));
  assert.ok(row9.includes("ALT+9"));

  const row10 = texts(find(tree, "space-row-s10"));
  assert.ok(row10.includes("F10"));
  assert.ok(!row10.some((t) => t.startsWith("ALT+") || t.startsWith("CTRL+")));

  const row11 = texts(find(tree, "space-row-s11"));
  assert.ok(row11.includes("F11"));
  assert.ok(!row11.some((t) => t.startsWith("ALT+") || t.startsWith("CTRL+")));
});

test("selection, Enter, and click still target the filtered row", () => {
  const { view, render, cx } = openView();
  view.filter = "docs";
  view.selected = 0;

  const tree = render();
  const row = find(tree, "space-row-s3");
  assert.ok(texts(row).includes("▶"), "first filtered row should be highlighted");

  row.attrs.on_click();
  assert.deepEqual(host.runs, [{ action: "space.select", args: { id: "s3" } }]);
  assert.deepEqual(host.closed, ["switcher-test"]);

  host.runs = [];
  host.closed = [];
  view.switchCurrent(cx);
  assert.deepEqual(host.runs, [{ action: "space.select", args: { id: "s3" } }]);
  assert.deepEqual(host.closed, ["switcher-test"]);
});
