const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const FILES = {
  "/home/test/.ssh/work": "Host work\n  HostName 10.0.0.9\n",
  "/home/test/.ssh/my hosts": "Host spaced\n",
};

let parseConfig;

test.before(async () => {
  const file = path.join(__dirname, "../mods/company-machine-add/main.js");
  const source = fs.readFileSync(file, "utf8").replace(
    /^import (\{.*?\}) from "(?:gpui-kit|gpui-base|herdr)";$/gm,
    "const $1 = globalThis.machineAddTestStubs;",
  );
  globalThis.machineAddTestStubs = {
    View: class {},
    home: () => "/home/test",
    readTextFile: async (name) => FILES[name] ?? null,
  };
  try {
    ({ parseConfig } = await import(
      "data:text/javascript;base64," + Buffer.from(`${source}\nexport { parseConfig };`).toString("base64")
    ));
  } finally {
    delete globalThis.machineAddTestStubs;
  }
});

const host = (alias, hostname = null, user = null, aliases = []) => ({ alias, aliases, hostname, user });

test("quotes and comments are read as ssh reads them", async () => {
  assert.deepEqual(await parseConfig(`
Host "quoted"
  HostName "1.2.3.4"
Host plain # note
  HostName 5.6.7.8 # prod
  User "deploy"
Host 'single' "with space" a#b
  User = root # admin
`), [
    host("quoted", "1.2.3.4"),
    host("plain", "5.6.7.8", "deploy"),
    host("single", null, "root", ["with space", "a#b"]),
  ]);
});

test("unquoted hosts, several names and patterns are read as before", async () => {
  assert.deepEqual(await parseConfig(`
# a comment
Host vps web *.example.com
  HostName=10.0.0.1
  User root
Host *
  User nobody
Match host other
  User nobody
Host last
`), [host("vps", "10.0.0.1", "root", ["web"]), host("last")]);
});

test("Include takes quoted paths and ends at a comment", async () => {
  assert.deepEqual(await parseConfig('Include work "my hosts" # more\n'), [host("work", "10.0.0.9"), host("spaced")]);
});
