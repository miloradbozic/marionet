import path from "node:path";
import { mkdirSync } from "node:fs";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { chromium } from "playwright";
import { loadRunConfig } from "../mcp/server-registry.js";
import { ensureChrome } from "../mcp/ensure-chrome.js";
import { PolicyEngine } from "../policy/policy-engine.js";
import { RunLogger } from "../logging/run-logger.js";
import { renderTranscript } from "../logging/transcript-renderer.js";
import { computeRunStats, renderRunStats } from "../logging/run-stats.js";
import { loadClientProfile, type ClientProfile } from "../clients/client-profile.js";
import { startCapture, type CaptureEvent } from "./capture.js";
import {
  buildFinishTask,
  buildNavigateStep,
  buildVerification,
  createTranslateState,
  escapeForPattern,
  flushRemaining,
  processEvent,
  type LoggedStep,
} from "./translate.js";

/**
 * Lets a human demonstrate a browser task once, by hand, in the same
 * CDP-attached Chrome the agent loop uses -- while marionet silently
 * translates their clicks/typing/Enter-presses into the exact event shapes
 * the LLM loop produces, so `marionet compile <run-id>` works unmodified
 * afterward. No LLM, no MCP server, no PolicyEngine gating: a human acting
 * directly in their own browser isn't a policy-gated agent action, the same
 * trust model already applied to manual login (see mcp-servers/browser).
 */
export async function runRecordCommand(repoRoot: string, task: string, clientName: string | undefined): Promise<void> {
  const runConfig = loadRunConfig(path.join(repoRoot, "config", "run.config.json"));
  const profile: ClientProfile | undefined = clientName ? loadClientProfile(repoRoot, clientName) : undefined;
  // Constructed only to populate meta.policySnapshot/policySourcePath for audit-trail
  // parity with other run types -- .evaluate() is never called; nothing here is gated.
  const policy = new PolicyEngine(path.join(repoRoot, "config", "policy.json5"), profile?.policyPath);

  await ensureChrome(runConfig.browser.cdpEndpoint);
  mkdirSync(path.join(repoRoot, "runs"), { recursive: true });

  const logger = new RunLogger(path.join(repoRoot, "runs"), {
    task,
    client: profile?.name,
    model: runConfig.model,
    maxTurns: 0,
    maxCostUsd: 0,
    pricing: runConfig.pricing,
    recordedBy: "human",
    policySnapshot: policy.snapshot,
    policySourcePath: policy.sourcePath,
  });

  console.log(`marionet record ${logger.runId}`);
  if (profile) console.log(`client: ${profile.name}`);
  console.log(`task: ${task}`);

  const browser = await chromium.connectOverCDP(runConfig.browser.cdpEndpoint);
  const context = browser.contexts()[0] ?? (await browser.newContext());
  const page = context.pages().find((p) => !p.isClosed()) ?? (await context.newPage());

  const translateState = createTranslateState();
  let iter = 0;
  const logStep = (step: LoggedStep): void => {
    logger.setIter(iter++);
    logger.log(step.modelResponse);
    logger.log(step.toolResult);
    console.log(`» recorded: ${step.toolResult.content[0]!.text}`);
  };

  logStep(buildNavigateStep(translateState, page.url(), await page.title()));

  let mode: "recording" | "awaiting-verification" = "recording";
  let verificationTarget: CaptureEvent | undefined;

  const capture = await startCapture(context, page);
  capture.onEvent((event) => {
    if (mode === "recording") {
      for (const step of processEvent(translateState, event)) logStep(step);
    } else if (mode === "awaiting-verification" && event.type === "click") {
      verificationTarget = event;
      console.log(
        `» target selected: ${event.selector}${event.name ? ` [${event.role} "${event.name}"]` : ""} -- click a different element to change, or press Enter to confirm.`,
      );
    }
  });

  const rl = readline.createInterface({ input: stdin, output: stdout });
  try {
    await rl.question(
      "\nRecording started. Perform the task in your browser now -- every click, field entry, and Enter-press is captured.\nPress Enter here when you're finished...\n",
    );
    for (const step of flushRemaining(translateState)) logStep(step);

    mode = "awaiting-verification";
    console.log("\nNow click the element in the browser that shows the answer (e.g. the price).");

    let expectPattern = "";
    let resultText = "";
    let verificationSelector = "";
    for (;;) {
      await rl.question("Click it, then press Enter here to confirm...\n");
      if (!verificationTarget) {
        console.log("No element was clicked yet in the browser -- click one, then press Enter again.");
        continue;
      }
      let text: string;
      try {
        text = (await verificationTarget.page.locator(verificationTarget.selector).innerText()).trim();
      } catch (err) {
        console.log(
          `Could not read that element (${err instanceof Error ? err.message : String(err)}). Click a different, more specific element, then press Enter again.`,
        );
        verificationTarget = undefined;
        continue;
      }
      console.log(`Read: "${text}"`);
      const answer = (await rl.question("Use this as the expected result? [Y/n], or type a regex to match instead: ")).trim();
      if (answer === "" || /^y(es)?$/i.test(answer)) {
        expectPattern = escapeForPattern(text);
        resultText = text;
        verificationSelector = verificationTarget.selector;
        break;
      }
      if (/^n(o)?$/i.test(answer)) {
        console.log("OK -- click a different element, then press Enter again.");
        verificationTarget = undefined;
        continue;
      }
      expectPattern = answer;
      resultText = text;
      verificationSelector = verificationTarget.selector;
      break;
    }

    const verification = buildVerification(verificationSelector, expectPattern, resultText);
    logger.log({ ...verification });
    if (!verification.matched) {
      console.log(
        "\nWarning: that regex did NOT match the read value. This run will not pass `marionet compile`'s trust check -- re-run record with a corrected pattern, or accept the default (no custom regex) next time.",
      );
    }

    const summaryAnswer = (await rl.question(`\nOne-line summary of the outcome [default: "${task}"]: `)).trim();
    logger.log({ ...buildFinishTask(summaryAnswer || task) });
  } finally {
    rl.close();
  }

  logger.finalize("success");
  renderTranscript(logger.runDir);

  console.log(`\nRecorded run ${logger.runId}.`);
  console.log(renderRunStats(computeRunStats(logger.runDir, runConfig.pricing)));
  console.log(`\nCompile it into a skill: npm run marionet -- compile ${logger.runId}`);
  console.log(`log: ${logger.runDir}`);

  // Never browser.close()/context.close(): this is the human's real,
  // already-running Chrome, same one the browser MCP server attaches to and
  // never closes. Explicit exit because the open CDP connection would
  // otherwise keep Node alive.
  process.exit(0);
}
