const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { runInNewContext } = require("node:vm");

const file = path.join(__dirname, "../mods/company-menu/main.js");
const source = fs.readFileSync(file, "utf8")
  .replace(/^import .*$/gm, "")
  .replace("export default class", "class");

for (const [platform, expected] of [
  ["windows", "Win N"],
  ["linux", "Super N"],
  ["macos", "⌘N"],
]) {
  test(`${platform} shows win-n in the context menu as ${expected}`, () => {
    const shortcut = runInNewContext(`${source}\nshortcut`, {
      View: class {},
      window: () => ({ platform }),
      keys: () => [{ section: "global", action: "tab.new", keys: "win-n" }],
    });
    assert.equal(shortcut("tab.new"), expected);
  });
}

test("the Files menu copies plain paths from the displayed folder", () => {
  const files = fs.readFileSync(path.join(__dirname, "../mods/company-files/main.js"), "utf8")
    .replace(/^import .*$/gm, "")
    .replace("export default class", "class");
  let popup;
  const element = () => new Proxy({}, {
    get: (row, method, view) => method in row ? row[method] : (...args) => {
      if (method === "on_mouse_down") row[args[0]] = args[1];
      return view;
    },
  });
  const Files = runInNewContext(files + "\nFiles", {
    View: class {}, div: element, svg: element, h_flex: element,
    openOverlay: options => { popup = options; },
  });
  const Menu = runInNewContext(source + "\nMenu", {
    View: class {}, props: () => popup.props, closeOverlay() {},
  });
  const panel = new Files();
  panel.entries = new Map([
    ["", [{ name: "Café notes", dir: true }]],
    ["Café notes", [{ name: "Project plan.md", dir: false }]],
  ]);
  panel.folders = new Set(["Café notes"]);
  panel.marks = {};
  const copied = [];
  const cx = { stop_propagation() {}, write_to_clipboard: text => copied.push(text) };
  for (const root of ["/srv/My project/", "C:\\Work\\"]) {
    panel.root = root;
    for (const row of panel.rows("", 0, [], {})) {
      for (const choice of [0, 1]) {
        row.right({}, cx);
        assert.equal(popup.mod, "company-menu");
        new Menu().choose(choice, cx);
      }
    }
  }
  assert.deepEqual(copied, [
    "/srv/My project/Café notes", "Café notes",
    "/srv/My project/Café notes/Project plan.md", "Café notes/Project plan.md",
    "C:\\Work\\Café notes", "Café notes",
    "C:\\Work\\Café notes\\Project plan.md", "Café notes\\Project plan.md",
  ]);
});
