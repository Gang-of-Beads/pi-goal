import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, writeFile, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js");

class PiRpc {
  records = [];
  waiters = new Set();
  stderr = "";
  sequence = 0;

  constructor(workspace, agentDirectory, { script } = {}) {
    // With a script, a scripted "faux" model (e2e/fixtures/faux-agent.ts) lets the agent call tools.
    const extensions = script ? ["-e", join(root, "e2e/fixtures/faux-agent.ts")] : [];
    this.process = spawn(process.execPath, [cli, "--mode", "rpc", "--offline", "--no-session", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-context-files", "--no-mcp", "-e", join(root, "src/index.ts"), ...extensions], {
      cwd: workspace,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDirectory, PI_TELEMETRY: "0", ...(script ? { PI_GOAL_FAUX_SCRIPT: script } : {}) },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let buffer = "";
    this.process.stdout.setEncoding("utf8");
    this.process.stdout.on("data", (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        try { this.records.push(JSON.parse(line)); }
        catch (error) { this.failure = new Error(`Invalid RPC output: ${line}`, { cause: error }); }
        this.wake();
      }
    });
    this.process.stderr.setEncoding("utf8");
    this.process.stderr.on("data", (chunk) => { this.stderr += chunk; });
    this.process.on("error", (error) => { this.failure = error; this.wake(); });
    this.process.on("exit", (code, signal) => {
      this.failure = new Error(`Pi exited: ${code ?? signal}\n${this.stderr}`);
      this.wake();
    });
  }

  wake() { for (const waiter of this.waiters) waiter(); }

  wait(predicate) {
    return new Promise((resolveWait, reject) => {
      const finish = (error, record) => {
        clearTimeout(timer);
        this.waiters.delete(check);
        if (error) reject(error); else resolveWait(record);
      };
      const check = () => {
        if (this.failure) return finish(this.failure);
        const index = this.records.findIndex(predicate);
        if (index >= 0) finish(undefined, this.records.splice(index, 1)[0]);
      };
      const timer = setTimeout(() => finish(new Error(`RPC timeout\n${this.stderr}\n${JSON.stringify(this.records)}`)), 15000);
      this.waiters.add(check);
      check();
    });
  }

  send(record) { this.process.stdin.write(`${JSON.stringify(record)}\n`); }
  command(type, data = {}) {
    const id = `command-${++this.sequence}`;
    this.send({ id, type, ...data });
    return this.wait((record) => record.type === "response" && record.id === id).then((record) => {
      assert.equal(record.success, true, record.error);
      return record.data;
    });
  }
  dialog(method) {
    return this.wait((record) => record.type === "extension_ui_request" && record.method === method);
  }
  respond(request, data) { this.send({ type: "extension_ui_response", id: request.id, ...data }); }
  async select(text) {
    const request = await this.dialog("select");
    // List labels start with a status symbol, e.g. "○ #1 …"; match the label after it as well.
    const value = request.options.find((option) => option === text || option.startsWith(text) || option.replace(/^\S+ /, "").startsWith(text));
    assert.ok(value, `Missing ${text} in ${JSON.stringify(request.options)}`);
    this.respond(request, { value });
    return request;
  }
  async close() {
    if (this.process.exitCode !== null || this.process.signalCode !== null) return;
    const exited = once(this.process, "exit");
    const timer = setTimeout(() => this.process.kill("SIGKILL"), 5000);
    this.process.stdin.end();
    try { await exited; } finally { clearTimeout(timer); }
  }
}

async function fixture(t) {
  const temporary = await realpath(await mkdtemp(join(tmpdir(), "pi-goal-e2e-")));
  const workspace = join(temporary, "workspace");
  const agent = join(temporary, "agent");
  await mkdir(workspace, { recursive: true });
  await mkdir(agent, { recursive: true });
  const processes = [];
  t.after(async () => {
    try { for (const process of processes) await process.close(); }
    finally { await rm(temporary, { recursive: true, force: true }); }
  });
  const start = async (options) => {
    const rpc = new PiRpc(workspace, agent, options);
    processes.push(rpc);
    const state = await rpc.command("get_state");
    const commands = await rpc.command("get_commands");
    assert.ok(commands.commands.some((command) => command.name === "goal"));
    return { rpc, state };
  };
  return { workspace, agent, temporary, start };
}

/** Goals of a workspace live in <agent>/pi-goal/goals/<sha256(workspace)>/, never inside the project. */
function goalsDir(agent, workspace) {
  return join(agent, "pi-goal", "goals", createHash("sha256").update(resolve(workspace)).digest("hex"));
}

/** Goal JSON files of a goals directory (workspace.json describes the directory itself). */
async function goalFiles(directory) {
  return (await readdir(directory)).filter((file) => file.endsWith(".json") && file !== "workspace.json");
}

async function seed(agent, workspace, sessionId, uuid = "01900000-0000-7000-8000-000000000001") {
  const directory = goalsDir(agent, workspace);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "workspace.json"), `${JSON.stringify({ workspace })}\n`);
  const now = new Date().toISOString();
  const goal = {
    id: 1, uuid, workspace, sessionId, text: "Real RPC panel test goal", status: "pending",
    createdAt: now, updatedAt: now, answers: [{ question: "Acceptance criteria?", answer: "manual verification" }],
    planConfirmed: true, todos: [{ id: 1, text: "verification result", status: "pending" }], history: [],
  };
  const path = join(directory, `${uuid}.json`);
  await writeFile(path, `${JSON.stringify(goal, null, 2)}\n`);
  return path;
}

async function openGoal(rpc, scope = "This workspace") {
  const pending = rpc.command("prompt", { message: "/goal" });
  // RPC fallback opens on the current session; other scopes are list items.
  if (scope !== "This session") await rpc.select(`Switch to: ${scope}`);
  await rpc.select("#1 ");
  return { pending };
}

test("real Pi RPC: TODO completion, timestamp, cancellation, restart and deletion", { timeout: 60000 }, async (t) => {
  const fixtureData = await fixture(t);
  const { rpc, state } = await fixtureData.start();
  const path = await seed(fixtureData.agent, fixtureData.workspace, state.sessionId);
  await rpc.command("new_session");

  let { pending } = await openGoal(rpc);
  await rpc.select("Expand TODOs");
  await rpc.select("TODO #1 ");
  await rpc.select("Mark TODO done");
  const editor = await rpc.dialog("editor");
  rpc.respond(editor, { value: "real RPC manual verification passed" });
  const todoList = await rpc.select("Back to the goal list");
  assert.ok(todoList.options.some((option) => option.startsWith("✓ TODO #1 ") && option.includes("done") && option.includes("Notes: real RPC manual verification passed")));
  // Dialog-only clients must not receive terminal escape codes.
  assert.ok(!JSON.stringify(rpc.records).includes("\\u001b"));
  await rpc.select("Close");
  await pending;
  const completed = JSON.parse(await readFile(path, "utf8"));
  assert.equal(completed.todos[0].status, "done");
  // Completing the last TODO completes the goal.
  assert.equal(completed.status, "done");
  assert.ok(Number.isFinite(Date.parse(completed.todos[0].completedAt)));
  assert.equal(completed.todos[0].evidence, "real RPC manual verification passed");
  assert.deepEqual(JSON.parse(await readFile(join(dirname(path), "workspace.json"), "utf8")), { workspace: fixtureData.workspace });
  await assert.rejects(readdir(join(fixtureData.workspace, ".pi")), { code: "ENOENT" });
  assert.ok(completed.history.length > 0);

  ({ pending } = await openGoal(rpc));
  const doneMenu = await rpc.dialog("select");
  assert.deepEqual(doneMenu.options.slice(0, 3), ["Reopen", "Run / continue", "Expand TODOs"]);
  rpc.respond(doneMenu, { value: "Cancel goal" });
  const cancellation = await rpc.select("Cancel goal, keep what was done");
  assert.ok(cancellation.options.includes("Cancel goal and roll back"));
  await rpc.select("Close");
  await pending;
  assert.equal(JSON.parse(await readFile(path, "utf8")).status, "cancelled");

  await rpc.close();
  const restarted = (await fixtureData.start()).rpc;
  ({ pending } = await openGoal(restarted));
  const actions = await restarted.select("Delete");
  assert.match(actions.title, /^✗ #1 /);
  const confirm = await restarted.dialog("confirm");
  restarted.respond(confirm, { confirmed: true });
  await restarted.select("Close");
  await pending;
  assert.deepEqual((await goalFiles(goalsDir(fixtureData.agent, fixtureData.workspace))), []);
});

test("real Pi RPC: S-expression sharing round-trips definitions without execution state", { timeout: 60000 }, async (t) => {
  const data = await fixture(t);
  const { rpc, state } = await data.start();
  const originalPath = await seed(data.agent, data.workspace, state.sessionId);
  const original = JSON.parse(await readFile(originalPath, "utf8"));
  original.text = 'objective "quote" (parentheses)\nsecond line \\ path';
  original.status = "done";
  original.constraints = ["leave production config alone"];
  original.acceptance = ["HTTP 200"];
  original.todos[0] = { ...original.todos[0], text: 'check "status"\nnext step', status: "done", completedAt: new Date().toISOString(), evidence: "SECRET-EVIDENCE" };
  original.answers = [{ question: "secret question", answer: "SECRET-ANSWER" }];
  // Approved in this workspace; exporting keeps the list but never the approval itself.
  original.approvals = [{ action: "publish to npm", command: 'gh release create v1.0.0 --notes "x"' }];
  original.approvalsConfirmed = true;
  await writeFile(originalPath, JSON.stringify(original));
  await rpc.command("new_session");

  const exportPath = join(data.workspace, "shared goal.goal.sexp");
  let pending = rpc.command("prompt", { message: `/goal export 1 ${exportPath}` });
  const review = await rpc.dialog("editor");
  assert.ok(review.prefill.includes('(version 1)'));
  assert.ok(!review.prefill.includes("SECRET"));
  assert.ok(!review.prefill.includes(original.uuid));
  assert.ok(!review.prefill.includes(data.workspace));
  assert.ok(review.prefill.includes('(approval "publish to npm" (command "gh release create v1.0.0 --notes \\"x\\""))'));
  assert.ok(!review.prefill.includes("approvalsConfirmed"));
  rpc.respond(review, { value: review.prefill });
  await pending;
  const exported = await readFile(exportPath, "utf8");
  assert.equal(exported, review.prefill);

  pending = rpc.command("prompt", { message: `/goal import ${exportPath}` });
  const confirmation = await rpc.dialog("confirm");
  assert.match(confirmation.message, /no expressions run/);
  rpc.respond(confirmation, { confirmed: true });
  await pending;
  const files = (await goalFiles(goalsDir(data.agent, data.workspace)));
  assert.equal(files.length, 2);
  const importedFile = files.find((file) => file !== `${original.uuid}.json`);
  const imported = JSON.parse(await readFile(join(goalsDir(data.agent, data.workspace), importedFile), "utf8"));
  assert.notEqual(imported.uuid, original.uuid);
  assert.match(imported.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(imported.text, original.text);
  assert.deepEqual(imported.constraints, original.constraints);
  assert.deepEqual(imported.acceptance, original.acceptance);
  assert.equal(imported.status, "pending");
  assert.equal(imported.planConfirmed, true);
  assert.deepEqual(imported.answers, []);
  assert.equal(imported.todos[0].text, original.todos[0].text);
  assert.equal(imported.todos[0].status, "pending");
  assert.equal(imported.todos[0].completedAt, undefined);
  assert.equal(imported.todos[0].evidence, undefined);
  // Imported approvals are suggestions only until the user confirms a plan.
  assert.deepEqual(imported.approvals, original.approvals);
  assert.equal(imported.approvalsConfirmed, false);
  assert.equal((await rpc.command("get_state")).isStreaming, false);

  // Export never overwrites an existing file, even after user review.
  pending = rpc.command("prompt", { message: `/goal export 1 ${exportPath}` });
  const duplicate = await rpc.dialog("editor");
  rpc.respond(duplicate, { value: duplicate.prefill });
  await pending;
  assert.equal(await readFile(exportPath, "utf8"), exported);
  const failure = await rpc.wait((record) => record.type === "extension_ui_request" && record.method === "notify" && record.notifyType === "error");
  assert.match(failure.message, /EEXIST/);
});

test("real Pi RPC: design objective, all CHECK dimensions and bounded review survive import/restart/export", { timeout: 60000 }, async (t) => {
  const data = await fixture(t);
  const { rpc } = await data.start();
  const templatePath = join(root, "snippets/site-design.goal.sexp");
  let pending = rpc.command("prompt", { message: `/goal import ${templatePath}` });
  const confirmation = await rpc.dialog("confirm");
  assert.match(confirmation.message, /OVERRIDE_ALL/);
  assert.match(confirmation.message, /max-iterations 3/);
  rpc.respond(confirmation, { confirmed: true });
  await pending;
  const files = await goalFiles(goalsDir(data.agent, data.workspace));
  assert.equal(files.length, 1);
  const path = join(goalsDir(data.agent, data.workspace), files[0]);
  const goal = JSON.parse(await readFile(path, "utf8"));
  assert.deepEqual(goal.objective, { name: "site_design", priority: "OVERRIDE_ALL", target: "build page to award-tier visual standard" });
  assert.equal(goal.acceptance[0], "no visible improvement remaining across all CHECK dimensions");
  assert.deepEqual(goal.checks.map((check) => check.dimension), ["typography", "whitespace", "visual_hierarchy", "color", "motion", "micro_interaction", "responsive", "originality"]);
  assert.ok(goal.checks.every((check) => check.standard === "award_tier"));
  assert.equal(goal.benchmarks.length, 3);
  assert.equal(goal.reviewLoop.trigger, "on_completion");
  assert.equal(goal.reviewLoop.onGap, "patch-and-repeat");
  assert.equal(goal.reviewLoop.onPass, "stop");
  assert.equal(goal.reviewLoop.maxIterations, 3);
  assert.equal(goal.status, "clarifying");
  assert.equal(goal.planConfirmed, false);
  await rpc.close();
  const restarted = (await data.start()).rpc;
  ({ pending } = await openGoal(restarted));
  await restarted.select("View the goal definition");
  const definition = await restarted.select("Back to the list");
  assert.match(definition.title, /micro_interaction/);
  assert.match(definition.title, /self_review/);
  await restarted.select("Close");
  await pending;
  const exportedPath = join(data.workspace, "design.goal.sexp");
  pending = restarted.command("prompt", { message: `/goal export 1 ${exportedPath}` });
  const review = await restarted.dialog("editor");
  restarted.respond(review, { value: review.prefill });
  await pending;
  const exported = await readFile(exportedPath, "utf8");
  for (const dimension of goal.checks.map((check) => check.dimension)) assert.ok(exported.includes(`(check "${dimension}"`));
  assert.ok(exported.includes('(on-gap "patch-and-repeat")'));
  assert.ok(exported.includes('(on-pass "stop")'));
  assert.ok(exported.includes('(max-iterations 3)'));
  assert.equal((await restarted.command("get_state")).isStreaming, false);
});

test("real Pi RPC: snippets are reusable across workspaces, user snippets shadow built-ins and never overwrite", { timeout: 60000 }, async (t) => {
  const data = await fixture(t);
  const { rpc } = await data.start();

  // Built-in snippet through the picker, with project-specific context.
  let pending = rpc.command("prompt", { message: "/goal @" });
  const list = await rpc.select("site-design");
  assert.ok(list.options.some((option) => option.startsWith("site-design [built-in]")));
  const context = await rpc.dialog("editor");
  rpc.respond(context, { value: "homepage https://example.test" });
  const confirmation = await rpc.dialog("confirm");
  assert.match(confirmation.message, /micro_interaction/);
  rpc.respond(confirmation, { confirmed: true });
  await pending;
  const goalsDirectory = goalsDir(data.agent, data.workspace);
  let goal = JSON.parse(await readFile(join(goalsDirectory, (await goalFiles(goalsDirectory))[0]), "utf8"));
  assert.match(goal.text, /^Build page to award-tier visual standard\n\nhomepage https:\/\/example.test$/);
  assert.equal(goal.checks.length, 8);
  assert.equal(goal.status, "clarifying");
  assert.equal((await rpc.command("get_state")).isStreaming, false);

  // Save as a global user snippet (reviewed + edited), refusing duplicates.
  pending = rpc.command("prompt", { message: "/goal export 1 @site-design" });
  const review = await rpc.dialog("editor");
  rpc.respond(review, { value: review.prefill.replace(/\\n\\nhomepage https:\/\/example.test/, "").replace("(max-iterations 3)", "(max-iterations 5)") });
  await pending;
  const saved = join(data.agent, "pi-goal", "snippets", "site-design.goal.sexp");
  const savedContent = await readFile(saved, "utf8");
  assert.ok(savedContent.includes("(max-iterations 5)"));
  assert.ok(!savedContent.includes("example.test"));
  pending = rpc.command("prompt", { message: "/goal export 1 @site-design" });
  const duplicate = await rpc.dialog("editor");
  rpc.respond(duplicate, { value: duplicate.prefill });
  await pending;
  const failure = await rpc.wait((record) => record.type === "extension_ui_request" && record.method === "notify" && record.notifyType === "error");
  assert.match(failure.message, /EEXIST/);
  assert.equal(await readFile(saved, "utf8"), savedContent);

  await rpc.command("prompt", { message: "/goal export 1 @Bad_Name" });
  const invalid = await rpc.wait((record) => record.type === "extension_ui_request" && record.method === "notify" && record.notifyType === "error");
  assert.match(invalid.message, /Snippet name/);
  await rpc.close();

  // Another workspace sharing the same Pi agent directory sees the user snippet, which shadows the built-in.
  const other = join(dirname(data.workspace), "other-frontend");
  await mkdir(other, { recursive: true });
  const otherRpc = new PiRpc(other, data.agent);
  t.after(() => otherRpc.close());
  await otherRpc.command("get_state");
  pending = otherRpc.command("prompt", { message: "/goal @site-design landing page" });
  const otherConfirmation = await otherRpc.dialog("confirm");
  assert.match(otherConfirmation.message, /max-iterations 5/);
  otherRpc.respond(otherConfirmation, { confirmed: true });
  await pending;
  const otherGoals = goalsDir(data.agent, other);
  goal = JSON.parse(await readFile(join(otherGoals, (await goalFiles(otherGoals))[0]), "utf8"));
  // The directory describes its workspace, and nothing is written inside the project.
  assert.deepEqual(JSON.parse(await readFile(join(otherGoals, "workspace.json"), "utf8")), { workspace: other });
  await assert.rejects(readdir(join(other, ".pi")), { code: "ENOENT" });
  assert.equal(goal.workspace, other);
  assert.equal(goal.reviewLoop.maxIterations, 5);
  assert.match(goal.text, /landing page$/);

  await otherRpc.command("prompt", { message: "/goal @missing-snippet" });
  const missing = await otherRpc.wait((record) => record.type === "extension_ui_request" && record.method === "notify" && record.notifyType === "error");
  assert.match(missing.message, /missing-snippet/);

  // Cancelled use creates nothing.
  pending = otherRpc.command("prompt", { message: "/goal @site-design" });
  otherRpc.respond(await otherRpc.dialog("confirm"), { confirmed: false });
  await pending;
  assert.equal((await goalFiles(otherGoals)).length, 1);
});

test("real Pi RPC: /goal is the single entry point; auxiliary commands are aliases", { timeout: 60000 }, async (t) => {
  const data = await fixture(t);
  const { rpc, state } = await data.start();
  const path = await seed(data.agent, data.workspace, state.sessionId);
  await rpc.command("new_session");
  const notice = (type) => rpc.wait((record) => record.type === "extension_ui_request" && record.method === "notify" && record.notifyType === type);

  await rpc.command("prompt", { message: "/goal help" });
  const help = await notice("info");
  for (const usage of ["/goal @<snippet>", "/goal import", "/goal export <id> @<name>"]) assert.ok(help.message.includes(usage), usage);
  assert.ok(help.message.includes("/goal #<id>"));

  // /goal #<id> opens the goal's action menu directly; actions keep it open, leaving closes the panel.
  let pending = rpc.command("prompt", { message: "/goal #1" });
  const menu = await rpc.select("Expand TODOs");
  assert.match(menu.title, /^○ #1 /);
  // Most likely action first: an unfinished plan starts with run / continue.
  assert.deepEqual(menu.options.slice(0, 3), ["Run / continue", "Mark complete", "Expand TODOs"]);
  await rpc.select("Back to the goal list");
  await rpc.select("Cancel goal");
  await rpc.select("Cancel goal, keep what was done");
  const updated = await rpc.select("Back to the list");
  assert.match(updated.title, /^✗ #1 /);
  await pending;
  assert.equal(JSON.parse(await readFile(path, "utf8")).status, "cancelled");

  await rpc.command("prompt", { message: "/goal #99" });
  assert.match((await notice("warning")).message, /#99/);

  // Bare numbers are ambiguous: rejected with a hint, never opened or created as a goal.
  await rpc.command("prompt", { message: "/goal 1" });
  assert.match((await notice("warning")).message, /\/goal #1/);
  assert.deepEqual((await goalFiles(goalsDir(data.agent, data.workspace))), [path.split("/").pop()]);

  // Text that only resembles a subcommand creates an ordinary goal (no model: saved as draft).
  await rpc.command("prompt", { message: "/goal import the customer data" });
  assert.match((await notice("warning")).message, /clarifying/);
  const goals = await Promise.all((await goalFiles(goalsDir(data.agent, data.workspace))).map(async (file) => JSON.parse(await readFile(join(goalsDir(data.agent, data.workspace), file), "utf8"))));
  const created = goals.find((goal) => goal.id === 2);
  assert.equal(created.text, "import the customer data");
  assert.equal(created.status, "clarifying");

  // Invalid snippet names are rejected instead of becoming tasks.
  await rpc.command("prompt", { message: "/goal @Bad_Name" });
  assert.match((await notice("error")).message, /Snippet name/);

  // Auxiliary aliases route to the same behavior.
  const aliasPath = join(data.workspace, "alias.goal.sexp");
  pending = rpc.command("prompt", { message: `/goal-export 1 ${aliasPath}` });
  const review = await rpc.dialog("editor");
  rpc.respond(review, { value: review.prefill });
  await pending;
  pending = rpc.command("prompt", { message: `/goal-import ${aliasPath}` });
  rpc.respond(await rpc.dialog("confirm"), { confirmed: true });
  await pending;
  pending = rpc.command("prompt", { message: "/goal-snippet-save 1 alias-snippet" });
  const snippetReview = await rpc.dialog("editor");
  rpc.respond(snippetReview, { value: snippetReview.prefill });
  await pending;
  await readFile(join(data.agent, "pi-goal", "snippets", "alias-snippet.goal.sexp"), "utf8");
  pending = rpc.command("prompt", { message: "/goal-snippet alias-snippet" });
  rpc.respond(await rpc.dialog("confirm"), { confirmed: true });
  await pending;
  assert.equal((await goalFiles(goalsDir(data.agent, data.workspace))).length, 4);
  assert.equal((await rpc.command("get_state")).isStreaming, false);
});

test("real Pi RPC: invalid or cancelled template imports do not create goals", { timeout: 60000 }, async (t) => {
  const data = await fixture(t);
  const { rpc } = await data.start();
  const path = join(data.workspace, "invalid.goal.sexp");
  for (const content of [
    '(goal (version 2) (title "wrong version"))',
    '(goal (version 1) (title "duplicate") (title "other"))',
    '(goal (version 1) (title "unknown") (eval "touch marker"))',
    '(goal (version 1) (title "trailing")) (goal)',
    '(goal (version 1) (title "unclosed" miss)',
    '#.(exec "touch marker")',
    '(goal (version 1) (title "duplicate checks") (checks (check "color" (standard "x")) (check "color" (standard "y"))))',
    '(goal (version 1) (title "unbounded") (review-loop (name "review") (trigger "on_completion") (read "page") (compare "benchmark") (on-gap "patch-and-repeat") (on-pass "stop") (max-iterations 0)))',
    '(goal (version 1) (title "bad objective") (objective (name "design") (priority "override-system") (target "page")))',
    '(goal (version 1) (title "approval without command") (approvals (approval "publish")))',
    '(goal (version 1) (title "blank approval") (approvals (approval " " (command "npm publish"))))',
    `(goal (version 1) (title "too many approvals") (approvals ${'(approval "a" (command "b")) '.repeat(31)}))`,
    // A wrong transition names the field, what was read and what is accepted.
    '(goal (version 1) (title "bad trigger") (checks (check "color" (standard "x"))) (benchmarks "b") (review-loop (name "review") (trigger "on_gap") (read "page") (compare "benchmark") (on-gap "patch-and-repeat") (on-pass "stop") (max-iterations 2)))',
    // An unquoted value says how the field is written.
    '(goal (version 1) (title "unquoted trigger") (checks (check "color" (standard "x"))) (benchmarks "b") (review-loop (name "review") (trigger on_completion) (read "page") (compare "benchmark") (on-gap "patch-and-repeat") (on-pass "stop") (max-iterations 2)))',
    "(".repeat(20) + ")".repeat(20),
    "x".repeat(65537),
  ]) {
    await writeFile(path, content);
    await rpc.command("prompt", { message: `/goal import ${path}` });
    const error = await rpc.wait((record) => record.type === "extension_ui_request" && record.method === "notify" && record.notifyType === "error");
    assert.match(error.message, /template action failed/);
    if (content.includes("bad trigger")) assert.match(error.message, /review-loop trigger must be "on_completion" \(got "on_gap"\)/);
    if (content.includes("unquoted trigger")) assert.match(error.message, /Every value is a quoted string/);
  }
  await writeFile(path, '(goal (version 1) (title "cancelled") (todos (todo "do nothing")))');
  const pending = rpc.command("prompt", { message: `/goal import ${path}` });
  const confirmation = await rpc.dialog("confirm");
  rpc.respond(confirmation, { confirmed: false });
  await pending;
  await assert.rejects(readdir(goalsDir(data.agent, data.workspace)), { code: "ENOENT" });
  assert.equal((await rpc.command("get_state")).isStreaming, false);
});

test("real Pi RPC: Session / Workspace / all scopes include foreign workspace read-only", { timeout: 60000 }, async (t) => {
  const data = await fixture(t);
  const { rpc, state } = await data.start();
  await seed(data.agent, data.workspace, state.sessionId);
  const foreignWorkspace = join(dirname(data.workspace), "foreign");
  await seed(data.agent, foreignWorkspace, "foreign-session", "01900000-0000-7000-8000-000000000002");
  // No backward compatibility: goals left in a project's .pi/goals are ignored.
  const legacy = join(data.workspace, ".pi", "goals");
  await mkdir(legacy, { recursive: true });
  await writeFile(join(legacy, "01900000-0000-7000-8000-000000000003.json"), JSON.stringify({ id: 7, uuid: "01900000-0000-7000-8000-000000000003", text: "legacy", status: "pending" }));
  await rpc.command("new_session");
  const pending = rpc.command("prompt", { message: "/goal" });
  const session = await rpc.select("Switch to: All goals");
  assert.match(session.title, /This session · 0 goals/);
  assert.deepEqual(session.options, ["+ New goal", "Switch to: This workspace (1)", "Switch to: All goals (2)", "Close"]);
  const list = await rpc.dialog("select");
  assert.ok(list.options.includes("Switch to: This session (0)"));
  const foreign = list.options.find((option) => option.includes(foreignWorkspace));
  assert.ok(foreign);
  rpc.respond(list, { value: foreign });
  // A goal of another project is adopted: it opens its action menu and is written back to its
  // own workspace instead of being a read-only detail view.
  const menu = await rpc.select("Back to the list");
  assert.ok(menu.options.includes("Run / continue"));
  assert.match(menu.title, /#1/);
  // Snippet and import live in the "new goal" submenu.
  await rpc.select("+ New goal");
  const create = await rpc.select("Back");
  assert.deepEqual(create.options, ["Blank goal", "From a snippet", "Import a goal template", "Back"]);
  await rpc.select("Close");
  await pending;
});

test("real Pi RPC: a goal of another project keeps its own file and id when acted on here", { timeout: 60000 }, async (t) => {
  const data = await fixture(t);
  const { rpc } = await data.start();
  const own = await seed(data.agent, data.workspace, "own-session");
  const foreignWorkspace = join(dirname(data.workspace), "other-project");
  const foreign = await seed(data.agent, foreignWorkspace, "other-session", "01900000-0000-7000-8000-00000000000f");
  await rpc.command("new_session");
  const pending = rpc.command("prompt", { message: "/goal" });
  await rpc.select("Switch to: All goals");
  const list = await rpc.dialog("select");
  const entry = list.options.find((option) => option.includes(foreignWorkspace));
  assert.ok(entry, "the foreign goal is listed with its project");
  rpc.respond(list, { value: entry });
  await rpc.select("Pause");
  await rpc.select("Close");
  await pending;

  // The foreign file changed; the session's own workspace gained no copy of it.
  const foreignGoal = JSON.parse(await readFile(foreign, "utf8"));
  assert.equal(foreignGoal.id, 1);
  assert.equal(foreignGoal.workspace, foreignWorkspace);
  assert.equal(foreignGoal.status, "paused");
  const ownFiles = await readdir(goalsDir(data.agent, data.workspace));
  assert.deepEqual(ownFiles.filter((name) => name !== "workspace.json"), [basename(own)]);
});

test("real Pi RPC: a bare id resolves to this workspace, a qualified one to the other project", { timeout: 60000 }, async (t) => {
  const data = await fixture(t);
  const { rpc } = await data.start();
  const own = await seed(data.agent, data.workspace, "own-session");
  const foreignWorkspace = join(dirname(data.workspace), "other-project");
  const foreign = await seed(data.agent, foreignWorkspace, "other-session", "01900000-0000-7000-8000-00000000000e");
  const foreignGoal = JSON.parse(await readFile(foreign, "utf8"));
  await writeFile(foreign, `${JSON.stringify({ ...foreignGoal, text: "goal of another project" }, null, 2)}\n`);
  await rpc.command("new_session");
  const notice = (type) => rpc.wait((record) => record.type === "extension_ui_request" && record.method === "notify" && record.notifyType === type);

  // A bare #1 is this project's, even though another project also has one.
  await rpc.command("prompt", { message: "/goal status #1" });
  assert.match((await notice("info")).message, /Real RPC panel test goal/);
  // The other project's #1 is reachable by folder, without opening the panel first.
  await rpc.command("prompt", { message: "/goal status other-project#1" });
  assert.match((await notice("info")).message, /goal of another project/);
  // Reading never rewrites either file.
  assert.equal(JSON.parse(await readFile(own, "utf8")).status, "pending");
  assert.equal(JSON.parse(await readFile(foreign, "utf8")).status, "pending");
});

test("real Pi RPC: /goal status shows TODO icons, notes and elapsed time; interrupted runs settle on load", { timeout: 60000 }, async (t) => {
  const data = await fixture(t);
  const { rpc, state } = await data.start();
  const path = await seed(data.agent, data.workspace, state.sessionId);
  const goal = JSON.parse(await readFile(path, "utf8"));
  const now = Date.now();
  // A run killed mid-way: still "running" with an open run that last updated 3 minutes after it began.
  Object.assign(goal, {
    status: "running", elapsedMs: 10 * 60_000,
    runStartedAt: new Date(now - 60 * 60_000).toISOString(), updatedAt: new Date(now - 57 * 60_000).toISOString(),
    todos: [
      { id: 1, text: "verification result", status: "done", completedAt: new Date(now).toISOString(), evidence: "verified over RPC" },
      { id: 2, text: "waiting for permission", status: "blocked", evidence: "missing access" },
      { id: 3, text: "wrap up", status: "pending" },
    ],
  });
  await writeFile(path, `${JSON.stringify(goal)}\n`);
  await rpc.command("new_session");

  const notice = () => rpc.wait((record) => record.type === "extension_ui_request" && record.method === "notify" && record.notifyType === "info");
  await rpc.command("prompt", { message: "/goal status #1" });
  const details = (await notice()).message;
  assert.match(details, /^‖ paused · #1 Real RPC panel test goal/);
  assert.doesNotMatch(details, /\u001b/);
  assert.match(details, /TODO 1\/3 · 13 min total · next: TODO #2/);
  assert.match(details, /\n {2}✓ TODO #1 verification result\n {6}done .+ · Notes: verified over RPC/);
  assert.match(details, /\n {2}✗ TODO #2 waiting for permission\n {6}Blocked because: missing access/);
  assert.match(details, /\n {2}○ TODO #3 wrap up/);
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.equal(saved.elapsedMs, 13 * 60_000);
  assert.equal(saved.runStartedAt, undefined);

  // Nothing is running and this new session owns no goals.
  await rpc.command("prompt", { message: "/goal status" });
  assert.match((await notice()).message, /No unfinished goals in this session/);
  // "status" is a subcommand, not a new goal.
  assert.equal((await goalFiles(goalsDir(data.agent, data.workspace))).length, 1);
  const widget = rpc.records.filter((record) => record.method === "setWidget").at(-1);
  assert.match(widget.widgetLines[0], /Goals · 1 goals/);
});

test("real Pi RPC: another live session's running goal stays running and unwritten", { timeout: 60000 }, async (t) => {
  const data = await fixture(t);
  const { rpc, state } = await data.start();
  const path = await seed(data.agent, data.workspace, state.sessionId);
  const owner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => owner.kill("SIGKILL"));
  // The owning session is running the goal: open run, last update 5 minutes later, long history.
  const now = Date.now();
  const running = JSON.parse(await readFile(path, "utf8"));
  Object.assign(running, {
    status: "running", ownerPid: owner.pid, runStartedAt: new Date(now - 60 * 60_000).toISOString(),
    updatedAt: new Date(now - 55 * 60_000).toISOString(),
    todos: [{ id: 1, text: "verification result", status: "running" }],
    history: Array.from({ length: 60 }, (_, index) => ({ at: new Date(now - index * 1000).toISOString(), status: "pending", text: "old record", todos: [] })),
  });
  await writeFile(path, `${JSON.stringify(running)}\n`);
  const snapshot = await readFile(path, "utf8");
  await rpc.command("new_session");

  // A second session leaves the live run alone: no pause, no elapsed truncation, no write at all.
  const notice = () => rpc.wait((record) => record.type === "extension_ui_request" && record.method === "notify" && record.notifyType === "info");
  await rpc.command("prompt", { message: "/goal status #1" });
  assert.match((await notice()).message, /^▶ running · #1 /);
  assert.equal(await readFile(path, "utf8"), snapshot);

  // Once the owner is gone, the next session pauses the goal, books the run and caps the history.
  const exited = once(owner, "exit");
  owner.kill("SIGKILL");
  await exited;
  await rpc.command("new_session");
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.equal(saved.status, "paused");
  assert.equal(saved.runStartedAt, undefined);
  assert.equal(saved.elapsedMs, 5 * 60_000);
  assert.equal(saved.todos[0].status, "pending");
  assert.equal(saved.history.length, 50);
});

test("real Pi RPC: a cross-session conflict refuses one save, then the next one goes through", { timeout: 60000 }, async (t) => {
  const data = await fixture(t);
  const { rpc, state } = await data.start();
  const path = await seed(data.agent, data.workspace, state.sessionId);
  await rpc.command("new_session");
  // Both sessions load the same goal before either writes it.
  const second = (await data.start()).rpc;

  const completeTodo = async (target) => {
    const pending = target.command("prompt", { message: "/goal #1" }).catch((error) => error);
    await target.select("Expand TODOs");
    await target.select("TODO #1 ");
    await target.select("Mark TODO done");
    const editor = await target.dialog("editor");
    target.respond(editor, { value: "manual verification passed" });
    await pending;
  };

  await completeTodo(second);
  assert.equal(JSON.parse(await readFile(path, "utf8")).status, "done");

  // Our baseline is stale now, so this save is refused instead of silently overwriting.
  const conflict = rpc.wait((record) => record.type === "extension_error");
  await completeTodo(rpc);
  assert.match((await conflict).error, /was changed in another session/);
  assert.equal(JSON.parse(await readFile(path, "utf8")).status, "done");

  // The refused save re-read the file, so reopening the goal is written instead of failing forever.
  const pending = rpc.command("prompt", { message: "/goal #1" });
  const menu = await rpc.dialog("select");
  assert.ok(menu.options.includes("Reopen"));
  rpc.respond(menu, { value: "Reopen" });
  await rpc.select("Back to the list");
  await pending;
  assert.equal(JSON.parse(await readFile(path, "utf8")).status, "pending");
});

test("real Pi RPC: a goal of another project is listed under its folder, not as a bare number", { timeout: 60000 }, async (t) => {
  const data = await fixture(t);
  const { rpc } = await data.start();
  await seed(data.agent, data.workspace, "own-session");
  const foreignWorkspace = join(dirname(data.workspace), "other-project");
  await seed(data.agent, foreignWorkspace, "other-session", "01900000-0000-7000-8000-00000000000d");
  await rpc.command("new_session");
  const pending = rpc.command("prompt", { message: "/goal" });
  await rpc.select("Switch to: All goals");
  const list = await rpc.dialog("select");
  // Both rows are #1; the foreign one says which project it belongs to, so the reader can tell them apart.
  assert.ok(list.options.some((option) => option.includes("#1") && option.includes("other-project")));
  rpc.respond(list, { value: list.options.find((option) => option.includes("other-project")) });
  await rpc.select("Back to the list");
  await rpc.select("Close");
  await pending;
});

test("real Pi RPC: the agent finishes a blocked TODO, accepts a reviewed goal and reopens one", { timeout: 60000 }, async (t) => {
  const fixtureData = await fixture(t);
  const { workspace, agent } = fixtureData;
  // A scripted model: one tool call per step (e2e/fixtures/faux-agent.ts).
  const script = join(fixtureData.temporary, "script.json");
  await writeFile(script, JSON.stringify([
    { tool: "goal_todo", args: { goalId: 1, todoId: 2, status: "done", evidence: "PR merged" } },
    { tool: "goal_todo", args: { goalId: 2, todoId: 1, status: "done", evidence: "human reviewed" } },
    { tool: "goal_complete", args: { id: "#2" } },
    { tool: "goal_complete", args: { id: "#1" } },
    { tool: "goal_reopen", args: { id: "#1" } },
    { tool: "goal_complete", args: { id: "#1" } },
    { tool: "goal_complete", args: { id: "#1", confirm: false } },
    { tool: "goal_todo", args: { goalId: 3, todoId: 1, status: "done", evidence: "x" } },
    { text: "done" },
  ]));
  const { rpc, state } = await fixtureData.start({ script });
  const directory = goalsDir(agent, workspace);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "workspace.json"), `${JSON.stringify({ workspace })}\n`);
  const now = new Date().toISOString();
  const base = { workspace, sessionId: state.sessionId, createdAt: now, updatedAt: now, answers: [], planConfirmed: true, history: [] };
  const goals = [
    // Awaiting review with a blocked TODO the user has since resolved.
    { ...base, id: 1, uuid: "01900000-0000-7000-8000-000000000011", text: "a blocked goal", status: "review",
      todos: [{ id: 1, text: "implement", status: "done", completedAt: now, evidence: "ok" }, { id: 2, text: "waiting for the merge", status: "blocked" }] },
    // A review contract: finishing every TODO does not complete it on its own.
    { ...base, id: 2, uuid: "01900000-0000-7000-8000-000000000012", text: "design goal needing acceptance", status: "review",
      objective: { name: "site_design", priority: "OVERRIDE_ALL", target: "award tier" },
      todos: [{ id: 1, text: "self-check", status: "pending" }] },
    { ...base, id: 3, uuid: "01900000-0000-7000-8000-000000000013", text: "a cancelled goal", status: "cancelled",
      todos: [{ id: 1, text: "x", status: "pending" }] },
  ];
  const paths = [];
  for (const goal of goals) {
    const path = join(directory, `${goal.uuid}.json`);
    await writeFile(path, `${JSON.stringify(goal, null, 2)}\n`);
    paths.push(path);
  }
  await rpc.command("new_session");
  await rpc.command("set_model", { provider: "faux", modelId: "faux-agent" });
  await rpc.command("prompt", { message: "wrap up these goals" });
  // goal_complete asks the user by default: #2 is accepted, the reopened #1 declined.
  const accept = await rpc.dialog("confirm");
  assert.match(accept.title, /Accept goal #2/);
  rpc.respond(accept, { confirmed: true });
  const declined = await rpc.dialog("confirm");
  assert.match(declined.title, /Accept goal #1/);
  rpc.respond(declined, { confirmed: false });
  await rpc.wait((record) => record.type === "agent_settled");
  const text = (record) => record.result.content.map((part) => part.text).join("");
  const results = rpc.records.filter((record) => record.type === "tool_execution_end");
  assert.equal(results.length, 8, JSON.stringify(results));

  const [first, second, third] = await Promise.all(paths.map(async (path) => JSON.parse(await readFile(path, "utf8"))));
  // The blocked TODO is done with its evidence; every TODO done completed goal #1 …
  assert.equal(first.todos[1].status, "done");
  assert.equal(first.todos[1].evidence, "PR merged");
  assert.ok(Number.isFinite(Date.parse(first.todos[1].completedAt)));
  // … then: accepting it again is refused, it is reopened, the user declines, and it is accepted
  // without a dialog (the user had accepted it in the conversation).
  assert.equal(first.status, "done");
  // The review contract waited for goal_complete, which the user confirmed.
  assert.equal(second.status, "done");
  assert.equal(second.todos[0].evidence, "human reviewed");
  // A cancelled goal is not touched.
  assert.equal(third.status, "cancelled");
  assert.equal(third.todos[0].status, "pending");
  const outputs = results.map((record) => `${record.toolName}:${record.isError ? "error" : "ok"}:${text(record)}`);
  assert.ok(outputs.some((line) => line.startsWith("goal_todo:ok:") && line.includes("goal #1 is now done")), outputs.join("\n"));
  assert.ok(outputs.some((line) => line.startsWith("goal_todo:ok:") && line.includes("waits for goal_complete")), outputs.join("\n"));
  assert.ok(outputs.some((line) => line === "goal_complete:ok:Goal #2: done"), outputs.join("\n"));
  assert.ok(outputs.some((line) => line.startsWith("goal_complete:error:") && line.includes("already done")), outputs.join("\n"));
  assert.ok(outputs.some((line) => line === "goal_reopen:ok:Goal #1: pending"), outputs.join("\n"));
  assert.ok(outputs.some((line) => line.startsWith("goal_complete:error:") && line.includes("did not accept goal #1")), outputs.join("\n"));
  assert.ok(outputs.some((line) => line === "goal_complete:ok:Goal #1: done"), outputs.join("\n"));
  assert.ok(outputs.some((line) => line.startsWith("goal_todo:error:") && line.includes("cancelled")), outputs.join("\n"));
});
