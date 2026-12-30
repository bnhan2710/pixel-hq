import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { clashes, hire, snapshot } from "../mods/company-agents/crew.js";

const desks = (...cwds) => cwds.map((cwd, i) => ({ address: `t${i + 1}`, cwd }));
const ok = (stdout) => ({ code: 0, stdout });
const gitCall = (cwd, ...args) => ["git", args, { cwd, timeout: 8000 }];
const probe = (cwd) => gitCall(cwd, "rev-parse", "--show-toplevel", "--path-format=absolute", "--git-common-dir");
const heads = (common) => gitCall(common, "worktree", "list", "--porcelain");
const status = (cwd) => gitCall(cwd, "--no-optional-locks", "status", "--porcelain=v1", "-z");

async function scan(items, git) {
  const calls = [];
  const snap = await snapshot((bin, args, opts) => {
    calls.push([bin, args, opts]);
    return Promise.resolve(git(opts.cwd, args));
  }, items);
  return { calls, snap };
}

test("separate repos need one probe per cwd and no status", async () => {
  const { calls, snap } = await scan(desks("/repo-a", "/repo-b"), (cwd) => ok(`${cwd}\n${cwd}/.git\n`));
  assert.deepEqual(calls, [probe("/repo-a"), probe("/repo-b")]);
  for (const desk of snap.values()) assert.deepEqual(desk.files, new Set());
  assert.deepEqual(clashes(snap, () => true), new Map());
});

test("two subfolders share one status and independent file sets", async () => {
  const { calls, snap } = await scan(desks("/repo/a", "/repo/b"), (_, args) =>
    ok(args[0] === "rev-parse" ? "/repo\r\n/repo/.git\r\n" : ' M a file.js\0R  new.js\0old.js\0C  copy.js\0source.js\0'));
  assert.deepEqual(calls, [probe("/repo/a"), probe("/repo/b"), status("/repo")]);
  const files = ["a file.js", "new.js", "copy.js"];
  assert.deepEqual(clashes(snap, () => true).get("t1"), { kind: "folder", others: ["t2"], files });
  snap.get("t1").files.clear();
  assert.deepEqual(snap.get("t2").files, new Set(files));
});

test("two worktrees check status separately and flag only overlapping files", async () => {
  const { calls, snap } = await scan(desks("/repo", "/repo-wt"), (cwd, args) =>
    ok(args[0] === "rev-parse" ? `${cwd}\n/repo/.git\n` : ` M shared.js\0?? ${cwd.slice(1)}.js\0`));
  assert.deepEqual(calls, [probe("/repo"), probe("/repo-wt"), status("/repo"), status("/repo-wt"), heads("/repo/.git")]);
  assert.deepEqual(clashes(snap, () => false).get("t1"), { kind: "file", others: ["t2"], files: ["shared.js"] });
});

test("Git without --no-optional-locks retries status once per worktree", async () => {
  const { calls, snap } = await scan(desks("/repo", "/repo-wt"), (cwd, args) => {
    if (args[0] === "rev-parse") return ok(cwd + "\n/repo/.git\n");
    if (args[0] === "--no-optional-locks") return { code: 129, stderr: "unknown option: --no-optional-locks" };
    return ok(" M shared.js\0");
  });
  for (const cwd of ["/repo", "/repo-wt"]) {
    assert.deepEqual(calls.filter(([, , opts]) => opts.cwd === cwd), [
      probe(cwd), status(cwd), gitCall(cwd, "status", "--porcelain=v1", "-z"),
    ]);
  }
  assert.deepEqual(clashes(snap, () => true).get("t1"), { kind: "file", others: ["t2"], files: ["shared.js"] });
});

test("other status failures stay local and never trigger a retry", async () => {
  for (const fail of [
    () => ({ code: 128, stderr: "failed with --no-optional-locks", stdout: " M ignored.js\0" }),
    () => ({ code: 129, stderr: "unknown option: --porcelain" }),
    () => Promise.reject(new Error("timeout")),
    () => { throw new Error("spawn failed"); },
  ]) {
    const { calls, snap } = await scan(desks("/bad", "/bad", "/repo", "/repo-wt"), (cwd, args) => {
      if (args[0] === "rev-parse") return ok(cwd + "\n" + (cwd === "/bad" ? "/bad" : "/repo") + "/.git\n");
      return cwd === "/bad" ? fail() : ok(" M shared.js\0");
    });
    assert.deepEqual(calls.filter(([, args]) => args.includes("status")), [
      status("/bad"), status("/repo"), status("/repo-wt"),
    ]);
    assert.deepEqual(snap.get("t1").files, new Set());
    assert.deepEqual(clashes(snap, () => false).get("t3"), { kind: "file", others: ["t4"], files: ["shared.js"] });
  }
});

test("only the last cwd for each address counts, even when two desks have the same cwd", async () => {
  const repo = (cwd, args) => ok(args[0] === "rev-parse" ? `${cwd}\n${cwd}/.git\n` : "");
  const [desk] = desks("/repo");
  const single = await scan([{ ...desk, cwd: "/old" }, desk, desk], repo);
  assert.deepEqual(single.calls, [probe("/repo")]);
  assert.equal(single.snap.size, 1);
  assert.equal(single.snap.get("t1").cwd, "/repo");
  const pair = await scan(desks("/repo", "/repo"), repo);
  assert.deepEqual(pair.calls, [probe("/repo"), status("/repo")]);
});

test("non-repos, failed execs and malformed output do not trigger a second probe", async () => {
  for (const git of [
    () => ({ code: 128, stderr: "fatal: not a git repository" }),
    () => ({ code: 128, stderr: "fatal: kein Git-Repository" }),
    () => Promise.reject(new Error("git unavailable")),
    () => { throw new Error("git unavailable"); },
    () => ok("/repo\n"),
    () => ok("/repo\n--git-common-dir\n"),
  ]) {
    const { calls, snap } = await scan(desks("/outside"), git);
    assert.deepEqual(calls, [probe("/outside")]);
    assert.deepEqual(snap.get("t1"), { cwd: "/outside", top: null, common: null, files: new Set() });
  }
});

test("older Git resolves the main repo's relative common dir from its root", async () => {
  for (const failure of [
    { code: 128, stderr: "unknown option --path-format" },
    { code: 128, stdout: "/repo\n" },
    ok("/repo\n--path-format=absolute\n.git\n"),
  ]) {
    const { calls, snap } = await scan(desks("/repo/sub", "/repo-wt"), (cwd, args) => {
      if (args[0] !== "rev-parse") return ok(" M shared.js\0");
      if (args.includes("--path-format=absolute")) return failure;
      if (args[1] === "--show-toplevel") return ok(cwd === "/repo/sub" ? "/repo\n" : "/repo-wt\n");
      return ok(cwd === "/repo" ? ".git\n" : "/repo/.git\n");
    });
    for (const [cwd, top] of [["/repo/sub", "/repo"], ["/repo-wt", "/repo-wt"]]) {
      assert.deepEqual(calls.filter(([, , opts]) => opts.cwd === cwd || opts.cwd === top), [
        probe(cwd), gitCall(cwd, "rev-parse", "--show-toplevel"),
        gitCall(top, "rev-parse", "--git-common-dir"), status(top),
      ]);
    }
    assert.equal(snap.get("t1").common, "/repo/.git");
    assert.equal(clashes(snap, () => true).get("t1").kind, "file");
  }
});

test("separate probes preserve path characters and use the worktree's separators", async () => {
  for (const [top, common, expected] of [
    ["/repo ", ".git", "/repo /.git"],
    ["/repo\\", "./.git", "/repo\\/.git"],
    ["/repo", "\\dir ", "/repo/\\dir "],
    ["/re\npo", "/re\npo/.git", "/re\npo/.git"],
    ["C:\\repo", ".git", "C:\\repo\\.git"],
    ["C:/repo", ".\\meta\\git", "C:/repo/meta/git"],
    ["\\\\server\\repo", "./meta/git", "\\\\server\\repo\\meta\\git"],
    ["C:\\linked", "\\\\server\\repo\\.git", "\\\\server\\repo\\.git"],
  ]) {
    const { calls, snap } = await scan(desks(top), (_, args) => {
      if (args.includes("--path-format=absolute")) {
        if (top.includes("\n")) return ok(top + "\n" + common + "\n");
        return { code: 128, stderr: "unknown option --path-format" };
      }
      return ok((args[1] === "--show-toplevel" ? top : common) + "\r\n");
    });
    assert.deepEqual(calls, [
      probe(top), gitCall(top, "rev-parse", "--show-toplevel"), gitCall(top, "rev-parse", "--git-common-dir"),
    ]);
    assert.deepEqual(snap.get("t1"), { cwd: top, top, common: expected, files: new Set() });
  }
});

test("real Git reports Unicode edits and only the new name for a rename", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pixel-hq-crew-"));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    env.HOME = env.XDG_CONFIG_HOME = tmp;
    const options = { env, encoding: "utf8", timeout: 8000 };
    const git = (cwd, ...args) => execFileSync("git", args, { ...options, cwd });
    const run = (cwd, args) => {
      const { status: code, stdout, stderr } = spawnSync("git", args, { ...options, cwd });
      return { code, stdout, stderr };
    };
    const root = fs.realpathSync(tmp).split(path.sep).join("/");
    const main = `${root}/main`, linked = `${root}/linked`, solo = `${root}/solo`;
    git(root, "init", "-q", main);
    git(root, "init", "-q", solo);
    // Older Git needs a commit for worktree add. Link an unborn branch and let Git verify it.
    const admin = `${main}/.git/worktrees/linked`;
    fs.mkdirSync(admin, { recursive: true });
    fs.mkdirSync(linked);
    fs.writeFileSync(`${linked}/.git`, `gitdir: ${admin}\n`);
    fs.writeFileSync(`${admin}/HEAD`, "ref: refs/heads/other\n");
    fs.writeFileSync(`${admin}/commondir`, "../..\n");
    fs.writeFileSync(`${admin}/gitdir`, `${linked}/.git\n`);
    assert.ok(git(main, "worktree", "list", "--porcelain").split(/\r?\n/).includes(`worktree ${linked}`));
    const oldName = "old name.md", newName = "new name.md", accented = "báo cáo.md";
    fs.writeFileSync(path.join(main, oldName), "rename content\n");
    git(main, "add", oldName);
    git(main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "Add rename source");
    git(main, "mv", oldName, newName);
    fs.writeFileSync(path.join(linked, newName), "shared destination\n");
    fs.writeFileSync(path.join(linked, oldName), "should not clash\n");
    for (const cwd of [main, linked]) fs.writeFileSync(path.join(cwd, accented), "shared Unicode name\n");
    for (const cwd of [main, linked, solo]) {
      const file = path.join(cwd, "shared.js");
      fs.writeFileSync(file, "initial\n");
      git(cwd, "add", "shared.js");
      fs.writeFileSync(file, `edited in ${path.basename(cwd)}\n`);
    }

    const lone = await scan(desks(solo), run);
    assert.equal(lone.snap.get("t1").top, solo);
    assert.equal(lone.calls.some(([, args]) => args.includes("status")), false);
    const pair = await scan(desks(main, linked), run);
    assert.deepEqual(pair.calls.filter(([, args]) => args[0] === "--no-optional-locks"), [status(main), status(linked)]);
    const expected = [accented, newName, "shared.js"];
    assert.deepEqual([...pair.snap.get("t1").files].sort(), expected);
    const clash = clashes(pair.snap, () => true).get("t1");
    assert.equal(clash.kind, "file");
    assert.deepEqual(clash.others, ["t2"]);
    assert.deepEqual([...clash.files].sort(), expected);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("real Git keeps the clash after commits, until one branch has the other's work", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pixel-hq-crew-"));
  try {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
    env.HOME = env.XDG_CONFIG_HOME = tmp;
    for (const who of ["AUTHOR", "COMMITTER"]) { env[`GIT_${who}_NAME`] = "Fixture"; env[`GIT_${who}_EMAIL`] = "fixture@example.invalid"; }
    const run = (cwd, args) => {
      const { status: code, stdout, stderr } = spawnSync("git", args, { env, encoding: "utf8", timeout: 8000, cwd });
      return { code, stdout, stderr };
    };
    const git = (cwd, ...args) => { const r = run(cwd, args); assert.equal(r.code, 0, r.stderr); return r.stdout; };
    const write = (cwd, file, text) => fs.writeFileSync(path.join(cwd, file), text);
    const commit = (cwd, file, text) => { write(cwd, file, text); git(cwd, "add", "."); git(cwd, "commit", "-qm", file); };
    const root = fs.realpathSync(tmp).split(path.sep).join("/");
    const [main, a, b, orphan] = ["main", "a", "b", "orphan"].map((name) => `${root}/${name}`);
    git(root, "init", "-q", main);
    commit(main, "app.js", "1\n");
    git(main, "worktree", "add", "-q", "-b", "a", a);
    git(main, "worktree", "add", "-q", "-b", "b", b);
    const check = async (...cwds) => {
      const { calls, snap } = await scan(desks(...cwds), run);
      return { files: clashes(snap, () => false).get("t1")?.files ?? [], asked: calls.filter(([, args]) => ["merge-base", "diff"].includes(args[0])).length };
    };

    write(a, "app.js", "a\n");
    write(b, "app.js", "b\n");
    assert.deepEqual(await check(a, b), { files: ["app.js"], asked: 0 }, "nobody has committed");
    commit(a, "app.js", "a\n");
    assert.deepEqual((await check(a, b)).files, ["app.js"], "one has committed");
    commit(b, "app.js", "b\n");
    assert.deepEqual((await check(a, b)).files, ["app.js"], "both have committed");
    assert.deepEqual(await check(a, b), { files: ["app.js"], asked: 0 }, "nothing moved, so nothing is asked again");
    assert.deepEqual(await check(b, a), { files: ["app.js"], asked: 0 }, "the order of the desks doesn't matter");

    assert.notEqual(run(a, ["merge", "-q", "b"]).code, 0);
    commit(a, "app.js", "a and b\n");
    assert.deepEqual((await check(a, b)).files, [], "one has merged the other");

    // Both branches get the same commit from main, then change different files.
    commit(main, "shared.js", "1\n");
    for (const cwd of [a, b]) git(cwd, "reset", "-q", "--hard", git(main, "rev-parse", "HEAD").trim());
    commit(a, "only a.js", "a\n");
    commit(b, "only b.js", "b\n");
    assert.deepEqual((await check(a, b)).files, [], "shared commits are nobody's change");

    git(main, "worktree", "add", "-q", "--detach", orphan);
    git(orphan, "checkout", "-q", "--orphan", "orphan");
    assert.deepEqual((await check(a, orphan)).files, [], "a branch without commits");
    commit(orphan, "only a.js", "other\n");
    assert.deepEqual(await check(a, orphan), { files: [], asked: 1 }, "no common history");
    assert.deepEqual(await check(a, orphan), { files: [], asked: 0 }, "and that is remembered too");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("a failed history lookup is tried again on the next scan", async () => {
  let fail = true;
  const git = (cwd, args) => {
    if (args[0] === "rev-parse") return ok(`${cwd}\n/repo/.git\n`);
    if (args[0] === "worktree") return ok("worktree /repo\nHEAD c1\n\nworktree /repo-wt\nHEAD c2\n");
    if (args[0] === "merge-base") return fail ? { code: 128, stderr: "fatal" } : ok("c0\n");
    return ok(args[0] === "diff" ? "shared.js\0" : "");
  };
  assert.equal(clashes((await scan(desks("/repo", "/repo-wt"), git)).snap, () => false).size, 0);
  fail = false;
  assert.deepEqual(clashes((await scan(desks("/repo", "/repo-wt"), git)).snap, () => false).get("t1").files, ["shared.js"]);
});

test("a machine that answers nothing rejects, so its last good scan survives", async () => {
  const items = [
    { address: "v1", cwd: "/srv/a", machine: "vps" },
    { address: "v2", cwd: "/srv/b", machine: "vps" },
  ];
  const offline = () => Promise.reject(new Error("ssh: connect timed out"));
  await assert.rejects(snapshot(offline, items), /connect timed out/);

  // One desk still answering is a partial scan, not an offline machine.
  const part = await snapshot((bin, args, opts) => opts.cwd === "/srv/a"
    ? Promise.reject(new Error("ssh: connect timed out"))
    : Promise.resolve(ok("/srv/b\n/srv/b/.git\n")), items);
  assert.equal(part.get("v1").top, null);
  assert.equal(part.get("v2").top, "/srv/b");
});

test("one machine's scan keeps another machine's Git answers", async () => {
  const gitFor = (repo, heads, base, file) => (cwd, args) => {
    if (args[0] === "rev-parse") return ok(`${cwd}\n${repo}/.git\n`);
    if (args[0] === "worktree") return ok(`worktree ${repo}\nHEAD ${heads[0]}\n\nworktree ${repo}-wt\nHEAD ${heads[1]}\n`);
    if (args[0] === "merge-base") return ok(`${base}\n`);
    if (args[0] === "diff") return ok(`${file}\0`);
    return ok("");
  };
  // The two machines hold repos with the same commit names and different history.
  const local = gitFor("/repo", ["m1", "m2"], "m0", "shared.js");
  const remote = gitFor("/srv", ["m1", "m2"], "n0", "app.js");
  const asked = [];
  const exec = async (bin, args, opts) => {
    if (["merge-base", "diff"].includes(args[0])) asked.push(opts.on ?? null);
    return Promise.resolve((opts.on ? remote : local)(opts.cwd, args));
  };
  const here = desks("/repo", "/repo-wt");
  const there = [{ address: "v1", cwd: "/srv", machine: "vps" }, { address: "v2", cwd: "/srv-wt", machine: "vps" }];

  assert.deepEqual([...clashes(await snapshot(exec, here), () => false).get("t1").files], ["shared.js"]);
  assert.equal(asked.length, 3);
  const far = await snapshot(exec, there);
  assert.deepEqual([...clashes(far, () => false).get("v1").files], ["app.js"], "no borrowed base from the other machine");
  assert.equal(asked.length, 6);

  asked.length = 0;
  const again = await snapshot(exec, here);
  assert.deepEqual(asked, [], "the remote scan kept the local answers");
  assert.deepEqual([...clashes(again, () => false).get("t1").files], ["shared.js"]);
});

test('a machine whose ssh exits 255 counts as offline, not as a folder without Git', async () => {
  const items = [
    { address: "v1", cwd: "/srv/a", machine: "vps" },
    { address: "v2", cwd: "/srv/b", machine: "vps" },
  ];
  // ssh reports an unreachable host by exiting 255 with the reason on stderr, and git never runs.
  const sshDown = () => Promise.resolve({ code: 255, stdout: "", stderr: "ssh: connect to host vps port 22: Connection timed out\n" });
  await assert.rejects(snapshot(sshDown, items), /ssh: connect to host vps/);
});

test('the Git cache follows the commits in play instead of growing with every commit', async () => {
  const repo = "/srv/cache", wt = "/srv/cache-wt";
  let heads = ["q1", "q2"];
  const asked = [];
  const exec = async (bin, args, opts) => {
    if (args[0] === "rev-parse") return ok(`${opts.cwd}\n${repo}/.git\n`);
    if (args[0] === "worktree") return ok(`worktree ${repo}\nHEAD ${heads[0]}\n\nworktree ${wt}\nHEAD ${heads[1]}\n`);
    if (args[0] === "merge-base") { asked.push(args.slice(1).join(" ")); return ok("base\n"); }
    if (args[0] === "diff") return ok("a.js\0");
    return ok("");
  };
  const items = [{ address: "v1", cwd: repo, machine: "vps" }, { address: "v2", cwd: wt, machine: "vps" }];
  await snapshot(exec, items);
  assert.ok(asked.length > 0, "the first scan asks Git");

  asked.length = 0;
  await snapshot(exec, items);
  assert.deepEqual(asked, [], "a second scan of the same commits answers from the cache");

  heads = ["q3", "q4"];
  await snapshot(exec, items);
  asked.length = 0;
  heads = ["q1", "q2"];
  await snapshot(exec, items);
  assert.ok(asked.length > 0, "the commits the scan stopped using are asked again, so the cache did not keep them");
});

// A repo at /srv/app without the ticket's branch; every other folder is outside Git.

test("a remote machine's desks are scanned on that machine", async () => {
  const { calls, snap } = await scan(
    [{ address: "t1", cwd: "/repo", machine: "vps" }, { address: "t2", cwd: "/repo-wt", machine: "vps" }],
    (cwd, args) => ok(args[0] === "rev-parse" ? `${cwd}\n/repo/.git\n` : " M shared.js\0"),
  );
  for (const [, , opts] of calls) assert.equal(opts.on, "vps");
  assert.equal(snap.get("t1").machine, "vps");
  assert.deepEqual(clashes(snap, () => false).get("t1"), { kind: "file", others: ["t2"], files: ["shared.js"] });
});

test("the same path on two machines is two folders, never a clash", async () => {
  const { calls, snap } = await scan(
    [{ address: "t1", cwd: "/repo", machine: "vps" }, { address: "t2", cwd: "/repo" }],
    (cwd, args) => ok(args[0] === "rev-parse" ? `${cwd}\n/repo/.git\n` : " M shared.js\0"),
  );
  assert.equal(clashes(snap, () => true).size, 0);
  assert.equal(calls.filter(([, , opts]) => opts.on === "vps").length, 1);
  assert.equal(calls.filter(([, , opts]) => !opts.on).length, 1);
});

// A repo at /srv/app without the ticket's branch; every other folder is outside Git.
const hireGit = (bin, args, { cwd }) => {
  if (bin === "sh") return ok("app\n");
  if (cwd !== "/srv/app" || args.includes("--verify")) return { code: 128, stdout: "", stderr: "" };
  return ok(args.includes("--show-toplevel") ? "/srv/app\n" : "");
};

test("hiring runs every command on the space's machine", async () => {
  for (const machine of ["vps", null, undefined]) {
    const calls = [];
    const exec = async (bin, args, opts) => { calls.push([bin, args, opts]); return hireGit(bin, args, opts); };
    const hired = await hire(exec, { ticket: "fix/1", repo: "/srv/app", machine });
    assert.deepEqual(hired, { path: "/srv/.worktrees/app-fix-1", branch: "fix/1", reused: false });
    assert.deepEqual(calls.map(([bin, args]) => [bin, args[0], args[1]]), [
      ["git", "rev-parse", "--show-toplevel"],
      ["git", "worktree", "list"],
      ["git", "rev-parse", "--verify"],
      ["git", "worktree", "add"],
    ]);
    await assert.rejects(hire(exec, { ticket: "fix/1", repo: "/srv", machine }), /Repos inside it: app/);
    assert.equal(calls.at(-1)[0], "sh");
    for (const [, , opts] of calls) {
      assert.equal(opts.on, machine ?? undefined);
      assert.ok(opts.cwd && opts.timeout);
    }
  }
});

function hireForm(host) {
  const source = fs.readFileSync(new URL("../mods/company-agents/hire.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replaceAll("export ", "");
  const names = ["panes", "spaces", "run", "exec", "hire", "knownAgents"];
  const { openHire, doHire } = new Function(...names, `${source}\nreturn { openHire, doHire };`)(...names.map(name => host[name]));
  const input = () => ({ text: "", value() { return this.text; }, set_value(v) { this.text = v; } });
  const self = { hiring: { open: false, program: "claude" }, repoInput: input(), ticketInput: input() }, cx = { notify() {} };
  return { self, open: () => openHire(self, cx), submit: () => doHire(self, cx) };
}
const settled = () => new Promise(resolve => setImmediate(resolve));

test("the hire form keeps the space it was opened in", async () => {
  for (const [from, to] of [["vps/s1", "s2"], ["s2", "vps/s1"]]) {
    const all = [{ id: "vps/s1", machine: "vps", folder: "/srv/app" }, { id: "s2", machine: null, folder: "/srv/app" }];
    const show = (id) => { for (const s of all) s.active = s.id === id; };
    const calls = [], tabs = [];
    const exec = async (bin, args, opts) => { calls.push(opts.on ?? null); return hireGit(bin, args, opts); };
    const { self, open, submit } = hireForm({
      panes: () => [], spaces: () => all.map((s) => ({ ...s })), run: (name, args) => tabs.push([name, args]), exec, hire,
      knownAgents: async () => [{ key: "claude", installed: true, run: ["claude"] }],
    });

    show(from);
    open();
    await settled();
    self.ticketInput.set_value("fix-1");
    show(to);
    await submit();

    assert.equal(self.hiring.error, "");
    assert.deepEqual(new Set(calls), new Set([from === "s2" ? null : "vps"]));
    assert.deepEqual(tabs, [["tab.new", { name: "fix-1", folder: "/srv/.worktrees/app-fix-1", argv: ["claude"], space: from }]]);
  }
});

test("the hire form offers the agents installed on the space's machine", async () => {
  const agent = (key, installed = true) => ({ key, installed, run: [key, "--start"] });
  const space = { id: "s1", active: true, machine: "vps", folder: "/srv/app" }, asked = [], hired = [], tabs = [];
  let answer;
  const { self, open, submit } = hireForm({
    panes: () => [], spaces: () => [{ ...space }], run: (_name, args) => tabs.push(args.argv), exec() {},
    hire: async () => { hired.push(self.hiring.program); return { path: "/p", branch: "b" }; },
    knownAgents: ({ on }) => { asked.push(on); return answer; },
  });
  const h = self.hiring, offered = () => h.agents?.map(a => a.key);
  const reopen = async (next) => { answer = next; if (h.open) open(); open(); await settled(); };

  await reopen(Promise.resolve([agent("claude", false), agent("codex"), agent("pi")]));
  assert.deepEqual(asked, ["vps"]);
  assert.deepEqual(offered(), ["codex", "pi"]);
  assert.equal(h.program, "codex", "the default is one of the agents shown");
  h.program = "pi";
  await submit();
  assert.deepEqual(tabs, [["pi", "--start"]]);

  await reopen(Promise.resolve([agent("claude", false)]));
  assert.deepEqual(offered(), []);
  await submit();
  assert.deepEqual(hired, ["pi"], "nothing is created without an installed agent");

  await reopen(Promise.reject(new Error("offline")));
  assert.deepEqual(offered(), ["claude", "codex", "opencode", "agy", "hermes"]);
  assert.equal(h.program, "claude");

  let late;
  await reopen(new Promise(resolve => { late = resolve; }));
  assert.equal(offered(), undefined);
  await submit();
  assert.deepEqual(hired, ["pi"], "nothing is created before the check is done");
  space.machine = "other";
  await reopen(Promise.resolve([agent("agy")]));
  late([agent("codex")]);
  await settled();
  assert.deepEqual(offered(), ["agy"], "an answer for an earlier opening is dropped");
});
