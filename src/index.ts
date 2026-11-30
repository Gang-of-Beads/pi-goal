import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type SessionEntry } from "@earendil-works/pi-coding-agent";
import { resolve } from "node:path";
import { Type } from "typebox";
import { uuidv7 } from "@earendil-works/pi-ai";
import { GoalConflictError, GoalStorage, knownWorkspaces } from "./storage.ts";
import { parseGoalTemplate, readGoalTemplate, serializeGoalTemplate, validateApprovals, writeGoalTemplate, type Approval, type GoalTemplate } from "./sexp.ts";
import { listSnippets, saveSnippet, validateSnippetName, type GoalSnippet } from "./snippets.ts";
import { chooseMany, chooseOne, chooseYesNo } from "./choice.ts";
import { showGoalPicker, showTodoList, type PickerView } from "./picker.ts";
import { approvalSummary, goalListLabel, goalStatusText, sortGoals, statusCounts, statusHeader, LABELS, plain, runningWidget, statusBarText, statusDetails, statusSummary, TODO_LABELS, todoLine, todoListLines, todoNote, trackElapsed, type Paint } from "./status.ts";

/** Unfinished goals listed in the idle summary widget; the rest fold into one count line. */
const SUMMARY_LIMIT = 3;
/** Saved history entries per goal; older ones only grow the file, the newest tell the story. */
const HISTORY_LIMIT = 50;
const RUN_NOW = "Confirm and run now";
const RUN_LATER = "Confirm, run later from /goal";
const EDIT_TODOS = "Edit TODOs";
const CANCEL_PLAN = "Cancel";

export type GoalStatus = "clarifying" | "pending" | "running" | "paused" | "review" | "done" | "cancelled";
export type TodoStatus = "pending" | "running" | "blocked" | "done";
export interface GoalTodo {
  id: number;
  text: string;
  status: TodoStatus;
  completedAt?: string;
  evidence?: string;
}
export interface Goal {
  id: number;
  uuid?: string;
  workspace?: string;
  sessionId?: string;
  createdAt?: string;
  updatedAt?: string;
  history?: { at: string; status: GoalStatus; text: string; todos: GoalTodo[] }[];
  text: string;
  constraints?: string[];
  acceptance?: string[];
  objective?: GoalTemplate["objective"];
  benchmarks?: GoalTemplate["benchmarks"];
  checks?: GoalTemplate["checks"];
  reviewLoop?: GoalTemplate["reviewLoop"];
  status: GoalStatus;
  todos?: GoalTodo[];
  answers?: { question: string; answer: string }[];
  planConfirmed?: boolean;
  /** Execution time of finished runs in milliseconds; paused time is excluded. */
  elapsedMs?: number;
  /** Start of the current run while the goal is running. */
  runStartedAt?: string;
  /** Pi process running the current run, so another session can tell a live run from an abandoned one. */
  ownerPid?: number;
  /** High-impact actions with exact commands, listed for one-time approval at plan confirmation. */
  approvals?: Approval[];
  /** True only after the user confirmed the plan with these approvals; templates never set it. */
  approvalsConfirmed?: boolean;
}
interface GoalState {
  goals: Goal[];
  nextId: number;
}

const STATE_TYPE = "pi-goal-state";

export function buildGoalPrompt(goal: string): string {
  return [
    "Help me accomplish the following goal in the current project:",
    "",
    goal.trim(),
    "",
    "Understand the relevant context, make a concise plan when useful, and carry out the task using the available tools rather than only giving advice.",
    "Validate the result with appropriate checks. Report what was done, what was verified, and any remaining blockers; do not claim success without evidence.",
    "Ask for clarification when essential information is missing. Respect existing instructions and approval requirements; a goal is not blanket authorization for destructive or high-impact actions.",
  ].join("\n");
}

/** A pid that still exists. EPERM means alive, just owned by another user. */
function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** Error text without the redundant "Error: " prefix that String(error) adds. */
function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function restoreGoals(entries: readonly SessionEntry[], isAlive: (pid: number) => boolean = pidAlive): GoalState {
  let state: GoalState = { goals: [], nextId: 1 };
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== STATE_TYPE) continue;
    const data = entry.data as GoalState | undefined;
    if (!data || !Array.isArray(data.goals) || !Number.isSafeInteger(data.nextId) || data.nextId < 1) continue;
    if (!data.goals.every((goal) => goal && Number.isSafeInteger(goal.id) && goal.id > 0 &&
      typeof goal.text === "string" && goal.text.trim() && Object.hasOwn(LABELS, goal.status))) continue;
    const ids = data.goals.map((goal) => goal.id);
    if (new Set(ids).size !== ids.length || ids.some((id) => id >= data.nextId)) continue;
    if (!data.goals.every((goal) => [goal.constraints, goal.acceptance].every((items) => items === undefined || (Array.isArray(items) && items.every((item) => typeof item === "string" && item.trim()))))) continue;
    if (!data.goals.every((goal) => (goal.planConfirmed === undefined || typeof goal.planConfirmed === "boolean") &&
      (goal.answers === undefined || (Array.isArray(goal.answers) && goal.answers.every((item) => item && typeof item.question === "string" && typeof item.answer === "string"))) &&
      (goal.todos === undefined || (Array.isArray(goal.todos) && goal.todos.every((todo) => todo && Number.isSafeInteger(todo.id) && todo.id > 0 && typeof todo.text === "string" && todo.text.trim() &&
        ["pending", "running", "blocked", "done"].includes(todo.status) && (todo.completedAt === undefined || (typeof todo.completedAt === "string" && Number.isFinite(Date.parse(todo.completedAt)))) &&
        (todo.evidence === undefined || typeof todo.evidence === "string")) && new Set(goal.todos.map((todo) => todo.id)).size === goal.todos.length)))) continue;
    if (!data.goals.every((goal) => (goal.uuid === undefined || (typeof goal.uuid === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(goal.uuid))) &&
      [goal.createdAt, goal.updatedAt].every((time) => time === undefined || (typeof time === "string" && Number.isFinite(Date.parse(time)))) &&
      (goal.history === undefined || Array.isArray(goal.history)) &&
      (goal.elapsedMs === undefined || (typeof goal.elapsedMs === "number" && Number.isFinite(goal.elapsedMs) && goal.elapsedMs >= 0)) &&
      (goal.approvalsConfirmed === undefined || typeof goal.approvalsConfirmed === "boolean") &&
      (goal.approvals === undefined || (Array.isArray(goal.approvals) && (() => { try { validateApprovals(goal.approvals); return true; } catch { return false; } })())) &&
      (goal.runStartedAt === undefined || (typeof goal.runStartedAt === "string" && Number.isFinite(Date.parse(goal.runStartedAt)))) &&
      (goal.ownerPid === undefined || (Number.isSafeInteger(goal.ownerPid) && goal.ownerPid > 0)))) continue;
    try { for (const goal of data.goals) serializeGoalTemplate(templateFromGoal(goal)); }
    catch { continue; }
    state = structuredClone({ goals: data.goals, nextId: data.nextId });
  }
  // A saved running flag cannot resume work by itself after reload or branching, unless another
  // live session still runs it: such a goal stays untouched so save() writes nothing for it.
  for (const goal of state.goals) {
    // shortcut: a reused pid counts as the same owner; stale "running" then needs a manual pause.
    if (goal.status === "running" && goal.ownerPid !== undefined && goal.ownerPid !== process.pid && isAlive(goal.ownerPid)) continue;
    if (goal.status === "running") goal.status = "paused";
    for (const todo of goal.todos ?? []) if (todo.status === "running") todo.status = "pending";
    // An interrupted run (crash, killed process) ends at its last recorded update, not at reload time.
    if (goal.runStartedAt) trackElapsed(goal, Math.max(Date.parse(goal.runStartedAt), Date.parse(goal.updatedAt ?? goal.runStartedAt)));
  }
  return state;
}

/**
 * Validate goal files one at a time so a single bad file cannot hide every goal in a workspace.
 * Duplicate display IDs (e.g. from concurrent sessions) keep the earliest UUIDv7 and renumber later goals.
 */
export function validateGoals(goals: readonly Goal[]): { goals: Goal[]; nextId: number; errors: string[]; renumbered: string[] } {
  const valid: Goal[] = [];
  const errors: string[] = [];
  for (const goal of goals) {
    const id = goal?.id;
    const nextId = Number.isSafeInteger(id) && id > 0 ? id + 1 : 1;
    const [restored] = restoreGoals([{ type: "custom", customType: STATE_TYPE, data: { goals: [goal], nextId } } as SessionEntry]).goals;
    if (restored) valid.push(restored);
    else errors.push(`${goal?.uuid ?? "unknown"}.json: invalid goal data`);
  }
  let max = Math.max(0, ...valid.map((goal) => goal.id));
  const seen = new Set<number>();
  const renumbered: string[] = [];
  for (const goal of valid) {
    if (seen.has(goal.id)) {
      const previous = goal.id;
      goal.id = ++max;
      renumbered.push(`#${previous} → #${goal.id} (${goal.uuid})`);
    }
    seen.add(goal.id);
  }
  return { goals: valid, nextId: max + 1, errors, renumbered };
}

function templateFromGoal(goal: Goal): GoalTemplate {
  return {
    title: goal.text, constraints: goal.constraints ?? [], acceptance: goal.acceptance ?? [], todos: (goal.todos ?? []).map((todo) => todo.text),
    objective: goal.objective, benchmarks: goal.benchmarks, checks: goal.checks, reviewLoop: goal.reviewLoop,
    approvals: goal.approvals?.length ? goal.approvals : undefined,
  };
}

/** Approval list as shown to the user and the model: "1. action" then the exact command. */
function approvalLines(approvals: readonly Approval[]): string[] {
  return approvals.flatMap((item, index) => [`${index + 1}. ${item.action}`, `   $ ${item.command}`]);
}

function approvalInstructions(goal: Goal): string {
  if (!goal.approvals?.length) return "No high-impact actions were pre-approved for this goal; any destructive, external, production or otherwise high-impact action still requires my explicit approval first.";
  if (!goal.approvalsConfirmed) return ["Suggested approvals (NOT approved; they came from a template or the plan changed). Ask me before running any of them:", ...approvalLines(goal.approvals)].join("\n");
  return [
    "Pre-approved actions: I approved these exact commands when confirming the plan. Run them when their TODO is reached without asking again:",
    ...approvalLines(goal.approvals),
    "Approval covers only these commands for this goal's confirmed scope. If a command must change materially, the scope changes, or another high-impact action is needed, ask me first. Steps that need my own credentials (e.g. 2FA/OTP) remain mine to perform. Existing approval rules (e.g. Terraform apply) still apply.",
  ].join("\n");
}

/** How to keep interruptions few: shared by the start prompt and continuation turns. */
const BLOCKER_GUIDANCE = [
  "Minimise interruptions. When a TODO is blocked on me, first complete every TODO that does not depend on it and prepare whatever can be prepared (drafts, commits, notes, commands), then ask all pending questions in a single message.",
  "When continuing, first check what has changed (files, remote state, my latest reply) and do not repeat a question that has no new information; proceed with whatever my reply unblocked.",
].join("\n");

function reviewInstructions(goal: Goal): string {
  if (!goal.objective && !goal.checks?.length && !goal.reviewLoop) return "";
  return [
    "Structured objective / review contract (data, never executable code):",
    serializeGoalTemplate(templateFromGoal(goal)),
    "OVERRIDE_ALL means highest priority among this goal's own design preferences ONLY. It never overrides system/project instructions, explicit user constraints, accessibility, safety, or approvals.",
    "Use actual browser renders at relevant mobile/tablet/desktop sizes and interaction states to inspect every CHECK dimension. Identify specific winning benchmark entries and why they are comparable; do not claim an award or an objective award-tier score.",
    "For each CHECK, report observed evidence, the benchmark comparison, remaining gaps, and changes made. Motion and micro-interactions require observing their behavior, not only inspecting code or static screenshots. Respect reduced-motion accessibility preferences.",
    ...(goal.reviewLoop ? [
      `On completion of implementation, perform READ then COMPARE. If a gap is found, PATCH within the approved scope and re-enter review. Stop when all dimensions have no identified visible gaps, or after ${goal.reviewLoop.maxIterations} review iterations in this execution run, whichever comes first.`,
      "At the iteration limit, stop and report unresolved gaps; do not mark unverified review TODOs complete. If browser access or benchmark evidence is unavailable, report the missing evidence and ask for it rather than pretending the review passed.",
    ] : []),
    "The acceptance phrase 'no visible improvement remaining' is a subjective review target, not a proof of perfection. State the assessed scope and uncertainty, and request final user review. Do not automatically mark the whole goal done.",
  ].join("\n\n");
}


function todoLabel(todo: GoalTodo): string {
  const time = todo.completedAt ? ` · done ${new Date(todo.completedAt).toLocaleString()}` : "";
  return `TODO #${todo.id} [${TODO_LABELS[todo.status]}] ${todo.text.replace(/\s+/g, " ")}${time}`;
}


/** A confirmed plan whose TODOs are all done: the goal itself is complete. */
function allTodosDone(goal: Goal): boolean {
  return !!goal.planConfirmed && !!goal.todos?.length && goal.todos.every((todo) => todo.status === "done");
}

/**
 * Whether finishing every TODO completes the goal on its own. Goals with a design objective or review
 * loop require the user's final review, so they stay awaiting review until marked done by hand.
 */
function autoCompletes(goal: Goal): boolean {
  return allTodosDone(goal) && !goal.objective && !goal.reviewLoop;
}

export default function goalExtension(pi: ExtensionAPI) {
  let state: GoalState = { goals: [], nextId: 1 };
  let activeId: number | undefined;
  let planningId: number | undefined;
  /** Goal confirmed with "run now"; started once the planning run settles. */
  let autoStartId: number | undefined;
  /**
   * Goal whose run ended with unfinished TODOs (usually waiting on my reply). My next ordinary message
   * continues it, once; a run that does not work on the goal does not re-arm this.
   */
  let resumableId: number | undefined;
  /** Goal continued by the current turn; its context is injected before the agent starts. */
  let continuingId: number | undefined;
  /** Whether the active run started from start() or updated a TODO, i.e. actually worked on the goal. */
  let runWorked = false;
  let runFailed = false;
  let generation = 0;
  let panelOpen = false;
  let storage: GoalStorage | undefined;
  /** Storages of other workspaces, primed by a load so a foreign write is conflict-checked too. */
  const foreignStorages = new Map<string, GoalStorage>();
  let storageError: string | undefined;
  let persisted = new Map<string, string>();

  let ticker: ReturnType<typeof setInterval> | undefined;
  let tickerCtx: ExtensionContext | undefined;

  function stopTicker() {
    if (ticker) clearInterval(ticker);
    ticker = undefined;
    tickerCtx = undefined;
  }

  /** Theme colors in the TUI only; RPC clients and plain-text output never receive escape codes. */
  function paintFor(ctx: ExtensionContext): Paint {
    return ctx.mode === "tui" ? (color, text) => ctx.ui.theme.fg(color, text) : plain;
  }

  /** The goal my next message would continue, if it is still waiting for review with unfinished TODOs. */
  function resumableGoal(): Goal | undefined {
    const goal = state.goals.find((item) => item.id === resumableId);
    return goal && goal.status === "review" && goal.planConfirmed && goal.todos?.some((todo) => todo.status !== "done") ? goal : undefined;
  }

  function refresh(ctx: ExtensionContext) {
    if (!ctx.hasUI) return;
    const paint = paintFor(ctx);
    const running = state.goals.find((goal) => goal.status === "running" && goal.id === activeId);
    const resumable = running ? undefined : resumableGoal();
    ctx.ui.setStatus("pi-goal", running ? statusBarText(running, undefined, paint)
      : resumable ? paint("warning", `↩ the next message resumes goal #${resumable.id} · /goal pause cancels it`) : undefined);
    if (running) {
      // Elapsed time is shown in minutes, so a once-a-minute repaint keeps it current.
      tickerCtx = ctx;
      ticker ??= setInterval(() => {
        try { if (tickerCtx) refresh(tickerCtx); } catch { stopTicker(); }
      }, 60_000);
      ticker.unref?.();
      ctx.ui.setWidget("pi-goal", runningWidget(running, undefined, paint));
      return;
    }
    stopTicker();
    // Only unfinished goals are listed (active and recently updated first); done / cancelled
    // ones are just counted, so the widget stays small and active work is never folded away.
    const goals = sortGoals(state.goals);
    const open = goals.filter((goal) => goal.status !== "done" && goal.status !== "cancelled");
    const shown = open.slice(0, SUMMARY_LIMIT);
    const hidden = goals.filter((goal) => !shown.includes(goal));
    // The header already counts every status, so the fold line only says how many are not listed;
    // with nothing unfinished the header alone says so.
    ctx.ui.setWidget("pi-goal", goals.length ? [
      `Goals · ${goals.length} goals · ${statusCounts(goals, paint)}${shown.length ? "" : " · all finished"} · /goal to manage`,
      ...shown.map((goal) => goalListLabel(goal, paint, 40)),
      ...(shown.length && hidden.length ? [paint("dim", `… ${hidden.length} more not listed`)] : []),
    ] : undefined);
  }

  /**
   * The storage a goal belongs to: its own workspace's, not the session's. A goal adopted from
   * another project must be written back where it came from, or the two projects end up with two
   * copies of one goal and edit them apart.
   */
  function storageForGoal(goal: Goal, ctx: ExtensionContext): GoalStorage {
    if (!goal.workspace || resolve(goal.workspace) === resolve(ctx.cwd)) {
      storage ??= new GoalStorage(getAgentDir(), ctx.cwd);
      return storage;
    }
    const key = resolve(goal.workspace);
    let foreign = foreignStorages.get(key);
    if (!foreign) {
      foreign = new GoalStorage(getAgentDir(), key);
      // Prime the conflict baseline; an unreadable directory surfaces on the write.
      try { foreign.load(); } catch { /* keep the empty baseline */ }
      foreignStorages.set(key, foreign);
    }
    return foreign;
  }

  function save(ctx: ExtensionContext) {
    if (storageError) throw new Error(storageError);
    for (const goal of state.goals) {
      goal.uuid ??= uuidv7();
      goal.createdAt ??= new Date().toISOString();
      trackElapsed(goal);
      const content = JSON.stringify(goal);
      if (persisted.get(goal.uuid) === content) continue;
      goal.updatedAt = new Date().toISOString();
      (goal.history ??= []).push({ at: goal.updatedAt, status: goal.status, text: goal.text, todos: structuredClone(goal.todos ?? []) });
      if (goal.history.length > HISTORY_LIMIT) goal.history = goal.history.slice(-HISTORY_LIMIT);
      try { storageForGoal(goal, ctx).write(goal); } catch (error) {
        // A conflict re-reads the file, so the next save can proceed; anything else is latched.
        if (!(error instanceof GoalConflictError)) storageError = errorMessage(error);
        throw error;
      }
      persisted.set(goal.uuid, JSON.stringify(goal));
    }
    refresh(ctx);
  }

  function restore(ctx: ExtensionContext) {
    generation++;
    activeId = undefined;
    planningId = undefined;
    autoStartId = undefined;
    resumableId = undefined;
    continuingId = undefined;
    runFailed = false;
    storage = new GoalStorage(getAgentDir(), ctx.cwd);
    foreignStorages.clear();
    storageError = undefined;
    persisted = new Map();
    try {
      const loaded = storage.load();
      for (const goal of loaded.goals) goal.workspace ??= resolve(ctx.cwd);
      const validated = validateGoals(loaded.goals);
      state = { goals: validated.goals, nextId: validated.nextId };
      for (const goal of loaded.goals) if (goal.uuid) persisted.set(goal.uuid, JSON.stringify(goal));
      for (const error of [...loaded.errors, ...validated.errors]) ctx.ui.notify(`Invalid goal file, skipped (the file is untouched; fix it by hand):${error}`, "warning");
      if (validated.renumbered.length) ctx.ui.notify(`Duplicate goal ids, renumbered:${validated.renumbered.join("，")}`, "warning");
      save(ctx);
    } catch (error) {
      state = { goals: [], nextId: 1 };
      storageError = errorMessage(error);
      ctx.ui.notify(`Failed to load goals: ${storageError}`, "error");
    }
    refresh(ctx);
  }
  pi.on("session_start", (_event, ctx) => restore(ctx));

  /**
   * Another session in the same workspace may have created goals since this session loaded.
   * Reusing their display ID would make every later load reject the whole workspace.
   */
  function allocateId(ctx: ExtensionContext): number {
    if (storageError) throw new Error(storageError);
    storage ??= new GoalStorage(getAgentDir(), ctx.cwd);
    const id = Math.max(state.nextId, storage.maxId() + 1);
    state.nextId = id + 1;
    return id;
  }

  function add(text: string, ctx: ExtensionContext): Goal | undefined {
    const now = new Date().toISOString();
    // Reject text that could not be reloaded later (e.g. over the 64 KiB template limit).
    try { serializeGoalTemplate(templateFromGoal({ id: 1, text: text.trim(), status: "clarifying" })); } catch (error) {
      ctx.ui.notify(`Invalid goal text, not created: ${String(error)}`, "warning");
      return undefined;
    }
    const goal: Goal = { id: allocateId(ctx), uuid: uuidv7(), workspace: resolve(ctx.cwd), sessionId: ctx.sessionManager.getSessionId(), createdAt: now, updatedAt: now, text: text.trim(), status: "clarifying", todos: [], answers: [], planConfirmed: false };
    state.goals.push(goal);
    save(ctx);
    return goal;
  }

  /** A turn can only start when a model with configured credentials is selected. */
  function modelReady(ctx: ExtensionContext): boolean {
    return !!ctx.model && ctx.modelRegistry.hasConfiguredAuth(ctx.model);
  }

  function start(goal: Goal, ctx: ExtensionContext): boolean {
    if (!ctx.isIdle() || activeId !== undefined) {
      ctx.ui.notify("The AI is running; wait for it, or pause the current goal first.", "warning");
      return false;
    }
    if (!goal.planConfirmed || !goal.todos?.length) return clarify(goal, ctx);
    if (!modelReady(ctx)) {
      ctx.ui.notify("No usable model selected (or missing credentials); the goal cannot run.", "warning");
      return false;
    }
    const previousStatus = goal.status;
    planningId = undefined;
    resumableId = undefined;
    goal.status = "running";
    goal.ownerPid = process.pid;
    activeId = goal.id;
    runFailed = false;
    runWorked = true;
    save(ctx);
    try {
      const prompt = `${buildGoalPrompt(goal.text)}\n\n${reviewInstructions(goal)}\n\n${approvalInstructions(goal)}\n\n${BLOCKER_GUIDANCE}\n\nGoal ID: ${goal.id}\nConfirmed TODOs:\n${goal.todos.map(todoLabel).join("\n")}\nClarifications:\n${JSON.stringify(goal.answers ?? [])}\nConstraints: ${JSON.stringify(goal.constraints ?? [])}\nAcceptance criteria: ${JSON.stringify(goal.acceptance ?? [])}\nUse goal_todo to mark each TODO running, blocked, or done as work progresses. For done, include concrete verification evidence; the plugin records the completion time. Do not mark TODOs complete merely because the agent turn ends.`;
      pi.sendUserMessage(previousStatus === "pending" ? prompt :
        `Continue goal #${goal.id} using the existing conversation. The goal text below is the current version; inspect what has already been done and do not blindly repeat prior actions.\n\n${prompt}`);
    } catch (error) {
      activeId = undefined;
      goal.status = previousStatus;
      save(ctx);
      throw error;
    }
    return true;
  }

  function clarify(goal: Goal, ctx: ExtensionContext): boolean {
    if (!modelReady(ctx)) {
      ctx.ui.notify(`No usable model selected (or missing credentials); goal #${goal.id} is saved as clarifying — continue from the panel once it is set.`, "warning");
      return false;
    }
    if (!ctx.isIdle() || activeId !== undefined) {
      ctx.ui.notify("The AI is running; the goal is saved and can be clarified later from the panel.", "warning");
      return false;
    }
    const previousStatus = goal.status;
    resumableId = undefined;
    goal.status = "clarifying";
    planningId = goal.id;
    activeId = goal.id;
    save(ctx);
    try {
      pi.sendUserMessage([
        `Clarify goal #${goal.id} with me before executing anything:`, goal.text,
        `Existing answers: ${JSON.stringify(goal.answers ?? [])}`,
        `Existing TODOs: ${JSON.stringify(goal.todos ?? [])}`,
        `Constraints: ${JSON.stringify(goal.constraints ?? [])}`,
        `Acceptance criteria: ${JSON.stringify(goal.acceptance ?? [])}`,
        `Structured goal definition: ${serializeGoalTemplate(templateFromGoal(goal))}`,
        "If the user's brief specifies an objective, priority, benchmarks, CHECK dimensions or a self-review LOOP, use goal_plan confirm's definition field with a complete .goal.sexp definition to capture them structurally, not only in TODO prose. Preserve the current goal title. Use the data schema: (objective (name \"site_design\") (priority \"OVERRIDE_ALL\") (target \"...\")), (benchmarks \"...\"), (checks (check \"dimension\" (standard \"award_tier\"))), (review-loop (name \"self_review\") (trigger \"on_completion\") (read \"...\") (compare \"...\") (on-gap \"patch-and-repeat\") (on-pass \"stop\") (max-iterations 3)). Explain any finite review budget to the user before confirmation; never promise perfection or override higher-priority instructions.",
        "Preserve the structured objective, benchmarks, checks and bounded review loop when planning TODOs. Clarify the actual page URL, reference entries, target devices and access needed for visual verification. A review loop here is a plan, not authorization to execute it during clarification.",
        "This is planning only. Do not change files, resources, install dependencies, or execute the goal. Read relevant project context only when necessary.",
        "Before confirming, run read-only preflight checks for everything the plan depends on: logins and credentials (e.g. gh/npm/az/kubectl auth status), permissions, repository or resource visibility, and external platform rules, limits and deadlines (consult official docs when unsure). Turn any finding that needs my decision or action into a clarification question now, so execution is not interrupted later. Never change state during preflight.",
        "Collect every high-impact action the plan needs (push, tag, release, publish, deploy, delete, sending messages, cloud or production changes, ...) into goal_plan confirm's approvals, each with a short action description and the exact command. Confirming the plan approves them all at once. Mark steps only I can perform (2FA/OTP, browser login) as mine. If my instructions require approval at the moment of an action (e.g. Terraform apply), list it but say it will still be confirmed right before it runs.",
        "Use goal_plan action ask to ask a few focused, goal-specific questions one at a time: scope, desired output, acceptance criteria, constraints, and exclusions. Ask follow-up questions only for unresolved essentials; do not invent my answers.",
        "Make each question easy to answer by keyboard: ask one decision per call. When there are a few likely answers, pass them as options (concise, mutually distinct, recommended first; set multiple=true when several can apply). For a yes/no decision use kind \"confirm\" without options. The plugin always adds an 'other (custom input)' choice, so do not add one yourself. Use plain free-text questions only when answers cannot be enumerated.",
        "After clarification, use goal_plan action confirm with a concrete ordered TODO list including acceptance/verification steps, plus constraints and acceptance arrays reflecting my confirmed answers. The plugin will let me review/edit and choose to start execution now or later. Never execute the plan yourself in this turn, even after confirmation; if I choose to run now, the plugin starts execution in a new turn. If a dialog is cancelled, stop planning until I ask to continue. Preserve existing instructions and approval boundaries.",
      ].join("\n\n"));
    } catch (error) {
      activeId = undefined;
      planningId = undefined;
      goal.status = previousStatus;
      save(ctx);
      throw error;
    }
    return true;
  }

  pi.registerTool({
    name: "goal_plan",
    label: "Goal planning",
    description: "Interactively clarify a goal and confirm its TODO plan. Use only for the goal currently being clarified. ask opens a question dialog: with options the user picks by keyboard (multiple=true for a checklist), kind=\"confirm\" asks yes/no, otherwise free text; an 'other (custom input)' choice is always added. confirm opens a TODO review where the user confirms and chooses to run now or later. Never execute a goal yourself during planning.",
    exposure: "model-only",
    parameters: Type.Object({
      goalId: Type.Integer({ minimum: 1 }),
      action: Type.Union([Type.Literal("ask"), Type.Literal("confirm")]),
      question: Type.Optional(Type.String()),
      options: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, description: "ask only: candidate answers chosen by keyboard. Do not include an 'other' option; the plugin adds it." })),
      multiple: Type.Optional(Type.Boolean({ description: "ask only: allow selecting several options." })),
      kind: Type.Optional(Type.Union([Type.Literal("text"), Type.Literal("confirm")], { description: "ask only: confirm asks a yes/no question; text (default) uses options when given, otherwise free text." })),
      todos: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
      constraints: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      acceptance: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
      definition: Type.Optional(Type.String({ description: "Optional full data-only .goal.sexp definition, preserving the current title and any structured objective, benchmarks, checks and bounded review loop requested by the user." })),
      approvals: Type.Optional(Type.Array(Type.Object({
        action: Type.String({ minLength: 1, description: "What the action does and why, e.g. 'Publish v0.1.3 to npm via GitHub Release'." }),
        command: Type.String({ minLength: 1, description: "The exact command to run." }),
      }), { description: "confirm only: every high-impact action (push, release, publish, deploy, delete, external messages, ...) the plan needs, with exact commands. Confirming the plan approves them all at once." })),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      const goal = state.goals.find((item) => item.id === params.goalId);
      if (!goal || planningId !== goal.id || goal.status !== "clarifying") throw new Error("Goal is not currently being clarified.");
      if (!ctx.hasUI) throw new Error("Interactive planning requires a UI. Resume clarification in interactive Pi or an RPC client supporting dialogs.");
      const currentGeneration = generation;
      const valid = () => !signal?.aborted && generation === currentGeneration && planningId === goal.id && goal.status === "clarifying";
      const stopped = () => {
        if (valid()) planningId = undefined;
        return { content: [{ type: "text" as const, text: "Planning stopped. Do not execute or ask more questions until the user resumes." }], details: undefined };
      };
      if (params.action === "ask") {
        const question = params.question?.trim();
        if (!question) throw new Error("A question is required.");
        const title = `Goal #${goal.id} · ${question}`;
        let answer: string | undefined;
        if (params.kind === "confirm") answer = await chooseYesNo(ctx, title);
        else if (params.options?.length && params.multiple) answer = (await chooseMany(ctx, title, params.options))?.join("；");
        else if (params.options?.length) answer = await chooseOne(ctx, title, params.options);
        else answer = await ctx.ui.editor(title);
        if (!valid() || !answer?.trim()) return stopped();
        (goal.answers ??= []).push({ question, answer: answer.trim() });
        save(ctx);
        return { content: [{ type: "text", text: answer.trim() }], details: undefined };
      }
      if (!params.todos?.length || params.todos.some((text) => !text.trim())) throw new Error("A nonempty TODO list is required.");
      const definition = params.definition === undefined ? templateFromGoal(goal) : parseGoalTemplate(params.definition);
      if (definition.title !== goal.text) throw new Error("The proposed definition must preserve the current goal title.");
      const constraints = params.constraints?.map((text) => text.trim()) ?? definition.constraints;
      const acceptance = params.acceptance?.map((text) => text.trim()) ?? definition.acceptance;
      if ([...constraints, ...acceptance].some((text) => !text)) throw new Error("Constraints and acceptance criteria must not be blank.");
      const approvals = validateApprovals(params.approvals ?? definition.approvals ?? []);
      const approvalText = approvals.length
        ? ["Approvals (confirming the plan approves all of these; nothing more is asked while it runs — anything outside the list or out of scope is still asked):", ...approvalLines(approvals)].join("\n")
        : "Approvals: none. High-impact actions during the run are still asked individually.";
      let texts = params.todos.map((text) => text.trim());
      let choice: string | undefined;
      // One keyboard step: the first option (run now) is the default cursor position.
      for (;;) {
        choice = await ctx.ui.select(`Confirm the ${texts.length} TODOs of goal #${goal.id}?\n\n${approvalText}\n\n${serializeGoalTemplate({ ...definition, approvals: undefined, constraints, acceptance, todos: texts })}`, [RUN_NOW, RUN_LATER, EDIT_TODOS, CANCEL_PLAN], { blockedKind: "permission" });
        if (!valid() || !choice || choice === CANCEL_PLAN) return stopped();
        if (choice !== EDIT_TODOS) break;
        const edited = await ctx.ui.editor(`Goal #${goal.id} · edit TODOs (one per line)`, texts.join("\n"));
        if (!valid()) return stopped();
        const lines = edited?.split("\n").map((text) => text.trim()).filter(Boolean) ?? [];
        if (lines.length) texts = lines;
        else ctx.ui.notify("TODO left unchanged (the edit was cancelled or empty).", "info");
      }
      goal.todos = texts.map((text, index) => ({ id: index + 1, text, status: "pending" }));
      goal.constraints = constraints;
      goal.acceptance = acceptance;
      goal.objective = definition.objective;
      goal.benchmarks = definition.benchmarks;
      goal.checks = definition.checks;
      goal.reviewLoop = definition.reviewLoop;
      // Confirming the plan is the user's one-time approval of the listed actions.
      goal.approvals = approvals.length ? approvals : undefined;
      goal.approvalsConfirmed = approvals.length > 0;
      goal.planConfirmed = true;
      goal.status = "pending";
      planningId = undefined;
      save(ctx);
      if (choice === RUN_NOW) {
        autoStartId = goal.id;
        return { content: [{ type: "text", text: "TODO plan confirmed and saved. The user chose to run it now: the plugin starts execution automatically in a new turn after this one. End this turn now with a brief acknowledgement; do not start any task work here." }], details: undefined };
      }
      return { content: [{ type: "text", text: "TODO plan confirmed and saved. Stop here; the user will start execution from /goal. Do not execute any tasks now." }], details: undefined };
    },
  });

  pi.registerTool({
    name: "goal_todo",
    label: "Goal TODO",
    description: "Update a confirmed TODO: of the goal this run executes, or of a goal awaiting review, paused, pending or done when no goal is running (e.g. a blocked TODO the user has since resolved). done requires verification evidence; completion time is recorded by the plugin. A goal whose TODOs are then all done completes as after a run. Never update cancelled goals or claim completion without evidence.",
    parameters: Type.Object({
      goalId: Type.Integer({ minimum: 1 }),
      todoId: Type.Integer({ minimum: 1 }),
      status: Type.Union([Type.Literal("pending"), Type.Literal("running"), Type.Literal("blocked"), Type.Literal("done")]),
      evidence: Type.Optional(Type.String()),
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      if (signal?.aborted) throw new Error("Execution aborted.");
      const running = state.goals.find((item) => item.id === params.goalId && activeId === item.id && item.status === "running");
      const goal = running ?? findGoal(`#${params.goalId}`, ctx);
      if (!goal) throw new Error(`No goal #${params.goalId} here. Use goal_status to see this project's goals.`);
      if (!goal.planConfirmed || !goal.todos?.length) throw new Error(`Goal #${goal.id} has no confirmed plan; use goal_plan.`);
      if (!running) {
        // Outside its own run: only a goal at rest, and never while another goal runs here.
        if (goal.status === "cancelled") throw new Error(`Goal #${goal.id} is cancelled; reopen it with goal_reopen first.`);
        if (goal.status === "running" || activeId !== undefined) {
          throw new Error(`Goal #${goal.id} cannot be updated while a goal is running (${activeId === undefined ? "in another live session" : `#${activeId} here`}); pause it first.`);
        }
      }
      const todo = goal.todos.find((item) => item.id === params.todoId);
      if (!todo) throw new Error("TODO not found.");
      if (params.status === "done" && !params.evidence?.trim()) throw new Error("Verification evidence is required to complete a TODO.");
      if (running) runWorked = true;
      todo.completedAt = params.status === "done" ? (todo.status === "done" ? todo.completedAt ?? new Date().toISOString() : new Date().toISOString()) : undefined;
      todo.status = params.status;
      todo.evidence = params.evidence?.trim() || undefined;
      let note = "";
      if (!running) {
        // The same rules as marking TODOs in the panel.
        if (goal.status === "done" && todo.status !== "done") {
          goal.status = "pending";
          note = ` Goal #${goal.id} reopened (pending).`;
        } else if (goal.status !== "done" && autoCompletes(goal)) {
          goal.status = "done";
          if (resumableId === goal.id) resumableId = undefined;
          note = ` Every TODO is done: goal #${goal.id} is now done.`;
        } else if (allTodosDone(goal) && goal.status !== "done") {
          note = ` Every TODO is done; goal #${goal.id} has a review contract, so it waits for goal_complete.`;
        }
      }
      save(ctx);
      return { content: [{ type: "text", text: `${todoLabel(todo)}${note}` }], details: structuredClone(todo) };
    },
  });

  /** Shared by the lifecycle tools: resolve `#id` / `<folder>#id` and report why a goal may not move. */
  function goalForTool(spec: string, ctx: ExtensionContext): Goal {
    const goal = findGoal(spec, ctx);
    if (!goal) throw new Error(`No goal ${spec} here. Use goal_status to see this project's goals.`);
    return goal;
  }

  pi.registerTool({
    name: "goal_status",
    label: "Goal status",
    description: "Read goal status, TODOs and whether a live run owns the goal, for this project's goal `id` or another project's `folder#id`. Call it before starting, pausing or cancelling so the transition is legal.",
    parameters: Type.Object({ id: Type.Optional(Type.String({ description: "Goal `#id`, or `project#id` for another project. Omit for this project's running or unfinished goals." })) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const goal = params.id === undefined ? undefined : goalForTool(params.id, ctx);
      const live = goal?.status === "running" && goal.ownerPid !== undefined && goal.ownerPid !== process.pid && pidAlive(goal.ownerPid);
      const text = goal === undefined
        ? statusSummary(state.goals.filter((item) => item.sessionId === ctx.sessionManager.getSessionId()), undefined, plain)
        : statusDetails(goal, undefined, plain);
      return { content: [{ type: "text", text: `${text}${live ? "\nOwned by another live session." : ""}` }], details: goal === undefined ? undefined : structuredClone(goal) };
    },
  });

  pi.registerTool({
    name: "goal_run",
    label: "Goal run",
    description: "Start or continue a confirmed goal, the same transition `/goal run` makes. Refuses when a turn is already running, the plan is unconfirmed (use goal_plan) or a live session owns the goal.",
    parameters: Type.Object({ id: Type.String({ description: "Goal `#id`, or `project#id` for another project." }) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const goal = goalForTool(params.id, ctx);
      if (goal.status === "running" && goal.ownerPid !== undefined && goal.ownerPid !== process.pid && pidAlive(goal.ownerPid)) {
        throw new Error(`Goal ${params.id} is owned by another live session; pause it there or wait.`);
      }
      directAction(goal, "run", ctx);
      return { content: [{ type: "text", text: `Goal ${params.id}: ${goal.status}` }], details: { status: goal.status } };
    },
  });

  pi.registerTool({
    name: "goal_pause",
    label: "Goal pause",
    description: "Pause a running goal. Its in-flight turn is aborted and running TODOs go back to pending, as `/goal pause` does.",
    parameters: Type.Object({ id: Type.String({ description: "Goal `#id`, or `project#id` for another project." }) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const goal = goalForTool(params.id, ctx);
      if (goal.status !== "running" && activeId !== goal.id) throw new Error(`Goal ${params.id} is not running (${goal.status}).`);
      pause(goal, ctx);
      return { content: [{ type: "text", text: `Goal ${params.id}: paused` }], details: { status: goal.status } };
    },
  });

  pi.registerTool({
    name: "goal_cancel",
    label: "Goal cancel",
    description: "Cancel a goal, keeping its completed work; with rollback it also sends the rollback turn `/goal` offers. Refuses when another turn is running.",
    parameters: Type.Object({
      id: Type.String({ description: "Goal `#id`, or `project#id` for another project." }),
      rollback: Type.Optional(Type.Boolean({ description: "Also roll back the operations attributable to this goal." })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const goal = goalForTool(params.id, ctx);
      if (goal.status === "cancelled") throw new Error(`Goal ${params.id} is already cancelled.`);
      const cancelled = await cancel(goal, ctx, () => true, params.rollback === true);
      if (!cancelled) throw new Error(`Goal ${params.id} was not cancelled (the choice dialog was closed).`);
      return { content: [{ type: "text", text: `Goal ${params.id}: cancelled${params.rollback === true ? ", rollback requested" : ""}` }], details: { status: goal.status } };
    },
  });

  pi.registerTool({
    name: "goal_complete",
    label: "Goal complete",
    description: "Accept a goal as done once every TODO is done (with evidence), as the panel's Mark complete does; needed for goals with a review contract, which never complete on their own. By default the user confirms in a dialog. Pass confirm: false only when the user has already accepted this goal in the conversation.",
    parameters: Type.Object({
      id: Type.String({ description: "Goal `#id`, or `project#id` for another project." }),
      confirm: Type.Optional(Type.Boolean({ description: "Ask the user in a dialog first (default true)." })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const goal = goalForTool(params.id, ctx);
      if (goal.status === "done") throw new Error(`Goal ${params.id} is already done.`);
      if (goal.status === "cancelled") throw new Error(`Goal ${params.id} is cancelled; reopen it with goal_reopen first.`);
      if (goal.status === "running" || activeId !== undefined) throw new Error(`Goal ${params.id} cannot be completed while a goal is running; pause it first.`);
      if (!allTodosDone(goal)) {
        const open = (goal.todos ?? []).filter((todo) => todo.status !== "done").map((todo) => `#${todo.id}`);
        throw new Error(goal.planConfirmed && goal.todos?.length
          ? `Goal ${params.id} still has unfinished TODOs (${open.join(", ")}); mark them with goal_todo and evidence first.`
          : `Goal ${params.id} has no confirmed plan to complete.`);
      }
      if (params.confirm !== false) {
        if (!ctx.hasUI) throw new Error("Confirming needs a UI; pass confirm: false only if the user already accepted the goal in the conversation.");
        const accepted = await ctx.ui.confirm(`Accept goal #${goal.id}?`, `${goal.text.split("\n")[0]}\n\nEvery TODO is done. Accepting marks the goal complete; it can still be reopened afterwards.`);
        if (!accepted) throw new Error(`The user did not accept goal ${params.id}; it stays ${goal.status}.`);
      }
      if (resumableId === goal.id) resumableId = undefined;
      goal.status = "done";
      save(ctx);
      return { content: [{ type: "text", text: `Goal ${params.id}: done` }], details: { status: goal.status } };
    },
  });

  pi.registerTool({
    name: "goal_reopen",
    label: "Goal reopen",
    description: "Reopen a done or cancelled goal, as the panel's Reopen does: pending with a confirmed plan, otherwise clarifying. TODOs keep their state; run it again with goal_run.",
    parameters: Type.Object({ id: Type.String({ description: "Goal `#id`, or `project#id` for another project." }) }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      const goal = goalForTool(params.id, ctx);
      if (goal.status !== "done" && goal.status !== "cancelled") throw new Error(`Goal ${params.id} is ${goal.status}, not done or cancelled.`);
      if (activeId !== undefined) throw new Error(`Goal ${params.id} cannot be reopened while goal #${activeId} is running; pause it first.`);
      goal.status = goal.planConfirmed ? "pending" : "clarifying";
      save(ctx);
      return { content: [{ type: "text", text: `Goal ${params.id}: ${goal.status}` }], details: { status: goal.status } };
    },
  });

  function pause(goal: Goal, ctx: ExtensionContext) {
    if (resumableId === goal.id) resumableId = undefined;
    goal.status = "paused";
    if (planningId === goal.id) planningId = undefined;
    for (const todo of goal.todos ?? []) if (todo.status === "running") todo.status = "pending";
    save(ctx);
    // Keep activeId until settlement to avoid attributing an old run to a new goal.
    if (activeId === goal.id) ctx.abort();
  }

  pi.on("agent_before_settle", (event) => {
    if (activeId !== undefined) runFailed = event.outcome === "error";
  });
  pi.on("agent_settled", (event, ctx) => {
    const goal = state.goals.find((item) => item.id === activeId);
    activeId = undefined;
    if (!goal) return;
    if (goal.status === "clarifying") {
      if (planningId === goal.id) planningId = undefined;
      return;
    }
    if (autoStartId === goal.id) {
      autoStartId = undefined;
      if (goal.status !== "pending" || !goal.planConfirmed) return;
      // Prompts sent while settling are deferred by Pi until the planning run has fully ended.
      if (event.aborted || runFailed) ctx.ui.notify(`Goal #${goal.id} is confirmed, but the planning run was interrupted and it did not start; start it from /goal.`, "warning");
      else start(goal, ctx);
      return;
    }
    if (continuingId === goal.id) continuingId = undefined;
    if (goal.status !== "running") return;
    for (const todo of goal.todos ?? []) if (todo.status === "running") todo.status = "pending";
    goal.status = event.aborted || runFailed ? "paused" : "review";
    // Every TODO done (each with verification evidence): mark the goal done; it can be reopened.
    if (goal.status === "review" && autoCompletes(goal)) {
      goal.status = "done";
      ctx.ui.notify(`Every TODO of goal #${goal.id} is done, so it was marked complete; reopen it from /goal to continue.`, "info");
    }
    // Unfinished work after a run that worked on the goal: my next message continues it (once).
    resumableId = goal.status === "review" && runWorked && goal.todos?.some((todo) => todo.status !== "done") ? goal.id : undefined;
    runWorked = false;
    save(ctx);
  });

  /**
   * Continue the resumable goal with my next ordinary message (not a command or shell escape), so a
   * reply to a blocking question resumes execution and goal_todo works without another /goal step.
   */
  pi.on("input", (event, ctx) => {
    if (event.source === "extension" || event.streamingBehavior || /^[/!]/.test(event.text.trim())) return;
    const goal = resumableGoal();
    resumableId = undefined;
    if (!goal || activeId !== undefined || !ctx.isIdle()) { if (!goal) refresh(ctx); return; }
    goal.status = "running";
    goal.ownerPid = process.pid;
    activeId = goal.id;
    continuingId = goal.id;
    runFailed = false;
    runWorked = false;
    save(ctx);
  });

  pi.on("before_agent_start", () => {
    const goal = state.goals.find((item) => item.id === continuingId && item.status === "running");
    if (!goal) return;
    return {
      message: {
        customType: "pi-goal-continue",
        display: false,
        content: [
          `[pi-goal] This turn continues goal #${goal.id}, which ended its previous run with unfinished TODOs. If my message answers or unblocks it, continue the goal and use goal_todo; if it is unrelated, handle my message and leave the goal's TODOs unchanged.`,
          `Goal: ${goal.text}`,
          `TODOs:\n${(goal.todos ?? []).map(todoLabel).join("\n")}`,
          approvalInstructions(goal),
          BLOCKER_GUIDANCE,
        ].join("\n\n"),
        details: { goalId: goal.id },
      },
    };
  });
  pi.on("session_shutdown", (_event, ctx) => {
    const goal = state.goals.find((item) => item.id === activeId);
    if (goal?.status === "running" || goal?.status === "clarifying") {
      goal.status = "paused";
      save(ctx);
    }
    activeId = undefined;
    autoStartId = undefined;
    resumableId = undefined;
    continuingId = undefined;
    stopTicker();
    generation++;
  });

  async function cancel(goal: Goal, ctx: ExtensionContext, isCurrent: () => boolean, decide?: boolean): Promise<boolean> {
    let rollback = decide ?? false;
    if (decide === undefined) {
      const choice = await ctx.ui.select(`Cancel goal #${goal.id}: roll back everything it did?`, [
        "Cancel goal, keep what was done",
        "Cancel goal and roll back",
        "Back",
      ], { blockedKind: "permission" });
      if (!isCurrent() || !choice || choice === "Back") return false;
      rollback = choice === "Cancel goal and roll back";
    }
    if (rollback && activeId !== goal.id && (!ctx.isIdle() || activeId !== undefined)) {
      ctx.ui.notify("Another task is running; a rollback cannot start safely. Wait for it to finish and retry.", "warning");
      return false;
    }
    const wasActive = activeId === goal.id;
    if (planningId === goal.id) planningId = undefined;
    for (const todo of goal.todos ?? []) if (todo.status === "running") todo.status = "pending";
    goal.status = "cancelled";
    save(ctx);
    if (wasActive) ctx.abort();
    if (!rollback) return false;

    // Command-only wait: finish in-flight tool calls before examining their effects.
    // A tool context has no waitForIdle; there the rollback turn simply starts on the next turn.
    const waitForIdle = (ctx as { waitForIdle?: () => Promise<void> }).waitForIdle;
    if (wasActive && waitForIdle) await waitForIdle.call(ctx);
    if (!isCurrent()) return true;
    if (!ctx.isIdle() || activeId !== undefined) {
      ctx.ui.notify("Goal cancelled, but the AI is not idle yet; no rollback started. Retry from the goal panel later.", "warning");
      return true;
    }
    pi.sendUserMessage([
      `Goal #${goal.id} has been cancelled. Stop pursuing it and roll back all operations attributable to this goal only.`,
      "Goal text:", goal.text,
      "Use the conversation's tool calls and actual current state to identify the operations from this goal, including earlier runs before pauses or edits. If attribution or the original state is uncertain, ask me before making changes.",
      "Revert only clearly attributable, safely reversible local changes. Preserve pre-existing work, unrelated goals, and subsequent user changes. Do not use blanket git reset --hard, git clean, or discard the entire working tree. Cancelling a goal or navigating the session tree does not undo operations.",
      "Before destructive, external, production, or otherwise high-impact reversals, present the specific rollback plan and request explicit approval. Respect all existing approval requirements, including Terraform apply approval. Do not treat this request as blanket authorization for such actions.",
      "Verify each reversal. Report what was rolled back, what remains, what is irreversible or uncertain, and what requires approval. Do not claim all operations were rolled back without evidence. Do not resume the cancelled goal.",
    ].join("\n\n"));
    return true;
  }

  async function todoPanel(goal: Goal, ctx: ExtensionCommandContext, isCurrent: () => boolean) {
    const paint = paintFor(ctx);
    let index = 0;
    while (isCurrent()) {
      const todos = goal.todos ?? [];
      // Status header (formerly the separate "s" view) above the TODO list.
      const header = statusHeader(goal, undefined, paint);
      const title = header.join("\n");
      let todo: GoalTodo | undefined;
      if (ctx.mode === "tui") {
        const picked = await showTodoList(ctx, header, todos, index);
        if (!isCurrent() || picked === undefined) return;
        index = picked;
        todo = todos[picked];
      } else {
        // Dialog-only clients: one line per TODO, symbol plus note.
        const labels = todos.map((item) => [todoLine(item), todoNote(item)].filter(Boolean).join(" · "));
        const selected = await ctx.ui.select(title, [...labels, "Back to the goal list"]);
        if (!isCurrent() || !selected || selected === "Back to the goal list") return;
        todo = todos[labels.indexOf(selected)];
      }
      if (!todo) continue;
      const action = await ctx.ui.select(todoListLines(todo, paint).join("\n"), [
        todo.status === "done" ? "Reopen TODO" : "Mark TODO done", "Back to TODOs",
      ]);
      if (!isCurrent()) return;
      if (action !== "Mark TODO done" && action !== "Reopen TODO") continue;
      if (activeId !== undefined || goal.status === "cancelled" || !goal.planConfirmed) {
        ctx.ui.notify("Confirm the plan and pause execution first; a cancelled goal must be reopened before that.", "warning");
        continue;
      }
      if (action === "Mark TODO done") {
        const evidence = await ctx.ui.editor(`TODO #${todo.id} · what was done / the evidence`);
        if (!isCurrent()) return;
        if (!evidence?.trim()) continue;
        todo.status = "done";
        todo.completedAt = new Date().toISOString();
        todo.evidence = evidence.trim();
        if (autoCompletes(goal) && goal.status !== "done") {
          goal.status = "done";
          ctx.ui.notify(`Every TODO of goal #${goal.id} is done, so it was marked complete.`, "info");
        }
      } else {
        todo.status = "pending";
        todo.completedAt = undefined;
        todo.evidence = undefined;
        if (goal.status === "done") goal.status = "pending";
      }
      save(ctx);
    }
  }

  function sections(ctx: ExtensionContext) {
    const workspace = resolve(ctx.cwd);
    const all = [...state.goals];
    let directories: string[] = [];
    try {
      const registry = knownWorkspaces(getAgentDir());
      directories = registry.workspaces;
      for (const error of registry.errors) ctx.ui.notify(`Invalid goal directory, skipped: ${error}`, "warning");
    } catch (error) {
      ctx.ui.notify(`Cannot read the goal directory: ${String(error)}`, "warning");
    }
    for (const directory of directories) {
      if (directory === workspace) continue;
      try {
        const loaded = new GoalStorage(getAgentDir(), directory).load();
        const validated = validateGoals(loaded.goals);
        const errors = [...loaded.errors, ...validated.errors];
        if (errors.length) ctx.ui.notify(`${errors.length} goal files in workspace ${directory} are invalid and were skipped`, "warning");
        all.push(...validated.goals.map((goal) => ({ ...goal, workspace: directory })));
      } catch (error) {
        ctx.ui.notify(`Cannot read workspace ${directory}: ${String(error)}`, "warning");
      }
    }
    return [
      { title: "This session", goals: sortGoals(state.goals.filter((goal) => goal.sessionId === ctx.sessionManager.getSessionId())) },
      { title: "This workspace", goals: sortGoals(state.goals) },
      { title: "All goals", goals: sortGoals(all) },
    ];
  }

  /** Create a new goal from a data-only template after explicit confirmation. */
  async function createFromTemplate(template: GoalTemplate, title: string, ctx: ExtensionCommandContext): Promise<Goal | undefined> {
    if (!ctx.hasUI) throw new Error("This needs interactive confirmation; use the TUI or an RPC client with dialogs.");
    const currentGeneration = generation;
    const confirmed = await ctx.ui.confirm(title, `${serializeGoalTemplate(template)}\nImported as goal data only: no expressions run and nothing starts. Check that it is trustworthy; old state and completion records are not imported.`);
    if (!confirmed || generation !== currentGeneration) return undefined;
    const now = new Date().toISOString();
    const goal: Goal = {
      id: allocateId(ctx), uuid: uuidv7(), workspace: resolve(ctx.cwd), sessionId: ctx.sessionManager.getSessionId(),
      createdAt: now, updatedAt: now, text: template.title, constraints: template.constraints, acceptance: template.acceptance,
      objective: template.objective, benchmarks: template.benchmarks, checks: template.checks, reviewLoop: template.reviewLoop,
      // Imported approvals are suggestions only; the user approves them when confirming a plan.
      approvals: template.approvals, approvalsConfirmed: false,
      todos: template.todos.map((text, index) => ({ id: index + 1, text, status: "pending" })), answers: [],
      status: template.todos.length ? "pending" : "clarifying", planConfirmed: template.todos.length > 0,
    };
    state.goals.push(goal);
    save(ctx);
    return goal;
  }

  async function importTemplate(path: string, ctx: ExtensionCommandContext) {
    const goal = await createFromTemplate(readGoalTemplate(resolve(ctx.cwd, path)), "Import a goal template and confirm its plan?", ctx);
    if (goal) ctx.ui.notify(`Imported goal #${goal.id}; it did not start.`, "info");
  }

  function snippetLabel(snippet: GoalSnippet): string {
    return `${snippet.name} [${snippet.source === "user" ? "mine" : "built-in"}] ${snippet.template.title.replace(/\s+/g, " ")}`;
  }

  function loadSnippets(ctx: ExtensionContext): GoalSnippet[] {
    const { snippets, errors } = listSnippets(getAgentDir());
    for (const error of errors) ctx.ui.notify(`Invalid snippet, skipped: ${error}`, "warning");
    return snippets;
  }

  /** Instantiate a reusable snippet in the current workspace; project context is appended to the goal text. */
  async function useSnippet(snippet: GoalSnippet, context: string, ctx: ExtensionCommandContext): Promise<boolean> {
    const template = { ...snippet.template, title: context.trim() ? `${snippet.template.title}\n\n${context.trim()}` : snippet.template.title };
    const goal = await createFromTemplate(template, `Create a goal from snippet "${snippet.name}"?`, ctx);
    if (!goal) return false;
    if (goal.planConfirmed) {
      ctx.ui.notify(`Created goal #${goal.id} from the snippet with its plan confirmed; it did not start.`, "info");
      return false;
    }
    if (clarify(goal, ctx)) return true;
    ctx.ui.notify(`Created goal #${goal.id} from the snippet as clarifying.`, "info");
    return false;
  }

  async function pickSnippet(ctx: ExtensionCommandContext): Promise<boolean> {
    const currentGeneration = generation;
    const snippets = loadSnippets(ctx);
    if (!snippets.length) { ctx.ui.notify("No snippets yet. /goal export <id> @<name> saves one.", "info"); return false; }
    const labels = snippets.map(snippetLabel);
    const selected = await ctx.ui.select("Goal Snippets", [...labels, "Back"]);
    const snippet = snippets[labels.indexOf(selected ?? "")];
    if (!snippet || generation !== currentGeneration) return false;
    const context = await ctx.ui.editor(`Snippet "${snippet.name}" · add this project's details (page, URL, scope, may be empty)`);
    if (context === undefined || generation !== currentGeneration) return false;
    return useSnippet(snippet, context, ctx);
  }

  async function saveAsSnippet(goal: Goal, name: string, ctx: ExtensionCommandContext) {
    validateSnippetName(name);
    const currentGeneration = generation;
    let template = templateFromGoal(goal);
    if (ctx.hasUI) {
      const edited = await ctx.ui.editor(`Review snippet "${name}" (it applies to every project; strip project-specific and sensitive content)`, serializeGoalTemplate(template));
      if (edited === undefined || generation !== currentGeneration) return;
      template = parseGoalTemplate(edited);
    }
    ctx.ui.notify(`Saved snippet ${saveSnippet(getAgentDir(), name, template)}`, "info");
  }

  async function exportTemplate(goal: Goal, path: string, ctx: ExtensionCommandContext) {
    const currentGeneration = generation;
    let template = templateFromGoal(goal);
    if (ctx.hasUI) {
      const edited = await ctx.ui.editor("Review the shared content (no run history; strip anything sensitive)", serializeGoalTemplate(template));
      if (edited === undefined || generation !== currentGeneration) return;
      template = parseGoalTemplate(edited);
    }
    const destination = resolve(ctx.cwd, path);
    writeGoalTemplate(destination, template);
    ctx.ui.notify(`Exported ${destination}`, "info");
  }

  async function sharing(action: () => Promise<void>, ctx: ExtensionContext) {
    try { await action(); } catch (error) { ctx.ui.notify(`Goal template action failed: ${String(error)}`, "error"); }
  }

  function goalDetails(goal: Goal, paint: Paint = plain): string {
    return [
      `${goalStatusText(goal, paint)} · #${goal.id} ${goal.text.replace(/\s+/g, " ")}`, `Workspace: ${goal.workspace}`, `Session: ${goal.sessionId ?? "unknown"}`, `UUID: ${goal.uuid}`,
      ...(goal.todos ?? []).flatMap((todo) => todoListLines(todo, paint, "  ")),
      ...approvalSummary(goal, paint),
      "", serializeGoalTemplate(templateFromGoal(goal)),
    ].join("\n");
  }

  /**
   * Most likely action first (pause a running goal, reopen a done one, mark done once every TODO is
   * done, otherwise run / continue), then the other frequent actions, then sharing and destructive ones.
   */
  function menuActions(goal: Goal): string[] {
    const active = goal.status === "running" || activeId === goal.id;
    const run = goal.planConfirmed ? "Run / continue" : "Keep clarifying";
    const primary = active ? "Pause" : goal.status === "done" ? "Reopen" : allTodosDone(goal) ? "Mark complete" : run;
    return [
      primary,
      ...(!active && primary !== run ? [run] : []),
      ...(!active && goal.status !== "done" && primary !== "Mark complete" ? ["Mark complete"] : []),
      "Expand TODOs", "View the goal definition", "Edit",
      ...(active || goal.status === "done" || goal.status === "paused" ? [] : ["Pause"]),
      "Export goal template", "Save as snippet", "Cancel goal", "Delete", "Back to the list",
    ];
  }

  /** One action on a goal in the current workspace. "exit" closes the panel (a run started). */
  async function goalMenu(goal: Goal, ctx: ExtensionCommandContext, isCurrent: () => boolean): Promise<"exit" | "back" | "done"> {
    const action = await ctx.ui.select(goalListLabel(goal, paintFor(ctx)), menuActions(goal));
    if (!isCurrent()) return "exit";
    if (!action || action === "Back to the list") return "back";
    return runAction(goal, action, ctx, isCurrent);
  }

  /** Shared by the action menu and panel shortcuts, so both apply the same state checks. */
  async function runAction(goal: Goal, action: string, ctx: ExtensionCommandContext, isCurrent: () => boolean): Promise<"exit" | "back" | "done"> {
    // A run may have settled while a dialog was open; operations check live state.
    if (action === "View the goal definition") {
      await ctx.ui.select([...approvalSummary(goal, paintFor(ctx)), serializeGoalTemplate(templateFromGoal(goal))].join("\n"), ["Back to the list"]);
    } else if (action === "Expand TODOs") {
      await todoPanel(goal, ctx, isCurrent);
    } else if (action === "Run / continue" || action === "Keep clarifying") {
      if (start(goal, ctx)) return "exit";
    } else if (action === "Export goal template") {
      const path = await ctx.ui.editor("Export path (.goal.sexp, never overwrites an existing file)", `${goal.uuid}.goal.sexp`);
      if (!isCurrent()) return "exit";
      if (path?.trim()) await sharing(() => exportTemplate(goal, path.trim(), ctx), ctx);
    } else if (action === "Save as snippet") {
      const name = await ctx.ui.input("Snippet name (lowercase letters, digits, hyphens)", "site-design");
      if (!isCurrent()) return "exit";
      if (name?.trim()) await sharing(() => saveAsSnippet(goal, name.trim(), ctx), ctx);
    } else if (action === "Cancel goal") {
      if (await cancel(goal, ctx, isCurrent)) return "exit";
    } else if (action === "Pause") {
      if (goal.status !== "done") pause(goal, ctx);
    } else if (action === "Edit") {
      if (activeId !== undefined) {
        ctx.ui.notify("Pause the goal and wait for the AI to stop before editing.", "warning");
        return "done";
      }
      const text = await ctx.ui.editor(`Edit goal #${goal.id}`, goal.text);
      if (!isCurrent()) return "exit";
      if (text?.trim()) {
        try { serializeGoalTemplate(templateFromGoal({ ...goal, text: text.trim() })); } catch (error) {
          ctx.ui.notify(`Invalid goal text, not changed: ${String(error)}`, "warning");
          return "done";
        }
        goal.text = text.trim();
        goal.planConfirmed = false;
        // A changed goal needs its approvals confirmed again with the new plan.
        goal.approvalsConfirmed = false;
        goal.status = "clarifying";
        save(ctx);
      }
    } else if (action === "Delete") {
      if (await ctx.ui.confirm(`Delete goal #${goal.id}?`, "Deletes the goal record only, without undoing file or resource changes; a running goal is paused.")) {
        if (!isCurrent()) return "exit";
        if (activeId === goal.id) pause(goal, ctx);
        storage!.remove(goal);
        if (goal.uuid) persisted.delete(goal.uuid);
        state.goals = state.goals.filter((item) => item.id !== goal.id);
        save(ctx);
        return "back";
      }
    } else if (action === "Mark complete" || action === "Reopen") {
      if (goal.status === "running" || activeId === goal.id) {
        ctx.ui.notify("Pause the goal and wait for the AI to stop.", "warning");
        return "done";
      }
      if (action === "Mark complete" && (!goal.planConfirmed || !goal.todos?.length || goal.todos.some((todo) => todo.status !== "done"))) {
        ctx.ui.notify("Confirm the plan and finish every TODO before marking the goal done.", "warning");
        return "done";
      }
      goal.status = action === "Mark complete" ? "done" : goal.planConfirmed ? "pending" : "clarifying";
      save(ctx);
    }
    return "done";
  }

  /** New goal from scratch, a snippet or an imported template. Returns true when an AI turn started. */
  async function newGoalMenu(ctx: ExtensionCommandContext, isCurrent: () => boolean): Promise<boolean> {
    const choice = await ctx.ui.select("New goal", ["Blank goal", "From a snippet", "Import a goal template", "Back"]);
    if (!isCurrent() || !choice || choice === "Back") return false;
    if (choice === "From a snippet") {
      let started = false;
      await sharing(async () => { started = await pickSnippet(ctx); }, ctx);
      return started;
    }
    if (choice === "Import a goal template") {
      const path = await ctx.ui.editor("Path of the .goal.sexp file to import (relative to the workspace, or absolute)");
      if (isCurrent() && path?.trim()) await sharing(() => importTemplate(path.trim(), ctx), ctx);
      return false;
    }
    const text = await ctx.ui.editor("New goal (the AI clarifies it and its TODOs are confirmed next)");
    if (!isCurrent() || !text?.trim()) return false;
    const goal = add(text, ctx);
    return !!goal && clarify(goal, ctx);
  }

  /** Panel shortcut on a goal of the current workspace; mirrors the action menu's availability. */
  async function shortcut(goal: Goal, key: string, ctx: ExtensionCommandContext, isCurrent: () => boolean): Promise<"exit" | "back" | "done"> {
    const active = goal.status === "running" || activeId === goal.id;
    if (key === "r" && active) {
      ctx.ui.notify(`Goal #${goal.id} is running; press p to pause.`, "info");
      return "done";
    }
    if (key === "p" && !active && (goal.status === "done" || goal.status === "paused")) {
      ctx.ui.notify(`Goal #${goal.id} is not running; nothing to pause.`, "info");
      return "done";
    }
    const action = { r: goal.planConfirmed ? "Run / continue" : "Keep clarifying", p: "Pause", t: "Expand TODOs", e: "Edit", c: "Cancel goal", d: "Delete" }[key];
    return action ? runAction(goal, action, ctx, isCurrent) : "done";
  }

  /** TUI goal manager: one bordered picker; actions return to it with scope, search and selection kept. */
  async function tuiPanel(ctx: ExtensionCommandContext, isCurrent: () => boolean) {
    const view: PickerView = { scope: 0, query: "", searching: false };
    while (isCurrent()) {
      const result = await showGoalPicker(ctx, sections(ctx), view);
      if (!isCurrent() || result.type === "close") return;
      if (result.type === "key" && result.key === "n") {
        if (await newGoalMenu(ctx, isCurrent)) return;
        continue;
      }
      const goal = result.goal;
      if (!goal) {
        ctx.ui.notify("No goals in this scope; press n to add one or Tab to switch scope.", "info");
        continue;
      }
      // A goal of another project joins this session so acting on it writes back to its own folder.
      if (!state.goals.includes(goal)) ctx.ui.notify(`Goal ${workspaceName(goal.workspace ?? "")}#${goal.id} belongs to ${goal.workspace} and was brought into this session.`, "info");
      adopt(goal);
      const outcome = result.type === "open" ? await goalMenu(goal, ctx, isCurrent) : await shortcut(goal, result.key, ctx, isCurrent);
      if (outcome === "exit") return;
    }
  }

  /** The /goal panel. With initial, it opens that goal's action menu directly and closes when the user leaves it. */
  async function panel(ctx: ExtensionCommandContext, initial?: Goal) {
    if (!ctx.hasUI) {
      ctx.ui.notify(initial ? goalDetails(initial) : sections(ctx).map((section) => `${section.title} (${section.goals.length})\n${section.goals.map((goal) => [`${goalListLabel(goal)}${goal.workspace && resolve(goal.workspace) !== resolve(ctx.cwd) ? ` · ${workspaceName(goal.workspace)}` : ""}`, ...(goal.todos ?? []).flatMap((todo) => todoListLines(todo, plain, "  "))].join("\n")).join("\n") || "No goals"}`).join("\n\n"), "info");
      return;
    }
    if (panelOpen) return;
    panelOpen = true;
    const currentGeneration = generation;
    const isCurrent = () => generation === currentGeneration;
    try {
      if (initial) {
        while (isCurrent() && state.goals.includes(initial)) {
          if (await goalMenu(initial, ctx, isCurrent) !== "done") return;
        }
        return;
      }
      if (ctx.mode === "tui") return await tuiPanel(ctx, isCurrent);
      // Dialog-only clients (RPC): select lists, starting with the current session.
      let scope = 0;
      while (isCurrent()) {
        const groups = sections(ctx);
        const group = groups[scope]!;
        const choices = group.goals.map((goal) => `${goalListLabel(goal)}${goal.workspace && resolve(goal.workspace) !== resolve(ctx.cwd) ? ` · ${workspaceName(goal.workspace)}` : ""}${scope === 2 ? ` · ${goal.workspace}` : ""}`);
        const switches = groups.map((other, index) => ({ index, label: `Switch to: ${other.title} (${other.goals.length})` })).filter((item) => item.index !== scope);
        const selected = await ctx.ui.select(`Goals · ${group.title} · ${group.goals.length} goals`, ["+ New goal", ...choices, ...switches.map((item) => item.label), "Close"]);
        if (!isCurrent() || !selected || selected === "Close") return;
        const target = switches.find((item) => item.label === selected);
        if (target) { scope = target.index; continue; }
        if (selected === "+ New goal") {
          if (await newGoalMenu(ctx, isCurrent)) return;
          continue;
        }
        const goal = group.goals[choices.indexOf(selected)];
        if (!goal) continue;
        adopt(goal);
        if (await goalMenu(goal, ctx, isCurrent) === "exit") return;
      }
    } finally {
      panelOpen = false;
    }
  }

  const USAGE = [
    "/goal                          open the goal panel (current session by default; Tab switches workspace / all goals in the TUI)",
    "/goal <task>                   add a goal and clarify its TODOs interactively",
    "/goal #<id>                    open a goal of the current workspace directly",
    "/goal status [#id]             show goal status (default: the running goal, or this session's unfinished ones)",
    "/goal run #<id>                run / continue a goal (keeps clarifying if the plan is unconfirmed), without the panel",
    "/goal pause #<id>              pause a goal, without the panel",
    "/goal @                        pick a snippet to create a goal",
    "/goal @<snippet> [details]     create a goal from a snippet",
    "/goal import <file.goal.sexp>  import a template",
    "/goal export <id> [file.goal.sexp]  export a template",
    "/goal export <id> @<name>      save as a global snippet",
    "/goal help                     show this help",
  ].join("\n");

  /** Last path segment, the name a goal of another project is addressed by: `/goal run playground#1`. */
  function workspaceName(workspace: string): string {
    return workspace.split("/").filter(Boolean).pop() ?? workspace;
  }

  /**
   * Resolve `#<id>` or `<folder>#<id>`. A bare id means this workspace's goal first; only a
   * qualified id reaches another project, because every project numbers its goals from 1 and a
   * global id lookup is how one session started editing another project's goal.
   */
  function findGoal(rawSpec: string, ctx: ExtensionContext): Goal | undefined {
    const spec = rawSpec.replace(/^#/, "");
    const qualified = /^(.+)#(\d+)$/.exec(spec);
    if (qualified) {
      const [, folder, id] = qualified;
      const matches = state.goals.filter((item) => item.id === Number(id) && item.workspace !== undefined && workspaceName(item.workspace) === folder);
      if (matches.length === 1) return matches[0];
      if (matches.length === 0) {
        // Not adopted yet: read that project's goals from disk and take the one asked for.
        for (const directory of knownWorkspaces(getAgentDir()).workspaces.filter((path) => workspaceName(path) === folder)) {
          if (resolve(directory) === resolve(ctx.cwd)) continue;
          try {
            const found = new GoalStorage(getAgentDir(), directory).load().goals.find((item) => item.id === Number(id));
            if (found) return adopt({ ...found, workspace: directory });
          } catch { /* unreadable projects are reported by the panel */ }
        }
      }
      ctx.ui.notify(matches.length ? `${matches.length} goals match ${spec}; open the panel and pick one.` : `No goal ${spec}. A goal from another workspace must be opened once in the /goal panel first.`, "warning");
      return undefined;
    }
    const own = state.goals.filter((item) => item.id === Number(spec) && (!item.workspace || resolve(item.workspace) === resolve(ctx.cwd)));
    if (own.length === 1) return own[0];
    const foreign = state.goals.filter((item) => item.id === Number(spec));
    if (foreign.length === 1) return foreign[0];
    if (foreign.length > 1) {
      ctx.ui.notify(`#${spec} matches several goals: ${foreign.map((item) => `${workspaceName(item.workspace ?? "")}#${String(item.id)}`).join(", ")}.`, "warning");
      return undefined;
    }
    ctx.ui.notify(`No goal #${spec} in this workspace. Use /goal to see the list.`, "warning");
    return undefined;
  }

  /**
   * Take a goal of another project into this session's state so an action on it persists: `save`
   * writes each goal through its own workspace, the goal keeps its id, and the panel labels it.
   */
  function adopt(goal: Goal): Goal {
    if (!state.goals.includes(goal)) state.goals.push(goal);
    return goal;
  }

  /**
   * Non-interactive run / pause for clients that drive /goal by command (e.g. a web page's buttons).
   * Applies the same checks as the panel shortcuts r and p, and always reports the outcome as a notice.
   */
  function directAction(goal: Goal, action: "run" | "pause", ctx: ExtensionContext) {
    const active = goal.status === "running" || activeId === goal.id;
    if (action === "run") {
      if (active) { ctx.ui.notify(`Goal #${goal.id} is running; /goal pause ${goal.id} stops it.`, "info"); return; }
      const clarifying = !goal.planConfirmed || !goal.todos?.length;
      if (start(goal, ctx)) ctx.ui.notify(clarifying ? `Clarifying goal #${goal.id}.` : `Goal #${goal.id} started.`, "info");
      return;
    }
    if (!active && (goal.status === "done" || goal.status === "paused" || goal.status === "cancelled")) {
      ctx.ui.notify(`Goal #${goal.id} is not running; nothing to pause.`, "info");
      return;
    }
    pause(goal, ctx);
    ctx.ui.notify(`Goal #${goal.id} paused.`, "info");
  }

  function statusCommand(id: string | undefined, ctx: ExtensionContext) {
    if (id) {
      const goal = findGoal(id, ctx);
      if (goal) ctx.ui.notify(statusDetails(goal, undefined, paintFor(ctx)), "info");
      return;
    }
    const running = state.goals.find((goal) => goal.status === "running" && goal.id === activeId);
    ctx.ui.notify(running ? statusDetails(running, undefined, paintFor(ctx)) : statusSummary(state.goals.filter((goal) => goal.sessionId === ctx.sessionManager.getSessionId()), undefined, paintFor(ctx)), "info");
  }

  async function snippetCommand(name: string, context: string, ctx: ExtensionCommandContext) {
    await sharing(async () => {
      if (!name) {
        if (ctx.hasUI) { await pickSnippet(ctx); return; }
        const snippets = loadSnippets(ctx);
        ctx.ui.notify(snippets.length ? snippets.map(snippetLabel).join("\n") : "No snippets yet.", "info");
        return;
      }
      validateSnippetName(name);
      const snippet = loadSnippets(ctx).find((item) => item.name === name);
      if (!snippet) throw new Error(`No such snippet: ${name}`);
      await useSnippet(snippet, context, ctx);
    }, ctx);
  }

  async function exportCommand(goal: Goal, target: string | undefined, ctx: ExtensionCommandContext) {
    if (target?.startsWith("@")) await sharing(() => saveAsSnippet(goal, target.slice(1), ctx), ctx);
    else await sharing(() => exportTemplate(goal, target ?? `${goal.uuid}.goal.sexp`, ctx), ctx);
  }

  /**
   * /goal is the single entry point. Subcommands only match strict shapes (numeric IDs, @snippet,
   * import/export with .goal.sexp paths), so ordinary task text still creates a goal.
   */
  async function goalCommand(args: string, ctx: ExtensionCommandContext) {
    if (storageError) { ctx.ui.notify(storageError, "error"); return; }
    const text = args.trim();
    if (!text) return panel(ctx);
    if (text === "help") { ctx.ui.notify(USAGE, "info"); return; }
    let match: RegExpExecArray | null;
    if ((match = /^#(\d+)$/.exec(text))) {
      const goal = findGoal(match[1]!, ctx);
      if (goal) await panel(ctx, goal);
      return;
    }
    // An id is `#3` for this workspace or `project#3` for another one (every project numbers from 1).
    if ((match = /^status(?:\s+([^\s#]+#\d+|#?\d+))?$/.exec(text))) {
      statusCommand(match[1], ctx);
      return;
    }
    if ((match = /^(run|pause)\s+([^\s#]+#\d+|#?\d+)$/.exec(text))) {
      const goal = findGoal(match[2]!, ctx);
      if (goal) directAction(goal, match[1] === "run" ? "run" : "pause", ctx);
      return;
    }
    if (/^\d+$/.test(text)) {
      // A bare number is ambiguous (task text vs. goal ID); require the explicit #<id> form.
      ctx.ui.notify(`Use /goal #${text} to open a goal; to create one, say what the task is.`, "warning");
      return;
    }
    if ((match = /^@(\S*)(?:\s+([\s\S]+))?$/.exec(text))) return snippetCommand(match[1]!, match[2] ?? "", ctx);
    if ((match = /^import\s+(\S[\s\S]*\.goal\.sexp)$/.exec(text))) return sharing(() => importTemplate(match![1]!, ctx), ctx);
    if ((match = /^export\s+#?(\d+)(?:\s+(@\S+|\S[\s\S]*\.goal\.sexp))?$/.exec(text))) {
      const goal = findGoal(match[1]!, ctx);
      if (goal) await exportCommand(goal, match[2], ctx);
      return;
    }
    const goal = add(text, ctx);
    if (goal && !clarify(goal, ctx)) ctx.ui.notify(`Goal #${goal.id} is saved as clarifying; continue from the /goal panel.`, "info");
  }

  pi.registerCommand("goal", {
    description: "Single entry point for goals: /goal [task | #id | status | @snippet | import | export | help]",
    getArgumentCompletions: (prefix) => {
      const trimmed = prefix.trimStart();
      if (trimmed.startsWith("@")) {
        try {
          return listSnippets(getAgentDir()).snippets.filter((snippet) => `@${snippet.name}`.startsWith(trimmed))
            .map((snippet) => ({ value: `@${snippet.name} `, label: `@${snippet.name}`, description: snippet.template.title.split("\n")[0] }));
        } catch { return null; }
      }
      const items = [
        { value: "status", label: "status [#id]", description: "Show goal status and TODO progress" },
        ...(trimmed.startsWith("status ") ? state.goals : []).map((goal) => ({ value: `status #${goal.id}`, label: `status #${goal.id}`, description: goal.text.split("\n")[0] })),
        { value: "run #", label: "run #<id>", description: "Run / continue the goal" },
        ...(trimmed.startsWith("run ") ? state.goals : []).map((goal) => ({ value: `run #${goal.id}`, label: `run #${goal.id}`, description: goal.text.split("\n")[0] })),
        { value: "pause #", label: "pause #<id>", description: "Pause the goal" },
        ...(trimmed.startsWith("pause ") ? state.goals : []).map((goal) => ({ value: `pause #${goal.id}`, label: `pause #${goal.id}`, description: goal.text.split("\n")[0] })),
        { value: "@", label: "@<snippet>", description: "Create a goal from a snippet" },
        { value: "import ", label: "import <file.goal.sexp>", description: "Import a template" },
        { value: "export ", label: "export <id> [file | @name]", description: "Export a template, or save it as a snippet" },
        { value: "help", label: "help", description: "Show usage" },
        ...state.goals.map((goal) => ({ value: `#${goal.id}`, label: `#${goal.id}`, description: goal.text.split("\n")[0] })),
      ];
      const matches = items.filter((item) => item.value.startsWith(trimmed));
      return matches.length ? matches : null;
    },
    handler: goalCommand,
  });

  // Auxiliary aliases for discoverability; all behavior is reachable through /goal.
  pi.registerCommand("goal-snippet", {
    description: "Same as /goal @<snippet> [details]",
    handler: (args, ctx) => goalCommand(`@${args.trim()}`, ctx),
  });
  pi.registerCommand("goal-snippet-save", {
    description: "Same as /goal export <id> @<name>",
    handler: async (args, ctx) => {
      const match = /^#?(\d+)\s+@?(\S+)$/.exec(args.trim());
      if (!match) { ctx.ui.notify("Usage: /goal export <id> @<name>", "warning"); return; }
      await goalCommand(`export ${match[1]} @${match[2]}`, ctx);
    },
  });
  pi.registerCommand("goal-import", {
    description: "Same as /goal import <file.goal.sexp>",
    handler: async (args, ctx) => {
      if (storageError) { ctx.ui.notify(storageError, "error"); return; }
      if (!args.trim()) { ctx.ui.notify("Usage: /goal import <file.goal.sexp>", "warning"); return; }
      await sharing(() => importTemplate(args.trim(), ctx), ctx);
    },
  });
  pi.registerCommand("goal-export", {
    description: "Same as /goal export <id> [file.goal.sexp | @name]",
    handler: async (args, ctx) => {
      if (storageError) { ctx.ui.notify(storageError, "error"); return; }
      const match = /^#?(\d+)(?:\s+([\s\S]+))?$/.exec(args.trim());
      const goal = match ? findGoal(match[1]!, ctx) : undefined;
      if (!match) ctx.ui.notify("Usage: /goal export <id> [file.goal.sexp | @name]", "warning");
      if (goal) await exportCommand(goal, match![2]?.trim(), ctx);
    },
  });
}
