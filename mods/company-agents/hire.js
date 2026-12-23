import { panes, focused, spaces, run, exec } from "herdr";
import { find } from "./helpers.js";
import { hire } from "./crew.js";

export function openHire(self, cx) {
  const h = self.hiring;
  h.open = !h.open;
  h.error = "";
  if (h.open) {
    // Kept until submit: switching floors must not send the folder to another machine.
    const sp = h.space = spaces().find((x) => x.active);
    const cwd = panes().find((p) => p.focused)?.cwd;
    self.repoInput.set_value(sp?.folder || cwd || "");
    self.ticketInput.set_value("");
  }
  cx.notify();
}

export async function doHire(self, cx) {
  const h = self.hiring;
  if (h.busy) return;
  const space = h.space;
  h.busy = true;
  h.error = "";
  cx.notify();
  try {
    const { path, branch } = await hire(exec, { ticket: self.ticketInput.value(), repo: self.repoInput.value(), machine: space?.machine });
    const argv = { claude: ["claude"], codex: ["codex"], opencode: ["opencode"], agy: ["agy"], hermes: ["hermes"] }[h.program] ?? [h.program];
    run("tab.new", { name: branch, folder: path, argv, space: space?.id });
    h.open = false;
    self.ticketInput.set_value("");
  } catch (e) { h.error = String(e?.message ?? e); }
  h.busy = false;
  cx.notify();
}
