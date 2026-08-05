import { targetSuffix, type ElementIdentity } from "../../mcp-servers/browser/src/identity.js";

/**
 * Raw DOM observation reported by the page-injected listener (capture.ts).
 * `input` fires per keystroke and only updates pending state -- it never
 * becomes a step by itself (see TranslateState.pendingFills).
 */
export type RawCaptureEvent =
  | { type: "click"; selector: string; role: string; name: string }
  | { type: "input"; selector: string; role: string; name: string; value: string }
  | { type: "select"; selector: string; role: string; name: string; option: string }
  | { type: "enter"; selector: string; role: string; name: string; value: string };

export interface LoggedStep {
  modelResponse: {
    type: "model_response";
    stopReason: string;
    text?: string;
    toolUses: Array<{ id: string; name: string; input: Record<string, unknown> }>;
    usage: { input_tokens: number; output_tokens: number };
  };
  toolResult: {
    type: "tool_result";
    toolUseId: string;
    tool: string;
    isError: boolean;
    durationMs: number;
    content: Array<{ type: "text"; text: string }>;
  };
}

/**
 * Fills are captured per-keystroke (`input`) but only committed as a
 * `browser__fill` step when something else happens next -- a click, a select,
 * an Enter press, or end-of-recording. This "flush before next action" rule
 * (rather than emitting on native `change`/blur) exists because autocomplete
 * / combobox widgets commonly call `preventDefault()` on an option's
 * `mousedown` specifically to keep the input focused, so `change` never
 * fires even though the human typed something meaningful -- exactly
 * Skyscanner's origin/destination fields. Deduped against the last *flushed*
 * value per selector so re-focusing an unchanged field is a no-op.
 */
export interface TranslateState {
  pendingFills: Map<string, { value: string; role: string; name: string }>;
  lastFlushed: Map<string, string>;
  nextId: number;
}

export function createTranslateState(): TranslateState {
  return { pendingFills: new Map(), lastFlushed: new Map(), nextId: 1 };
}

function nextToolUseId(state: TranslateState): string {
  return `rec-${state.nextId++}`;
}

function buildStep(state: TranslateState, tool: string, args: Record<string, unknown>, resultText: string): LoggedStep {
  const id = nextToolUseId(state);
  return {
    modelResponse: {
      type: "model_response",
      stopReason: "tool_calls",
      toolUses: [{ id, name: tool, input: args }],
      usage: { input_tokens: 0, output_tokens: 0 },
    },
    toolResult: {
      type: "tool_result",
      toolUseId: id,
      tool,
      isError: false,
      durationMs: 0,
      content: [{ type: "text", text: resultText }],
    },
  };
}

function flushPending(state: TranslateState): LoggedStep[] {
  const steps: LoggedStep[] = [];
  for (const [selector, pending] of state.pendingFills) {
    if (state.lastFlushed.get(selector) === pending.value) continue;
    const identity: ElementIdentity = { role: pending.role, name: pending.name };
    const text = `Filled ${selector} with "${pending.value}"${targetSuffix(identity)}`;
    steps.push(buildStep(state, "browser__fill", { selector, value: pending.value }, text));
    state.lastFlushed.set(selector, pending.value);
  }
  state.pendingFills.clear();
  return steps;
}

/** Flushes any field the human left focused-but-uncommitted at end of recording. */
export function flushRemaining(state: TranslateState): LoggedStep[] {
  return flushPending(state);
}

/** Roles whose click is just focusing the field -- fully covered by the input/change/enter paths. */
const FOCUS_ONLY_ROLES = new Set(["textbox", "searchbox", "combobox"]);

export function processEvent(state: TranslateState, event: RawCaptureEvent): LoggedStep[] {
  switch (event.type) {
    case "input": {
      state.pendingFills.set(event.selector, { value: event.value, role: event.role, name: event.name });
      return [];
    }
    case "click": {
      // A focusing click on a text field/combobox is a no-op: capturing it too
      // would inject a spurious click step before every fill, and it isn't
      // itself a "commit" so it must not flush pending fills either.
      if (FOCUS_ONLY_ROLES.has(event.role)) return [];
      const flushed = flushPending(state);
      const identity: ElementIdentity = { role: event.role, name: event.name };
      const text = `Clicked ${event.selector}${targetSuffix(identity)}`;
      return [...flushed, buildStep(state, "browser__click", { selector: event.selector }, text)];
    }
    case "select": {
      const flushed = flushPending(state);
      const identity: ElementIdentity = { role: event.role, name: event.name };
      const text = `Selected "${event.option}" in ${event.selector}${targetSuffix(identity)}`;
      return [...flushed, buildStep(state, "browser__select", { selector: event.selector, option: event.option }, text)];
    }
    case "enter": {
      // The Enter keydown's own value may race ahead of its trailing `input`
      // event -- set it directly so the flush below always has the latest text.
      state.pendingFills.set(event.selector, { value: event.value, role: event.role, name: event.name });
      const flushed = flushPending(state);
      const identity: ElementIdentity = { role: event.role, name: event.name };
      const text = `Pressed Enter on ${event.selector}${targetSuffix(identity)}`;
      return [...flushed, buildStep(state, "browser__press", { key: "Enter", selector: event.selector }, text)];
    }
  }
}

export function buildNavigateStep(state: TranslateState, url: string, title: string): LoggedStep {
  const text = `Navigated to ${url} ("${title}")`;
  return buildStep(state, "browser__navigate", { url }, text);
}

export interface VerificationEvent {
  type: "verification";
  tool: string;
  args: Record<string, unknown>;
  expectPattern: string;
  matched: boolean;
  isError: boolean;
  resultText: string;
}

/**
 * `matched` is always computed for real against `resultText` -- never
 * hardcoded true -- because `assertCompilable` (src/compiler/trajectory.ts)
 * trusts this flag as proof the outcome was independently confirmed. A
 * human-supplied custom regex that doesn't actually match must surface as a
 * failed verification, not a silently-forced pass.
 */
export function buildVerification(selector: string, expectPattern: string, resultText: string): VerificationEvent {
  let matched = false;
  try {
    matched = new RegExp(expectPattern).test(resultText);
  } catch {
    matched = false;
  }
  return {
    type: "verification",
    tool: "browser__extract",
    args: { selector, format: "text" },
    expectPattern,
    matched,
    isError: false,
    resultText,
  };
}

export interface FinishTaskEvent {
  type: "finish_task";
  status: "success";
  summary: string;
}

export function buildFinishTask(summary: string): FinishTaskEvent {
  return { type: "finish_task", status: "success", summary };
}

/** Regex-escapes a literal string so it can be used as an exact-match expectPattern. */
export function escapeForPattern(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
