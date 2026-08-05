import { describe, expect, it } from "vitest";
import {
  buildFinishTask,
  buildNavigateStep,
  buildVerification,
  createTranslateState,
  escapeForPattern,
  flushRemaining,
  processEvent,
  type RawCaptureEvent,
} from "../src/record/translate.js";

describe("processEvent -- fill flush choreography", () => {
  it("flushes a typed value as a fill step before a dropdown-option click, even with no intervening change event", () => {
    // Mirrors Skyscanner's origin/destination autocomplete: the option's
    // mousedown calls preventDefault() to keep the input focused, so native
    // `change` never fires -- only `input` (per keystroke) then a plain `click`
    // on the option. A change-based capture would silently lose the typed text.
    const state = createTranslateState();
    const keystrokes: RawCaptureEvent[] = "Valbry".split("").map((_, i) => ({
      type: "input",
      selector: "#origin-input",
      role: "combobox",
      name: "Origin",
      value: "Valbry".slice(0, i + 1),
    }));
    for (const k of keystrokes) {
      expect(processEvent(state, k)).toEqual([]); // input never emits by itself
    }

    const click: RawCaptureEvent = { type: "click", selector: "[data-testid=option-valbry]", role: "option", name: "Valbry Airport" };
    const steps = processEvent(state, click);

    expect(steps).toHaveLength(2);
    expect(steps[0]!.toolResult.tool).toBe("browser__fill");
    expect(steps[0]!.modelResponse.toolUses[0]!.input).toEqual({ selector: "#origin-input", value: "Valbry" });
    expect(steps[1]!.toolResult.tool).toBe("browser__click");
    expect(steps[1]!.modelResponse.toolUses[0]!.input).toEqual({ selector: "[data-testid=option-valbry]" });
  });

  it("does not re-emit a fill for a field whose value hasn't changed since the last flush", () => {
    const state = createTranslateState();
    processEvent(state, { type: "input", selector: "#q", role: "textbox", name: "Search", value: "abc" });
    const first = processEvent(state, { type: "click", selector: "#go", role: "button", name: "Go" });
    expect(first.filter((s) => s.toolResult.tool === "browser__fill")).toHaveLength(1);

    // Refocus + click again with no new input in between -- value unchanged.
    const second = processEvent(state, { type: "click", selector: "#go", role: "button", name: "Go" });
    expect(second.filter((s) => s.toolResult.tool === "browser__fill")).toHaveLength(0);
    expect(second).toHaveLength(1); // just the click
  });

  it("flushes on Enter using the keydown-time value even without a preceding input event", () => {
    const state = createTranslateState();
    const steps = processEvent(state, { type: "enter", selector: "#search", role: "searchbox", name: "Search", value: "Barcelona" });
    expect(steps).toHaveLength(2);
    expect(steps[0]!.toolResult.tool).toBe("browser__fill");
    expect(steps[0]!.modelResponse.toolUses[0]!.input).toEqual({ selector: "#search", value: "Barcelona" });
    expect(steps[1]!.toolResult.tool).toBe("browser__press");
    expect(steps[1]!.modelResponse.toolUses[0]!.input).toEqual({ key: "Enter", selector: "#search" });
  });

  it("emits a select step with the option label, flushing any pending fill first", () => {
    const state = createTranslateState();
    processEvent(state, { type: "input", selector: "#note", role: "textbox", name: "Note", value: "x" });
    const steps = processEvent(state, { type: "select", selector: "#country", role: "combobox", name: "Country", option: "Spain" });
    expect(steps.map((s) => s.toolResult.tool)).toEqual(["browser__fill", "browser__select"]);
    expect(steps[1]!.modelResponse.toolUses[0]!.input).toEqual({ selector: "#country", option: "Spain" });
  });
});

describe("processEvent -- focusing clicks are suppressed", () => {
  it("emits no step for a click on a textbox/searchbox/combobox (just a focus, not a commit)", () => {
    const state = createTranslateState();
    for (const role of ["textbox", "searchbox", "combobox"]) {
      expect(processEvent(state, { type: "click", selector: "#f", role, name: "Field" })).toEqual([]);
    }
  });

  it("does not flush pending fills on a focusing click (it isn't a commit)", () => {
    const state = createTranslateState();
    processEvent(state, { type: "input", selector: "#a", role: "textbox", name: "A", value: "hello" });
    expect(processEvent(state, { type: "click", selector: "#a", role: "textbox", name: "A" })).toEqual([]);
    // still pending -- a later real commit (e.g. a button click) flushes it.
    const steps = processEvent(state, { type: "click", selector: "#go", role: "button", name: "Go" });
    expect(steps.map((s) => s.toolResult.tool)).toEqual(["browser__fill", "browser__click"]);
  });

  it("still emits a step for a click on a non-focus role like button/option/link", () => {
    const state = createTranslateState();
    for (const role of ["button", "option", "link", "checkbox"]) {
      const steps = processEvent(state, { type: "click", selector: "#x", role, name: "X" });
      expect(steps).toHaveLength(1);
    }
  });
});

describe("result text formatting", () => {
  it("includes the [target: role \"name\"] suffix that trajectory.ts's parseTargetSuffix expects", () => {
    const state = createTranslateState();
    const [step] = processEvent(state, { type: "click", selector: "#save", role: "button", name: "Save" });
    expect(step!.toolResult.content[0]!.text).toBe('Clicked #save [target: button "Save"]');
  });

  it("omits the suffix when there is no accessible name", () => {
    const state = createTranslateState();
    const [step] = processEvent(state, { type: "click", selector: "#icon", role: "generic", name: "" });
    expect(step!.toolResult.content[0]!.text).toBe("Clicked #icon");
  });
});

describe("buildNavigateStep", () => {
  it("logs a browser__navigate step with the current url", () => {
    const state = createTranslateState();
    const step = buildNavigateStep(state, "https://www.skyscanner.net/", "Skyscanner");
    expect(step.toolResult.tool).toBe("browser__navigate");
    expect(step.modelResponse.toolUses[0]!.input).toEqual({ url: "https://www.skyscanner.net/" });
    expect(step.toolResult.content[0]!.text).toBe('Navigated to https://www.skyscanner.net/ ("Skyscanner")');
  });
});

describe("flushRemaining", () => {
  it("flushes a field the human left focused-but-uncommitted at end of recording", () => {
    const state = createTranslateState();
    processEvent(state, { type: "input", selector: "#last", role: "textbox", name: "Last field", value: "final value" });
    const steps = flushRemaining(state);
    expect(steps).toHaveLength(1);
    expect(steps[0]!.toolResult.tool).toBe("browser__fill");
  });

  it("is a no-op when nothing is pending", () => {
    const state = createTranslateState();
    expect(flushRemaining(state)).toEqual([]);
  });
});

describe("buildVerification -- matched is always computed for real", () => {
  it("matches a regex-escaped literal against the exact read value", () => {
    const v = buildVerification("#price", escapeForPattern("£234"), "£234");
    expect(v.matched).toBe(true);
    expect(v.tool).toBe("browser__extract");
    expect(v.args).toEqual({ selector: "#price", format: "text" });
  });

  it("never hardcodes matched:true for a custom regex that does not actually match", () => {
    const v = buildVerification("#price", "^\\$\\d+$", "£234");
    expect(v.matched).toBe(false);
  });

  it("treats an invalid custom regex as unmatched rather than throwing", () => {
    const v = buildVerification("#price", "([unclosed", "£234");
    expect(v.matched).toBe(false);
  });

  it("regex-escapes special characters in the default literal-match pattern", () => {
    const escaped = escapeForPattern("$1,234.56 (approx.)");
    expect(new RegExp(escaped).test("$1,234.56 (approx.)")).toBe(true);
    expect(new RegExp(escaped).test("X1a234a56 Xapproxa")).toBe(false);
  });
});

describe("buildFinishTask", () => {
  it("always reports status success (record only compiles a completed demonstration)", () => {
    expect(buildFinishTask("done")).toEqual({ type: "finish_task", status: "success", summary: "done" });
  });
});
