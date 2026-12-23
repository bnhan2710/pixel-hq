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

function texts(root) {
  return root.items.flatMap(child => typeof child === "string" ? [child] : texts(child));
}

let MachineAdd;

test.before(async () => {
  const file = path.join(__dirname, "../mods/company-machine-add/main.js");
  const source = fs.readFileSync(file, "utf8").replace(
    /^import (\{.*?\}) from "(?:gpui-kit|gpui-base|herdr)";$/gm,
    "const $1 = globalThis.machineAddTestStubs;",
  );
  globalThis.machineAddTestStubs = {
    View: class {},
    div: element, svg: element, h_flex: element, v_flex: element, TextView: element,
    Input: { new: element },
    InputState: { new: () => ({ on() {}, focus() {}, value: () => "", set_value() {} }) },
    theme: () => ({ foreground: "#cdd6f4", muted: "#a6adc8", dim: "#6c7086", solid_foreground: "#11111b" }),
    hc: async () => null,
    exec: async () => null,
    home: () => "/home/test",
    readTextFile: async () => null,
    props: () => ({}),
    closeOverlay: () => {},
  };
  try {
    ({ default: MachineAdd } = await import(
      "data:text/javascript;base64," + Buffer.from(source).toString("base64")
    ));
  } finally {
    delete globalThis.machineAddTestStubs;
  }
});

// Renders the dialog's state without any real ssh or herdr calls.
function render({ hosts, added = [] }) {
  const view = new MachineAdd();
  view.hosts = hosts;
  view.added = added;
  view.state = {};
  view.pending = new Set();
  view.typed = "";
  view.inputFocused = false;
  view.macs = {};
  view.input = { value: () => "" };
  view.handle = {};
  return texts(view.render());
}

const SOME = [{ alias: "vps", aliases: [], hostname: "10.0.0.1", user: "root" }];
const HEADING_NONE = "Your ssh config lists no hosts";
const HEADING_SSH = "From your ssh config";

test("while loading, the heading is the normal one, not 'no hosts'", () => {
  const out = render({ hosts: null });
  assert.ok(out.includes("Reading ~/.ssh/config…"));
  assert.notEqual(out.includes(HEADING_NONE), true, `heading while loading: ${JSON.stringify(out)}`);
  assert.ok(out.includes(HEADING_SSH));
});

test("with an empty config, the heading says there are no hosts", () => {
  const out = render({ hosts: [] });
  assert.ok(out.includes(HEADING_NONE));
});

test("with hosts, the heading is the normal one", () => {
  const out = render({ hosts: SOME });
  assert.ok(out.includes(HEADING_SSH));
  assert.ok(!out.includes(HEADING_NONE));
});

test("when every host is already added, a line says so", () => {
  const out = render({ hosts: SOME, added: [{ target: "root@10.0.0.1", name: "vps" }] });
  assert.ok(out.includes(HEADING_SSH));
  assert.ok(out.includes("All hosts from your ssh config are added"));
});
