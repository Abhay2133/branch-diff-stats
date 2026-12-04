/** Status bar item: +adds −dels of the current branch (committed + uncommitted) since it left the PR base or default branch. */
const vscode = require("vscode");
const path = require("path");
const { execFile } = require("child_process");

const run = (cmd, args, cwd, timeout = 15000) =>
  new Promise((resolve, reject) =>
    execFile(cmd, args, { cwd, timeout, maxBuffer: 32 * 1024 * 1024 }, (err, out) => (err ? reject(err) : resolve(out.trim())))
  );
const ok = (p) => p.then((v) => v, () => "");

/** Base ref per "repo::branch", so `gh` runs at most every few minutes per branch, not on every refresh. */
const baseCache = new Map();
const BASE_TTL_MS = 10 * 60 * 1000;

/**
 * Picks the branch's base: the PR's target if there is a PR, else the repo's default branch.
 * @returns {Promise<{base: string, pr: ?number}>} e.g. {base: "origin/master", pr: 123}
 */
const findBase = async (root, branch) => {
  const key = `${root}::${branch}`;
  const cached = baseCache.get(key);
  if (cached && Date.now() - cached.at < BASE_TTL_MS) return cached;
  const exists = async (ref) => (await ok(run("git", ["rev-parse", "--verify", "--quiet", ref], root))) !== "";
  let base = "", pr = null;
  try {
    const info = JSON.parse(await run("gh", ["pr", "view", "--json", "number,baseRefName"], root));
    base = `origin/${info.baseRefName}`;
    pr = info.number;
  } catch {}
  if (!base || !(await exists(base))) {
    base = await ok(run("git", ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"], root));
    if (!base) for (const ref of ["origin/master", "origin/main", "master", "main"]) if (await exists(ref)) { base = ref; break; }
  }
  const result = { base, pr, at: Date.now() };
  if (base) baseCache.set(key, result);
  return result;
};

/** Repo root of the active file, else of the first workspace folder. */
const currentRoot = async () => {
  const doc = vscode.window.activeTextEditor?.document;
  const dir = doc?.uri.scheme === "file" ? path.dirname(doc.uri.fsPath) : vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  return dir ? ok(run("git", ["rev-parse", "--show-toplevel"], dir, 5000)) : "";
};

/** @returns {Promise<{additions: number, deletions: number}>} */
const countLines = async (root, mergeBase) => {
  let additions = 0, deletions = 0;
  for (const line of (await run("git", ["diff", "--numstat", mergeBase], root)).split("\n")) {
    const [a, d] = line.split("\t");
    additions += Number(a) || 0;
    deletions += Number(d) || 0;
  }
  return { additions, deletions };
};

function activate(context) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
  item.command = "workbench.view.scm";
  context.subscriptions.push(item);
  const icon = () => vscode.workspace.getConfiguration("branchDiffStats").get("icon") || "git-compare";

  let running = false, pending = false;
  const refresh = async () => {
    if (running) { pending = true; return; }
    running = true;
    try {
      const root = await currentRoot();
      const branch = root && (await ok(run("git", ["rev-parse", "--abbrev-ref", "HEAD"], root, 5000)));
      const { base, pr } = branch ? await findBase(root, branch) : {};
      const mergeBase = base && (await ok(run("git", ["merge-base", base, "HEAD"], root, 5000)));
      if (!mergeBase) { item.hide(); return; }
      const { additions, deletions } = await countLines(root, mergeBase);
      item.text = `$(${icon()}) +${additions} −${deletions}`;
      item.tooltip = `${branch}: +${additions} −${deletions} lines vs ${base}${pr ? ` (PR #${pr})` : ""}\nCommitted + uncommitted, untracked files not counted. Click for Source Control.`;
      item.show();
    } catch {
      item.hide();
    } finally {
      running = false;
      if (pending) { pending = false; refresh(); }
    }
  };

  let timer;
  const soon = () => { clearTimeout(timer); timer = setTimeout(refresh, 400); };

  const gitWatcher = vscode.workspace.createFileSystemWatcher("**/.git/{HEAD,index,refs/**}");
  context.subscriptions.push(
    gitWatcher,
    gitWatcher.onDidChange(soon), gitWatcher.onDidCreate(soon), gitWatcher.onDidDelete(soon),
    vscode.workspace.onDidSaveTextDocument(soon),
    vscode.window.onDidChangeActiveTextEditor(soon),
    vscode.window.onDidChangeWindowState((s) => s.focused && soon()),
    vscode.workspace.onDidChangeConfiguration((e) => e.affectsConfiguration("branchDiffStats") && soon()),
    vscode.commands.registerCommand("branchDiffStats.refresh", () => { baseCache.clear(); refresh(); }),
    { dispose: () => clearTimeout(timer) }
  );
  const interval = setInterval(refresh, 30000);
  context.subscriptions.push({ dispose: () => clearInterval(interval) });
  refresh();
}

module.exports = { activate, deactivate() {} };
