const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

function element() {
  const view = new Proxy({ items: [], attrs: {} }, {
    get(target, name) {
      if (name in target) return target[name];
      if (name === "when") return (cond, fn) => { if (cond) fn(view); return view; };
      return (...args) => {
        if (name === "child") target.items.push(args[0]);
        else if (name === "children") target.items.push(...args[0]);
        else target.attrs[name] = args[0];
        return view;
      };
    },
  });
  return view;
}

const nodes = (root) => (Array.isArray(root?.items) ? [root, ...root.items.flatMap(nodes)] : []);
const texts = (root) => nodes(root).flatMap((n) => n.items.filter((x) => typeof x === "string"));

const THEME = { accent: "accent", muted: "muted", foreground: "foreground" };

function makeTabs(tabs) {
  const space = { id: "sp1", active: true, tabs };
  const env = {
    View: class {},
    div: element,
    svg: element,
    image: element,
    h_flex: element,
    ScrollHandle: { new: () => ({ scroll_to_item() {} }) },
    spaces: () => [space],
    panes: () => [],
    run() {},
    openOverlay() {},
    theme: () => THEME,
    window: () => ({ platform: "linux" }),
    shared: () => undefined,
    layout: () => null,
    settings: () => ({ zoom: 1 }),
    localStorage: { getItem: () => null, setItem() {} },
  };
  const source = fs.readFileSync(path.join(__dirname, "../mods/company-tabs/main.js"), "utf8")
    .replace(/^import .*$/gm, "")
    .replace(/^export default /m, "return ");
  const Tabs = new Function(...Object.keys(env), source)(...Object.values(env));
  const view = new Tabs();
  view.init?.({}, { notify() {}, spawn() {}, timer: { every() {}, after() {} } });
  const bar = () => nodes(view.render({ notify() {} })).filter((n) => /^tab-id/.test(n.attrs.id ?? ""));
  return { space, bar };
}

const tab = (n, active = false) => ({ id: `id${n}`, name: `name${n}`, named: true, active });

test("each tab starts with its two-digit position", () => {
  const { bar } = makeTabs(Array.from({ length: 10 }, (_, i) => tab(i + 1, i === 1)));
  assert.deepEqual(bar().map(texts), Array.from({ length: 10 }, (_, i) => [String(i + 1).padStart(2, "0"), `name${i + 1}`]));
});

test("the active tab's number takes the accent color", () => {
  const { bar } = makeTabs([tab(1), tab(2, true)]);
  const color = (n, text) => nodes(n).find((x) => x.items.includes(text)).attrs.text_color;
  const [first, second] = bar();
  assert.equal(color(first, "01"), "muted");
  assert.equal(color(second, "02"), "accent");
});

test("numbers follow the order of the tabs, not the tab", () => {
  const { space, bar } = makeTabs([tab(1, true), tab(2), tab(3)]);
  bar();
  space.tabs = [tab(3), tab(1, true), tab(2)];
  assert.deepEqual(bar().map(texts), [["01", "name3"], ["02", "name1"], ["03", "name2"]]);
});
