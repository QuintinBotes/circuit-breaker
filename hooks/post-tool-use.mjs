#!/usr/bin/env node
// What a diagnostic actually did, recorded before anybody interprets it.
//
// The raw result and the model's reading of it are two different fields on purpose. An
// agent that writes "this confirms the leak" into the same place the exit code lives has
// made its conclusion unfalsifiable by the next reader.

import { CB, classifyTool, load, onlyCb, redact, save, treeOf, withLock } from "../lib/controller.mjs";
import { readHook, respond, rootFor } from "./io.mjs";

const event = await readHook();
const root = rootFor(event);

let state;
try {
  state = load(root);
} catch {
  respond({});
}

/**
 * The result, from whichever of the two events carried it.
 *
 * Claude Code sends a Bash command that succeeded as PostToolUse, with no exit code, and one
 * that failed as PostToolUseFailure, with the code at the front of `error`. Some commands
 * exit non-zero without failing (a grep that matched nothing) and some have not finished (a
 * background run). Those come back as `null`, which is not the same as zero.
 */
function readResult({ hook_event_name: name, tool_name: tool, tool_input: input, ...event }) {
  if (name === "PostToolUseFailure") {
    const text = String(event.error ?? "");
    const code = /^Exit code (\d+)/.exec(text);
    return { text, exit: code ? Number(code[1]) : event.is_interrupt ? 130 : null };
  }
  const response = event.tool_response ?? "";
  if (typeof response === "string") return { text: response, exit: null };
  const text = [response.stdout, response.stderr, response.output, response.content]
    .filter((part) => typeof part === "string" && part)
    .join("\n");
  const unfinished =
    input?.run_in_background || response.backgroundTaskId || response.returnCodeInterpretation;
  const exit = response.interrupted ? 130 : tool !== "Bash" || unfinished ? null : 0;
  return { text: text || JSON.stringify(response).slice(0, 2000), exit };
}

const tool = String(event.tool_name ?? "");
const command = redact(String(event.tool_input?.command ?? ""));
// A browser or an API client answers a gate the same way a shell command does, so what it
// did is evidence too. Without this, a UI verification leaves no trace and the matrix has
// a row nobody can check.
const action = command.trim() || (classifyTool(tool) === "diagnostic" ? tool : "");
if (!action || onlyCb(command)) respond({});

// Only where evidence is the point. A read in OBSERVE is not an experiment, and recording
// every `ls` would bury the four commands that decided something.
const reproducing = action === state.reproduction?.command.trim();
if (!["EXPERIMENT", "VERIFY"].includes(state.state) && !reproducing) respond({});

const { text, exit } = readResult(event);
// What a gate's answer is measured against. Only in VERIFY, because it costs a `git diff`.
const tree = state.state === "VERIFY" ? treeOf(state, root) : undefined;
let run;
// Under the lock and re-read: this hook fires while the agent is running its own cb
// commands, and an unguarded load-modify-save between them loses whichever wrote first.
try {
  withLock(root, () => {
    state = load(root);
    state.runs = (state.runs ?? 0) + 1;
    run = `R${state.runs}`;
    // Kept apart from the log, which forgets its oldest entries.
    if (reproducing && exit > 0 && !state.verification) state.reproduction.failed = run;
    state.log.push({
      run,
      at: new Date().toISOString(),
      event: "observation",
      state: state.state,
      tool,
      command: action,
      exit,
      failed: event.hook_event_name === "PostToolUseFailure" || undefined,
      // The tail rather than the whole: what a person checking a claim needs is the summary
      // line, and a megabyte of build output in a state file makes the file unreadable. Capped
      // by bytes as well as lines, because one five-megabyte line is still one line.
      tail: text.split("\n").filter(Boolean).slice(-8).join("\n").slice(-2000),
      tree,
    });
    if (state.log.length > 500) state.log.splice(0, state.log.length - 500);
    save(state, root);
  });
} catch (error) {
  respond({ systemMessage: `circuit-breaker could not record that run. ${error.message.trim()}` });
}

const open = state.hypotheses.filter((h) => h.status === "open").map((h) => h.id);
const recorded = `circuit-breaker: that run is recorded as ${run}${exit === null ? "" : ` (exit ${exit})`}.`;
const next = {
  EXPERIMENT:
    ` It is not evidence until it is classified. Run: ${CB} experiment record --hypothesis ` +
    `<${open.join("|") || "id"}> --run ${run} ${exit === null ? "--exit <the exit code you saw> " : ""}` +
    `--classification supports|falsifies|inconclusive. ` +
    `"Interesting" and "seems likely" are not classifications.`,
  VERIFY:
    ` If it answers a gate: ${CB} gate <id> --run ${run} --result pass|fail|unknown ` +
    `--evidence "<the line that shows it>".`,
};
respond({
  hookSpecificOutput: {
    hookEventName: event.hook_event_name === "PostToolUseFailure" ? "PostToolUseFailure" : "PostToolUse",
    additionalContext: recorded + (next[state.state] ?? ""),
  },
});
