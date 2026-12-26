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

const host = {};
let CompanyPane;

test.before(async () => {
  const file = path.join(__dirname, "../mods/company-pane/main.js");
  const source = fs.readFileSync(file, "utf8").replace(
    /^import (\{.*?\}) from "(?:gpui-kit|gpui-base|herdr|\.\/duck\.js)";/gm,
    "const $1 = globalThis.companyPaneTestStubs;",
  );
  globalThis.companyPaneTestStubs = {
    View: class {},
    div: element,
    svg: element,
    image: element,
    h_flex: element,
    InputState: {
      new: () => ({
        on() {},
        focus() {},
        set_value(value) { host.inputValue = value; },
        value: () => host.inputValue,
      }),
    },
    Input: { new: () => element() },
    panes: () => [{ pane: "p1", program: { key: "codex", name: "codex", agent: true } }],
    props: () => ({ pane: "p1" }),
    theme: () => ({}),
    layout: () => ({}),
    home: () => "/home/me",
    appHome: () => "/home/me/.config/herdr-app",
    shared: (key) => host.shared[key],
    setShared: (key, value) => { host.shared[key] = value; },
    readTextFile: async () => null,
    writeTextFile: async () => {},
    agentOf: () => null,
    duckMood: element,
    duckWidth: () => 30,
    mood: () => "content",
    run() {},
  };
  try {
    const mod = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
    CompanyPane = mod.default;
  } finally {
    delete globalThis.companyPaneTestStubs;
  }
});

function openView() {
  host.inputValue = "";
  host.shared = { "pixel-hq.names": { p1: { name: "Ada", role: "Lead" } } };
  const cx = { timer: { every() {}, after() {} }, spawn() {}, notify() {} };
  const view = new CompanyPane();
  view.init({}, cx);
  return { view, cx, render: () => view.render(cx) };
}

function press(node, key) {
  const event = { stopped: false };
  node.attrs.on_key_down?.({ key }, { stop_propagation() { event.stopped = true; }, notify() {} });
  return event;
}

for (const [field, id] of [["name", "pe-p1-name"], ["role", "pe-p1-role"]]) {
  test(`Esc cancels editing the ${field} and keeps the old value`, () => {
    const { view, cx, render } = openView();
    view.start(field, "p1", "old", cx);
    host.inputValue = "typed but not saved";

    const event = press(find(render(), id), "escape");

    assert.equal(view.editing, null);
    assert.equal(event.stopped, true, "Esc must not reach the terminal");
    assert.equal(find(render(), id), undefined);
    assert.deepEqual(host.shared["pixel-hq.names"], { p1: { name: "Ada", role: "Lead" } });
  });
}

test("other keys leave the field open, Enter saves and an empty value restores the default", () => {
  const { view, cx, render } = openView();
  view.start("name", "p1", "Ada", cx);
  const event = press(find(render(), "pe-p1-name"), "a");
  assert.equal(event.stopped, false);
  assert.ok(view.editing);

  host.inputValue = "";
  view.commit(cx);
  assert.deepEqual(host.shared["pixel-hq.names"], { p1: { role: "Lead" } });
});
