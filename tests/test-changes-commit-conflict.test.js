// Runs the real Changes.commit() from mods/company-changes/main.js against a real Git
// repository. A merge that stopped on a conflict must not be staged or committed, and
// once the conflict is resolved and staged, Commit must finish the merge.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const modFile = path.join(__dirname, "..", "mods", "company-changes", "main.js");

const env = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
};

function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, env, encoding: "utf8" });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function must(cwd, ...args) {
  const r = git(cwd, ...args);
  assert.equal(r.code, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

// Stubs for the herdr, gpui-kit and gpui-base imports, so the mod loads under Node.
const host = {};
globalThis.changesCommitConflictStubs = {
  View: class {},
  div: () => ({}), h_flex: () => ({}), v_flex: () => ({}), v_virtual_list: () => ({}), Scrollbar: () => ({}),
  Input: { new: () => ({}) }, InputState: { new: () => ({}) },
  spaces: () => [{ active: true, folder: host.repo, machine: null }],
  panes: () => [],
  focused: () => ({ pane: null, cwd: host.repo, terminal: null }),
  exec: async (bin, args, opts) => git(opts.cwd, ...args),
  readTextFile: async () => null, watchFolder: () => ({}),
  theme: () => ({}), settings: () => ({}), window: () => ({ active: true }), props: () => ({}),
};

let Changes;
async function loadMod() {
  const source = fs.readFileSync(modFile, "utf8").replace(
    /^import (\{.*?\}) from "(?:gpui-kit|gpui-base|herdr)";$/gm,
    "const $1 = globalThis.changesCommitConflictStubs;",
  );
  try {
    const mod = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
    Changes = mod.default;
  } finally {
    delete globalThis.changesCommitConflictStubs;
  }
}

// Calls the real commit(). Returns once its spawned task has finished.
async function pressCommit(view, message) {
  view.message = message;
  let task;
  const cx = { notify() {}, spawn(fn) { task = fn(cx); return task; } };
  view.commit(cx);
  await task;
}

function makeView(repo) {
  const view = Object.create(Changes.prototype);
  Object.assign(view, {
    message: "", root: repo, on: null, busy: false, loading: false, note: null,
    input: { set_value() {} }, refresh() {},
  });
  view.context = { key: JSON.stringify({ cwd: repo, on: null }) };
  return view;
}

const headOf = repo => must(repo, "rev-parse", "HEAD");

async function main() {
  await loadMod();
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pixelhq-changes-"));
  host.repo = repo;
  try {
    must(repo, "init", "-q");
    must(repo, "symbolic-ref", "HEAD", "refs/heads/main");
    fs.writeFileSync(path.join(repo, "f"), "base\n");
    must(repo, "add", "f");
    must(repo, "commit", "-q", "-m", "base");

    // A merge that stops on a conflict in f.
    must(repo, "checkout", "-q", "-b", "side");
    fs.writeFileSync(path.join(repo, "f"), "side\n");
    must(repo, "commit", "-q", "-am", "side");
    must(repo, "checkout", "-q", "main");
    fs.writeFileSync(path.join(repo, "f"), "main\n");
    must(repo, "commit", "-q", "-am", "main");
    assert.notEqual(git(repo, "merge", "--no-edit", "side").code, 0, "merge should stop on a conflict");
    assert.equal(must(repo, "diff", "--name-only", "--diff-filter=U"), "f");

    const before = headOf(repo);
    const view = makeView(repo);
    await pressCommit(view, "merge side");

    assert.equal(headOf(repo), before, "Commit must not create a commit while f is in conflict");
    assert.ok(fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")), "the merge must still be in progress");
    assert.equal(view.note, "Resolve the conflict in f first", "the message must name the conflicted file");
    assert.equal(view.message, "merge side", "the commit message must be kept for the retry");
    console.log("PASS: Commit is blocked while f is in conflict and says why");

    // Resolve the conflict, stage it, and Commit must finish the merge.
    fs.writeFileSync(path.join(repo, "f"), "resolved\n");
    must(repo, "add", "f");
    view.note = null;
    await pressCommit(view, "merge side");

    assert.equal(git(repo, "rev-parse", "--verify", "-q", "HEAD^2").code, 0, "the merge commit must have two parents");
    assert.ok(!fs.existsSync(path.join(repo, ".git", "MERGE_HEAD")), "the merge must be finished");
    assert.equal(view.note, null, "no error after a resolved conflict");
    console.log("PASS: after the conflict is resolved and staged, Commit finishes the merge");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
}

main().then(() => console.log("=== test-changes-commit-conflict passed ==="));
