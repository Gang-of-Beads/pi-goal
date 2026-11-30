import { DynamicBorder, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import { Container, fuzzyFilter, Input, Key, matchesKey, type SelectItem, SelectList, Text, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Goal } from "./index.ts";
import { elapsedMs, formatDuration, GOAL_LEGEND, goalIcon, goalStatusText, type Paint, plain, progress, todoListLines, todoWindow } from "./status.ts";
import type { GoalTodo } from "./index.ts";

export interface PickerGroup { title: string; goals: Goal[] }
/** Panel state kept across reopenings so actions return to the same scope, search and selection. */
export interface PickerView { scope: number; query: string; searching: boolean; selected?: string }
export type PickerResult = { type: "close" } | { type: "open"; goal: Goal } | { type: "key"; key: string; goal?: Goal };

/** Single-letter shortcuts, active while the search box is not focused. */
export const SHORTCUTS = ["r", "p", "t", "n", "e", "c", "d"] as const;
const SCOPE_CYCLE = "session → workspace → global";

function goalKey(goal: Goal): string {
  return goal.uuid ?? `${goal.workspace}#${goal.id}`;
}

export function goalItem(goal: Goal, showWorkspace: boolean, paint: Paint = plain): SelectItem {
  const details = [
    goal.todos?.length ? progress(goal) : "plan unconfirmed",
    `${formatDuration(elapsedMs(goal))} total`,
    ...(goal.updatedAt ? [`updated ${new Date(goal.updatedAt).toLocaleString()}`] : []),
    ...(showWorkspace && goal.workspace ? [goal.workspace] : []),
  ];
  // In the All goals scope another project's #1 and this one's look alike, so the row carries the folder.
  const id = showWorkspace && goal.workspace ? `${basename(goal.workspace)}#${goal.id}` : `#${goal.id}`;
  return { value: goalKey(goal), label: `${goalIcon(goal, paint)} ${id} ${goal.text.replace(/\s+/g, " ")}`, description: details.join(" · ") };
}

export function filterGoals(goals: readonly Goal[], query: string): Goal[] {
  return query.trim() ? fuzzyFilter([...goals], query, (goal) => `#${goal.id} ${goal.text}`) : [...goals];
}

/**
 * Goal manager modelled on pi-prompt-history: bordered panel, scope title, fuzzy filter, list with
 * descriptions and a key hint line. Tab cycles session → workspace → global.
 */
export function showGoalPicker(ctx: ExtensionContext, groups: readonly PickerGroup[], view: PickerView): Promise<PickerResult> {
  // Inline in the editor area, as in pi-prompt-history: overlays can be painted over by terminal images.
  return ctx.ui.custom<PickerResult>((tui, theme, _keybindings, done) => {
    const container = new Container();
    const paint: Paint = (color, text) => theme.fg(color, text);
    const input = new Input();
    input.setValue(view.query);
    let focused = false;
    let matches: Goal[] = [];
    let selectedIndex = 0;
    let list: SelectList | undefined;

    const rebuild = (keepSelection: boolean) => {
      const group = groups[view.scope]!;
      matches = filterGoals(group.goals, view.query);
      const previous = keepSelection ? matches.findIndex((goal) => goalKey(goal) === view.selected) : -1;
      selectedIndex = previous >= 0 ? previous : 0;
      list = matches.length ? new SelectList(matches.map((goal) => goalItem(goal, view.scope === 2, paint)), 10, {
        selectedPrefix: (text) => theme.fg("accent", text),
        // Labels carry colored status symbols; bold keeps them visible on the selected row.
        selectedText: (text) => theme.bold(text),
        description: (text) => theme.fg("muted", text),
        scrollInfo: (text) => theme.fg("dim", text),
        noMatch: (text) => theme.fg("warning", text),
      }) : undefined;
      list?.setSelectedIndex(selectedIndex);
      view.selected = matches[selectedIndex] ? goalKey(matches[selectedIndex]!) : undefined;
    };
    const move = (delta: number) => {
      if (!matches.length) return;
      selectedIndex = Math.max(0, Math.min(matches.length - 1, selectedIndex + delta));
      list?.setSelectedIndex(selectedIndex);
      view.selected = goalKey(matches[selectedIndex]!);
    };
    const setSearching = (value: boolean) => {
      view.searching = value;
      input.focused = focused && value;
    };
    const clearSearch = () => {
      input.setValue("");
      view.query = "";
      setSearching(false);
      rebuild(true);
    };
    rebuild(true);

    return {
      get focused() { return focused; },
      set focused(value: boolean) {
        focused = value;
        input.focused = value && view.searching;
      },
      render(width: number) {
        const group = groups[view.scope]!;
        const count = view.query.trim() ? `${matches.length}/${group.goals.length}` : `${group.goals.length}`;
        container.clear();
        container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
        container.addChild(new Text(theme.fg("accent", theme.bold(`Goals — ${group.title} · ${count} goals`)), 1, 0));
        container.addChild(new Text(theme.fg("dim", view.searching ? "Search (fuzzy on goal text / id):" : view.query ? "Search: " : "Press / to search"), 1, 0));
        if (view.searching || view.query) container.addChild(input);
        if (list) container.addChild(list);
        else container.addChild(new Text(theme.fg("warning", group.goals.length ? "No matching goals" : `${group.title} · no goals · n to add · Tab to switch scope`), 1, 0));
        const current = matches[selectedIndex];
        if (current) {
          // Details of the selected goal: list rows truncate the title, so show it in full here
          // (at most 3 rows), followed by status, progress, time and workspace.
          const inner = Math.max(10, width - 2);
          container.addChild(new Text(theme.fg("dim", "─".repeat(Math.min(inner, 40))), 1, 0));
          const title = wrapTextWithAnsi(`${goalStatusText(current, paint)} · #${current.id} ${current.text.replace(/\s+/g, " ").trim()}`, inner);
          for (const line of title.slice(0, 3)) container.addChild(new Text(line, 1, 0));
          if (title.length > 3) container.addChild(new Text(theme.fg("dim", "  … (Enter on it to view the definition)"), 1, 0));
          const meta = [
            current.todos?.length ? progress(current) : current.planConfirmed ? "No TODOs yet" : "Plan not confirmed yet",
            `${formatDuration(elapsedMs(current))} total`,
            ...(current.updatedAt ? [`updated ${new Date(current.updatedAt).toLocaleString()}`] : []),
            ...(view.scope === 2 && current.workspace ? [current.workspace] : []),
          ];
          container.addChild(new Text(truncateToWidth(theme.fg("dim", meta.join(" · ")), inner, "…"), 1, 0));
          // Preview of the selected goal's TODOs, folded around the one in progress.
          const preview = current.todos?.length ? todoWindow(current, 8, paint) : [];
          // One row per TODO so a long plan never pushes the goal list off screen.
          for (const line of preview) container.addChild(new Text(truncateToWidth(`  ${line}`, Math.max(10, width - 2), "…"), 1, 0));
        }
        container.addChild(new Text(theme.fg("dim", `Legend: ${GOAL_LEGEND}`), 1, 0));
        container.addChild(new Text(theme.fg("dim", view.searching
          ? `type to filter · ↑↓ select · Enter actions · Tab scope (${SCOPE_CYCLE}) · Esc clears the search`
          : `↑↓ select · Enter actions · Tab scope (${SCOPE_CYCLE}) · / search · r run · p pause · t TODOs / status · n add · e edit · c cancel · d delete · Esc close`), 1, 0));
        container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
        return container.render(width);
      },
      invalidate() {
        container.invalidate();
        input.invalidate();
        list?.invalidate();
      },
      handleInput(data: string) {
        // Picker keys are handled here rather than by SelectList, as in pi-prompt-history.
        if (matchesKey(data, Key.tab)) {
          view.scope = (view.scope + 1) % groups.length;
          rebuild(false);
        } else if (matchesKey(data, Key.shift("tab"))) {
          view.scope = (view.scope + groups.length - 1) % groups.length;
          rebuild(false);
        } else if (matchesKey(data, Key.up)) move(-1);
        else if (matchesKey(data, Key.down)) move(1);
        else if (matchesKey(data, Key.pageUp)) move(-10);
        else if (matchesKey(data, Key.pageDown)) move(10);
        else if (matchesKey(data, Key.enter)) {
          const goal = matches[selectedIndex];
          if (goal) { done({ type: "open", goal }); return; }
        } else if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) {
          if (view.searching || view.query) clearSearch();
          else { done({ type: "close" }); return; }
        } else if (view.searching) {
          input.handleInput(data);
          view.query = input.getValue();
          rebuild(false);
        } else if (matchesKey(data, "/")) {
          setSearching(true);
        } else {
          const key = SHORTCUTS.find((letter) => matchesKey(data, letter));
          if (key) { done({ type: "key", key, goal: matches[selectedIndex] }); return; }
        }
        tui.requestRender();
      },
    };
  });
}

/**
 * TUI TODO list under a status header (status, progress, time, TODO in focus): symbol and text, with
 * time and note on a grey second line. Resolves the chosen index; read-only lists only browse.
 */
export function showTodoList(ctx: ExtensionContext, header: readonly string[], todos: readonly GoalTodo[], initial = 0, readOnly = false): Promise<number | undefined> {
  return ctx.ui.custom<number | undefined>((tui, theme, _keybindings, done) => {
    const paint: Paint = (color, text) => theme.fg(color, text);
    let index = Math.max(0, Math.min(initial, todos.length - 1));
    const container = new Container();
    return {
      render(width: number) {
        container.clear();
        container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
        const [headline, ...meta] = header;
        if (headline) container.addChild(new Text(truncateToWidth(theme.bold(headline), Math.max(10, width - 2), "…"), 1, 0));
        for (const line of meta) container.addChild(new Text(theme.fg("dim", line), 1, 0));
        if (!todos.length) container.addChild(new Text(theme.fg("warning", "No TODOs yet"), 1, 0));
        // Scroll long lists: keep the selection within a window of at most 10 TODOs.
        const size = 10;
        const start = Math.max(0, Math.min(index - Math.floor(size / 2), todos.length - size));
        const end = Math.min(todos.length, start + size);
        if (start > 0) container.addChild(new Text(theme.fg("dim", `    … ${start} above`), 1, 0));
        todos.slice(start, end).forEach((todo, offset) => {
          const position = start + offset;
          const [first, ...rest] = todoListLines(todo, paint);
          const selected = position === index;
          // One row per TODO and per note keeps the list and its key hint on screen; the full
          // text is shown in the dialog opened with Enter.
          const fit = (line: string) => truncateToWidth(line, Math.max(10, width - 2), "…");
          container.addChild(new Text(fit(`${selected ? theme.fg("accent", "→ ") : "  "}${selected ? theme.bold(first!) : first}`), 1, 0));
          for (const line of rest) container.addChild(new Text(fit(`  ${line}`), 1, 0));
        });
        if (end < todos.length) container.addChild(new Text(theme.fg("dim", `    … ${todos.length - end} below`), 1, 0));
        container.addChild(new Text(theme.fg("dim", readOnly ? "read-only (goal of another workspace) · ↑↓ browse · Esc back" : "↑↓ select · Enter mark complete / reopen · Esc back"), 1, 0));
        container.addChild(new DynamicBorder((text: string) => theme.fg("accent", text)));
        return container.render(width);
      },
      invalidate() { container.invalidate(); },
      handleInput(data: string) {
        if (matchesKey(data, Key.up)) index = Math.max(0, index - 1);
        else if (matchesKey(data, Key.down)) index = Math.min(todos.length - 1, index + 1);
        else if (matchesKey(data, Key.enter)) { if (!readOnly && todos[index]) { done(index); return; } }
        else if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) { done(undefined); return; }
        tui.requestRender();
      },
    };
  });
}
