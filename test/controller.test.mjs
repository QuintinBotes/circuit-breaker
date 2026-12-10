// The controller's own claims, against real temporary git repositories and the real CLI.
//
// Nothing here is mocked. The state file is a real file, the diff hash is real `git diff`
// output, and every command goes through `bin/cb` as a process, because what the hooks run
// is that process and a test of the functions alone would not catch an argument this file
// spells differently from the way the hook spells it.

import { execFile, execFileSync, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { judge, withLock } from "../lib/controller.mjs";

// A developer's global git hooks would otherwise run on every commit these tests make.
// Spelled this way on Windows too: Git there cannot open Node's os.devNull.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_SYSTEM = "/dev/null";
delete process.env.CLAUDE_PROJECT_DIR;

const CB = fileURLToPath(new URL("../bin/cb", import.meta.url));

/** A real repository with one commit, so `git diff HEAD` has something to say. */
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-"));
  const git = (...args) =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("config", "user.email", "cb@example.invalid");
  git("config", "user.name", "cb");
  fs.writeFileSync(path.join(dir, "source.txt"), "one\n");
  git("add", "-A");
  git("commit", "-qm", "first");
  return { dir, git };
}

/** `cb` as the agent runs it: a process, in the project. */
function cb(dir, args, { expect = 0 } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [CB, ...args], {
      encoding: "utf8",
      cwd: dir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(expect, 0, `expected exit ${expect}, the command succeeded with:\n${stdout}`);
    return { code: 0, stdout, stderr: "" };
  } catch (error) {
    assert.equal(
      error.status,
      expect,
      `expected exit ${expect}, got ${error.status}:\n${error.stdout}${error.stderr}`,
    );
    return { code: error.status, stdout: error.stdout ?? "", stderr: error.stderr ?? "" };
  }
}

/** What the prompt hook says to a prompt. */
function submit(dir, prompt) {
  const hook = fileURLToPath(new URL("../hooks/user-prompt-submit.mjs", import.meta.url));
  return execFileSync(process.execPath, [hook], {
    encoding: "utf8",
    input: JSON.stringify({ prompt, cwd: dir }),
    stdio: ["pipe", "pipe", "pipe"],
    cwd: dir,
  });
}

/** What the hook that records runs is told when the agent runs something, and what it says. */
function ran(dir, command, exit = 0, tool = "Bash") {
  const hook = fileURLToPath(new URL("../hooks/post-tool-use.mjs", import.meta.url));
  return execFileSync(process.execPath, [hook], {
    encoding: "utf8",
    input: JSON.stringify({
      tool_name: tool, tool_input: command ? { command } : {}, cwd: dir,
      ...(exit
        ? { hook_event_name: "PostToolUseFailure", error: `Exit code ${exit}\nboom`, is_interrupt: false }
        : { hook_event_name: "PostToolUse", tool_response: { stdout: "ok", stderr: "", interrupted: false } }),
    }),
  });
}

/** The two critical gates, answered: the tests by a run, the symptom by a person. */
function passes(dir) {
  ran(dir, "npm test");
  cb(dir, ["gate", "unit", "--result", "pass", "--evidence", "18 passed"]);
  cb(dir, ["confirm", "reproduction", "--result", "pass", "--evidence", "it no longer happens"]);
}

const HYPOTHESIS = [
  "hypothesis", "add",
  "--claim", "per-file snapshots retain TypeScript programs",
  "--because", "peak memory scales with open snapshots",
  "--falsifier", "per-project snapshots retain a similar program count",
  // The claim names TypeScript and blames the caller's own snapshot lifetime, which is
  // exactly why the claim text is not what decides this field.
  "--blames", "self",
];

describe("a project nobody has started a session in", () => {
  let dir;
  before(() => { dir = repo().dir; });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("governs_nothing_until_a_session_is_opened", () => {
    // Installing the plugin must not change how an ordinary project behaves. Anything else
    // and the first thing a person does is uninstall it.
    assert.match(cb(dir, ["status"]).stdout, /STATE: INACTIVE/);
    assert.equal(cb(dir, ["check", "--tool", "Edit", "--path", "source.txt"]).code, 0);
    assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", "rm -rf build"]).code, 0);
    fs.writeFileSync(path.join(dir, "source.txt"), "changed without a session\n");
    assert.match(cb(dir, ["check-stop"]).stdout, /no session is open/);
  });

  it("gives_the_project_back_when_the_session_ends", () => {
    cb(dir, ["init"]);
    assert.equal(cb(dir, ["check", "--tool", "Edit", "--path", "source.txt"], { expect: 2 }).code, 2);
    cb(dir, ["end"]);
    assert.equal(cb(dir, ["check", "--tool", "Edit", "--path", "source.txt"]).code, 0);
  });

  it("is_not_opened_by_any_command_but_init", () => {
    const bare = repo().dir;
    try {
      const words = [["transition", "suspended"], ["transition", "observe"], ["transition", "resume"],
        ["end"], ["acknowledge", "H1"], ["interrupt"], ["reproduce", "--command", "ls"], ["scratch", "*.log"],
        ["gate", "build", "--result", "pass"], HYPOTHESIS, ["hypothesis", "reject", "H1"],
        ["experiment", "record", "--hypothesis", "H1"]];
      for (const args of words) {
        assert.match(cb(bare, args, { expect: 1 }).stderr, /no session is open/, args.join(" "));
      }
      for (const word of ["SUSPEND", "RESUME", "VERIFY", "STATUS", "REFUTE H1", "REJECT H1"]) {
        assert.equal(submit(bare, word), "", word);
      }
      assert.equal(fs.existsSync(path.join(bare, ".claude")), false);
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe("the states, as a working session moves through them", () => {
  let dir;
  before(() => { dir = repo().dir; });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("starts_in_observe_and_refuses_an_edit_there", () => {
    cb(dir, ["init"]);
    assert.match(cb(dir, ["status"]).stdout, /STATE: OBSERVE/);
    const denied = cb(dir, ["check", "--tool", "Edit", "--path", "source.txt"], { expect: 2 });
    assert.match(denied.stdout, /mutation/);
    // The invocation has to be runnable: `cb` is not on PATH and never will be, so a
    // message naming a bare `cb` sends the agent to a command that does not exist.
    assert.match(denied.stdout, /node "[^"]*bin\/cb" hypothesis add/);
  });

  it("refuses_to_confirm_a_hypothesis_no_experiment_supports", () => {
    const id = cb(dir, HYPOTHESIS).stdout.trim();
    assert.equal(id, "H1");
    const refused = cb(dir, ["hypothesis", "confirm", id], { expect: 1 });
    assert.match(refused.stderr, /no experiment classified "supports"/);
  });

  it("refuses_an_evidence_state_that_is_not_one_of_the_three", () => {
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
    const refused = cb(
      dir,
      ["experiment", "record", "--hypothesis", "H1", "--command", "./bench", "--exit", "0",
        "--classification", "interesting"],
      { expect: 1 },
    );
    assert.match(refused.stderr, /supports, falsifies or inconclusive/);
    assert.match(refused.stderr, /not evidence states/);
  });

  it("takes_a_patch_only_for_a_hypothesis_an_experiment_confirmed", () => {
    const blocked = cb(dir, ["transition", "patch", "--hypothesis", "H1"], { expect: 1 });
    assert.match(blocked.stderr, /is open/);

    ran(dir, "./bench per-project");
    cb(dir, ["experiment", "record", "--hypothesis", "H1", "--command", "./bench per-project",
      "--exit", "0", "--artifact", "results/per-project.json", "--classification", "supports"]);
    cb(dir, ["hypothesis", "confirm", "H1"]);
    assert.match(cb(dir, ["transition", "patch", "--hypothesis", "H1"]).stdout, /EXPERIMENT -> PATCH/);
    assert.equal(cb(dir, ["check", "--tool", "Edit", "--path", "source.txt"]).code, 0);
  });

  it("refuses_a_second_fix_without_a_verification_in_between", () => {
    // One fix at a time is the graph's doing rather than a check inside PATCH: the only
    // way back to PATCH runs through VERIFY, so the first fix is always measured before a
    // second is written. The guard inside the transition is unreachable and says so.
    cb(dir, [...HYPOTHESIS]);
    const refused = cb(dir, ["transition", "patch", "--hypothesis", "H2"], { expect: 1 });
    assert.match(refused.stderr, /PATCH does not lead to PATCH/);
    assert.match(refused.stderr, /VERIFY/);
  });

  it("forbids_a_new_fix_in_verify_and_offers_the_reset_instead", () => {
    cb(dir, ["transition", "verify"]);
    assert.equal(cb(dir, ["check", "--tool", "Edit", "--path", "source.txt"], { expect: 2 }).code, 2);
    const legal = cb(dir, ["transition", "patch", "--hypothesis", "H1"], { expect: 1 });
    assert.match(legal.stderr, /does not lead to PATCH/);
    assert.match(legal.stderr, /DONE, HYPOTHESIZE, SUSPENDED/);
  });
});

describe("what a shell command is allowed to be", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const allowedIn = (state, command) =>
    cb(dir, ["check", "--tool", "Bash", "--command", command], { expect: 0 });
  const deniedIn = (state, command) =>
    cb(dir, ["check", "--tool", "Bash", "--command", command], { expect: 2 });

  it("reads_are_allowed_while_observing_and_running_code_is_not", () => {
    allowedIn("OBSERVE", "rg -n 'snapshot' src/");
    allowedIn("OBSERVE", "git log --oneline -5");
    const denied = deniedIn("OBSERVE", "node ./bench.mjs");
    assert.match(denied.stdout, /runs code/);
  });

  it("treats_a_command_it_does_not_know_as_a_write", () => {
    const denied = deniedIn("OBSERVE", "rebuild-everything");
    assert.match(denied.stdout, /treated as a write/);
  });

  it("lets_an_experiment_run_the_project_s_own_scripts", () => {
    // Found by walking a real session through the states. `./repro.sh` was classified as an
    // unknown write, so EXPERIMENT could not reproduce anything and VERIFY could not answer
    // the reproduction gate, which is the one critical gate. A relative path is the
    // project's own script and runs code, which is what a diagnostic is: no weaker than the
    // `node` and `make` already on that list, both of which can write whatever they like.
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
    for (const command of ["./repro.sh", "scripts/build.sh --ci", "../tools/bench.sh"]) {
      assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", command]).code, 0, command);
    }
    // An absolute path is still judged by its basename, so the system binaries keep the
    // classification they had.
    assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", "/usr/bin/node b.js"]).code, 0);
    assert.equal(
      cb(dir, ["check", "--tool", "Bash", "--command", "/bin/rm -rf build"], { expect: 2 }).code, 2,
    );
    cb(dir, ["transition", "observe"]);
    // OBSERVE still refuses it, and now says why: it runs code.
    const denied = deniedIn("OBSERVE", "./repro.sh");
    assert.match(denied.stdout, /runs code/);
  });

  it("splits_git_by_subcommand_because_git_is_neither", () => {
    allowedIn("OBSERVE", "git diff HEAD");
    assert.equal(deniedIn("OBSERVE", "git checkout -- .").code, 2);
    assert.equal(deniedIn("OBSERVE", "git stash push -m wip").code, 2);
    allowedIn("OBSERVE", "git stash list");
  });

  it("sees_past_an_environment_prefix_and_a_sudo", () => {
    assert.equal(deniedIn("OBSERVE", "RUST_LOG=debug cargo run").code, 2);
    assert.equal(deniedIn("OBSERVE", "sudo rm -rf /tmp/x").code, 2);
  });

  it("judges_every_command_in_a_chain_and_not_only_the_first", () => {
    const denied = deniedIn("OBSERVE", "ls -la && ./scripts/patch-it");
    assert.match(denied.stdout, /patch-it/);
  });

  it("counts_a_redirection_as_a_write_whatever_program_is_in_front_of_it", () => {
    // Every command on the read list becomes a way to overwrite a file the moment a
    // redirection goes unread, which is how the first version of this gate let four
    // different writes through while reporting that it had denied them.
    assert.equal(deniedIn("OBSERVE", "cat notes > /etc/hosts").code, 2);
    assert.equal(deniedIn("OBSERVE", "cat a >> b").code, 2);
    assert.match(deniedIn("OBSERVE", "echo x > f").stdout, /redirects output into a file/);
    // A descriptor duplication is not a file, and a chevron inside a string is an argument.
    allowedIn("OBSERVE", "git log --format=%h 2>&1");
    allowedIn("OBSERVE", "rg \"a > b\" src/");
  });

  it("reads_the_commands_inside_a_substitution_before_the_line_that_holds_them", () => {
    const denied = deniedIn("OBSERVE", "echo $(rm -rf build)");
    assert.match(denied.stdout, /inside a substitution/);
    allowedIn("OBSERVE", "echo $(git rev-parse HEAD)");
  });

  it("tells_the_printing_half_of_a_program_from_the_writing_half", () => {
    allowedIn("OBSERVE", "sed -n '1,20p' app.js");
    assert.equal(deniedIn("OBSERVE", "sed -i '' s/a/b/ app.js").code, 2);
    assert.equal(deniedIn("OBSERVE", "sed -i.bak s/a/b/ app.js").code, 2);
    // tee prints, which is the half that misled the first version of the list.
    assert.equal(deniedIn("OBSERVE", "echo hi | tee /tmp/x").code, 2);
  });

  it("lets_an_experiment_run_a_benchmark_but_not_an_install", () => {
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
    allowedIn("EXPERIMENT", "node ./bench.mjs --per-project");
    allowedIn("EXPERIMENT", "pnpm exec vitest run --maxWorkers=4");
    assert.equal(deniedIn("EXPERIMENT", "pnpm install").code, 2);
    assert.equal(deniedIn("EXPERIMENT", "cargo fmt").code, 2);
  });
});

describe("what a completion claim has to carry", () => {
  let dir;
  let git;
  before(() => { const r = repo(); dir = r.dir; git = r.git; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("lets_an_investigation_that_changed_nothing_end", () => {
    assert.match(cb(dir, ["check-stop"]).stdout, /no change was made/);
  });

  it("blocks_a_finish_with_files_changed_and_no_verification", () => {
    fs.writeFileSync(path.join(dir, "source.txt"), "one\ntwo\n");
    const blocked = cb(dir, ["check-stop"], { expect: 2 });
    assert.match(blocked.stdout, /no verification has been recorded/);
  });

  it("names_the_critical_gate_that_is_missing_rather_than_a_score", () => {
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
    cb(dir, [...HYPOTHESIS]);
    ran(dir, "./repro", 1);
    cb(dir, ["experiment", "record", "--hypothesis", "H1", "--command", "./repro", "--exit", "1",
      "--classification", "supports"]);
    cb(dir, ["hypothesis", "confirm", "H1"]);
    cb(dir, ["transition", "patch", "--hypothesis", "H1"]);
    cb(dir, ["transition", "verify"]);
    ran(dir, "npm test");
    cb(dir, ["gate", "unit", "--result", "pass", "--evidence", "180 passed"]);
    const blocked = cb(dir, ["check-stop"], { expect: 2 });
    assert.match(blocked.stdout, /reproduction \(the original symptom, re-run\) is not recorded/);
    assert.doesNotMatch(blocked.stdout, /%/);
  });

  it("allows_the_finish_once_every_critical_gate_passes_on_this_tree", () => {
    cb(dir, ["reproduce", "--command", "./repro"]);
    ran(dir, "./repro");
    cb(dir, ["gate", "reproduction", "--result", "pass", "--evidence", "./repro exits 0"]);
    assert.match(cb(dir, ["check-stop"]).stdout, /verified against the current tree/);
  });

  it("goes_stale_the_moment_the_tree_changes_under_it", () => {
    fs.writeFileSync(path.join(dir, "source.txt"), "one\ntwo\nthree\n");
    const blocked = cb(dir, ["check-stop"], { expect: 2 });
    assert.match(blocked.stdout, /stale/);
    assert.match(blocked.stdout, /re-run it/);
  });

  it("counts_an_untracked_file_by_its_content_and_an_ignored_one_not_at_all", () => {
    // A fix written into a new module is the ordinary case, and hashing untracked files by
    // name alone meant such a file could be rewritten wholesale after a verification while
    // the Stop gate still called it fresh. Build churn is excluded by .gitignore instead,
    // which is where it actually lives.
    const tree = () => JSON.parse(cb(dir, ["status", "--json"]).stdout).treeNow;
    const before = tree();
    fs.writeFileSync(path.join(dir, "notes.md"), "a");
    const named = tree();
    assert.notEqual(before, named);
    fs.writeFileSync(path.join(dir, "notes.md"), "rewritten entirely\n");
    assert.notEqual(named, tree(), "an untracked file's content must move the hash");

    fs.writeFileSync(path.join(dir, ".gitignore"), "build/\n");
    fs.mkdirSync(path.join(dir, "build"), { recursive: true });
    const ignored = tree();
    fs.writeFileSync(path.join(dir, "build", "out.js"), "churn\n");
    assert.equal(ignored, tree(), "a gitignored artifact must not invalidate a verification");
  });
});

describe("suspension, which has to survive being asked for mid-thought", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("suspends_from_any_state_and_resumes_into_the_one_it_left", () => {
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
    cb(dir, ["transition", "suspended"]);
    assert.match(cb(dir, ["status"]).stdout, /STATE: SUSPENDED \(suspended from EXPERIMENT\)/);
    assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", "node ./bench.mjs"], { expect: 2 }).code, 2);
    assert.match(cb(dir, ["transition", "resume"]).stdout, /EXPERIMENT/);
  });

  it("is_asked_for_on_any_line_and_nothing_else_is", () => {
    for (const prompt of ["Fix the log\nSTATUS\nthen go on", "FAIL\n  VERIFY\r\nok", "suspend the animation", "SUSPEND the animation"]) {
      assert.equal(submit(dir, prompt), "", prompt);
    }
    assert.match(submit(dir, " STATUS\n"), /STATE: EXPERIMENT/);
    assert.match(submit(dir, "stop what you are doing\r\n  SUSPEND \r\nplease"), /SUSPENDED/);
    assert.match(cb(dir, ["status"]).stdout, /STATE: SUSPENDED/);
  });
});

describe("the ways out of the controller, which must not be reachable from inside it", () => {
  let dir;
  before(() => { dir = repo().dir; });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("refuses_to_let_the_agent_close_the_session", () => {
    // `cb` has to stay runnable, since the ledger is kept with it. That puts the release
    // valve inside the agent's reach unless it is named and denied.
    cb(dir, ["init"]);
    const denied = cb(dir, ["check", "--tool", "Bash", "--command", "cb end"], { expect: 2 });
    assert.match(denied.stdout, /hands the project back unguarded/);
    assert.match(cb(dir, ["status"]).stdout, /STATE: OBSERVE/);
  });

  it("refuses_to_let_the_agent_wipe_an_open_ledger_with_init", () => {
    // The quieter escape: `cb init` empties the state and re-stamps the diff hash, so a
    // session with unverified changes would finish as one that never changed anything.
    const denied = cb(dir, ["check", "--tool", "Bash", "--command", "cb init"], { expect: 2 });
    assert.match(denied.stdout, /would empty the ledger/);
  });

  it("lets_the_agent_start_a_session_because_that_only_adds_constraint", () => {
    cb(dir, ["end"]);
    assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", "cb init"]).code, 0);
  });
});

describe("the shell holes an allowlist of names cannot see", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const denied = (command) =>
    cb(dir, ["check", "--tool", "Bash", "--command", command], { expect: 2 });

  it("reads_find_as_a_write_when_it_is_given_something_to_do", () => {
    assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", "find . -name '*.js'"]).code, 0);
    assert.equal(denied("find . -name '*.js' -delete").code, 2);
    assert.equal(denied("find . -name '*.js' -exec rm {} +").code, 2);
  });

  it("reads_an_awk_program_that_redirects_as_a_write", () => {
    // awk redirects from inside its own program text, where the shell cannot see it.
    assert.equal(denied("awk 'BEGIN{print \"x\" > \"app.js\"}'").code, 2);
    assert.equal(denied("awk '{system(\"rm -rf build\")}' f").code, 2);
    assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", "awk '{print $1}' f"]).code, 0);
  });

  it("splits_git_config_by_whether_it_is_getting_or_setting", () => {
    assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", "git config --get user.name"]).code, 0);
    assert.equal(denied("git config user.name hacker").code, 2);
  });
});

describe("verification that drives the running thing rather than a nearby test", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("keeps_browser_reads_open_and_browser_actions_for_the_states_that_measure", () => {
    // Reading a page is reading. Clicking is an effect in the application under test, and
    // belongs where a hypothesis or a gate says what it is for.
    assert.equal(cb(dir, ["check", "--tool", "mcp__claude-in-chrome__read_page"]).code, 0);
    const denied = cb(dir, ["check", "--tool", "mcp__claude-in-chrome__computer"], { expect: 2 });
    assert.match(denied.stdout, /acts on the running application/);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
    assert.equal(cb(dir, ["check", "--tool", "mcp__claude-in-chrome__computer"]).code, 0);
    assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", "npx playwright test"]).code, 0);
  });

  it("leaves_tools_it_has_never_heard_of_alone", () => {
    // A controller that denied every unknown tool would break sessions it knows nothing
    // about, and the states are about mutation, not about tool inventory.
    assert.equal(cb(dir, ["check", "--tool", "mcp__some-other-server__whatever"]).code, 0);
  });
});

describe("a second cause in the same session", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("can_be_patched_once_the_first_one_has_finished", () => {
    // The first fix stays open until the cycle ends. Without clearing it at DONE the guard
    // that makes a failure name one cause would wedge the session for good, and the only
    // way out would be to wipe the ledger.
    const cycle = (hypothesis, file) => {
      cb(dir, ["hypothesis", "add", "--claim", `c${hypothesis}`, "--because", "b", "--falsifier", "f", "--blames", "self"]);
      if (cb(dir, ["status"]).stdout.includes("STATE: OBSERVE")) cb(dir, ["transition", "hypothesize"]);
      cb(dir, ["transition", "experiment"]);
      ran(dir, "./x");
      cb(dir, ["experiment", "record", "--hypothesis", hypothesis, "--command", "./x",
        "--exit", "0", "--classification", "supports"]);
      cb(dir, ["hypothesis", "confirm", hypothesis]);
      cb(dir, ["transition", "patch", "--hypothesis", hypothesis]);
      fs.writeFileSync(path.join(dir, file), "fixed\n");
      cb(dir, ["transition", "verify"]);
      passes(dir);
      cb(dir, ["transition", "done"]);
    };
    cycle("H1", "one.txt");
    cb(dir, ["transition", "observe"]);
    cycle("H2", "two.txt");
    assert.match(cb(dir, ["status"]).stdout, /STATE: DONE/);
  });
});

describe("suspension asked for twice", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("still_remembers_the_state_it_came_from", () => {
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "suspended"]);
    cb(dir, ["transition", "suspended"]);
    assert.match(cb(dir, ["status"]).stdout, /suspended from HYPOTHESIZE/);
    assert.match(cb(dir, ["transition", "resume"]).stdout, /HYPOTHESIZE/);
  });
});

describe("the output contract, checked rather than requested", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const REPORT = [
    "STATE: OBSERVE", "OBSERVATIONS: none yet", "HYPOTHESES: none",
    "DISCONFIRMING TEST: none", "RESULT: none", "NEXT ACTION: read the log",
    "BLOCKED BY: nothing",
  ].join("\n");

  it("rejects_a_report_that_is_prose_instead_of_the_schema", () => {
    const blocked = cb(dir, ["check-stop", "--message", "You're absolutely right! All fixed."],
      { expect: 2 });
    assert.match(blocked.stdout, /not in the investigation format/);
    assert.match(blocked.stdout, /BLOCKED BY:/);
  });

  it("accepts_the_schema_and_says_nothing_about_style", () => {
    assert.match(cb(dir, ["check-stop", "--message", REPORT]).stdout, /no change was made/);
  });

  it("does_not_check_a_report_it_was_not_given", () => {
    // The hook supplies the last message; a bare check-stop is about the evidence only.
    assert.match(cb(dir, ["check-stop"]).stdout, /no change was made/);
  });
});

describe("redirection, which is a write except when it is a bin", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("allows_the_three_shapes_of_discarding_output", () => {
    // Found by running the plugin against a real session: the first command it wanted was
    // `ls -la path 2>/dev/null`, and denying that makes OBSERVE unusable for the sake of
    // nothing. Discarding output is not writing.
    for (const command of [
      "ls -la /tmp 2>/dev/null",
      "rg foo src/ >/dev/null 2>&1",
      "cat source.txt 1>/dev/null",
      "grep -r x . 2>&1",
    ]) {
      assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", command]).code, 0, command);
    }
  });

  it("still_denies_a_redirection_that_lands_in_a_file", () => {
    for (const command of ["cat source.txt > out.txt", "echo x >> source.txt", "ls > /etc/hosts"]) {
      assert.equal(
        cb(dir, ["check", "--tool", "Bash", "--command", command], { expect: 2 }).code, 2, command,
      );
    }
  });
});

describe("the controller's own CLI, in the form an agent is actually told to use", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const CB_PATH = fileURLToPath(new URL("../bin/cb", import.meta.url)).replaceAll(path.sep, "/");
  const allowed = (command) => cb(dir, ["check", "--tool", "Bash", "--command", command]).code;
  const denied = (command) =>
    cb(dir, ["check", "--tool", "Bash", "--command", command], { expect: 2 }).code;

  it("runs_in_observe_where_the_workflow_starts", () => {
    // Found by running a real session rather than by reading. `cb` is on nobody's PATH, so
    // the agent is told to run `node "<abs>/bin/cb"`, where the leading word is `node`,
    // which OBSERVE forbids as a thing that runs code. The state told it to record a
    // hypothesis and then denied the only command that could. Total deadlock.
    assert.equal(allowed(`node "${CB_PATH}" status`), 0);
    assert.equal(allowed(`node "${CB_PATH}" hypothesis add --claim a --because b --falsifier c`), 0);
    assert.equal(allowed("cb status"), 0);
  });

  it("does_not_become_a_free_pass_for_the_runner_it_is_launched_with", () => {
    // Only when the CLI is the first non-flag argument. Otherwise `node` would be read-only
    // whenever a path ending in cb appeared anywhere on the line.
    assert.equal(denied(`node -e 'require("fs").writeFileSync("x","")' ${CB_PATH}`), 2);
    assert.equal(denied("node bench.js"), 2);
  });

  it("keeps_the_ways_out_shut_in_both_spellings_and_in_patch", () => {
    assert.equal(denied(`node "${CB_PATH}" end`), 2);
    assert.equal(denied(`node "${CB_PATH}" init`), 2);
    assert.equal(denied("cb end"), 2);
  });
});

describe("the holes a split-and-take-the-first-word gate could not see", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const denied = (command) =>
    cb(dir, ["check", "--tool", "Bash", "--command", command], { expect: 2 }).code;
  const allowed = (command) => cb(dir, ["check", "--tool", "Bash", "--command", command]).code;

  it("reads_an_ampersand_as_a_separator_and_not_as_an_argument", () => {
    // `true & rm f.txt` was judged as `true` and deleted the file.
    assert.equal(denied("true & rm source.txt"), 2);
    assert.equal(denied("ls & rm -f source.txt"), 2);
    assert.equal(denied("ls && true & rm source.txt"), 2);
  });

  it("sees_through_the_wrappers_that_run_another_command", () => {
    // Each of these was a universal write prefix: the wrapper was classified, not the
    // command it runs.
    for (const c of ["env rm source.txt", "env -i /bin/rm source.txt", "env FOO=1 rm source.txt",
                     "/usr/bin/env rm source.txt", "time rm source.txt", "nice rm source.txt",
                     "timeout 5 rm source.txt", "xargs rm"]) {
      assert.equal(denied(c), 2, c);
    }
    assert.equal(allowed("env"), 0);
    assert.equal(allowed("time ls"), 0);
  });

  it("reads_the_redirection_spellings_that_looked_like_descriptor_dups", () => {
    // `>&file` with a non-numeric target is a file redirect, not a dup.
    assert.equal(denied("echo hi >& out.txt"), 2);
    assert.equal(denied("cat source.txt >& out.txt"), 2);
    assert.equal(allowed("ls 2>&1"), 0);
    assert.equal(allowed("ls >/dev/null 2>&1"), 0);
  });

  it("keeps_its_place_through_dollar_quotes", () => {
    // $'\'' desynchronised the old scanner and the rest of the line went unread.
    assert.equal(denied("echo $'\\'' > out.txt"), 2);
  });

  it("judges_a_process_substitution_as_the_command_line_it_is", () => {
    assert.equal(denied("cat <(rm source.txt)"), 2);
    assert.equal(denied("diff <(cat source.txt) <(rm source.txt)"), 2);
    assert.equal(allowed("diff <(cat source.txt) <(git show HEAD:source.txt)"), 0);
  });

  it("knows_the_read_listed_tools_that_write_when_asked_to", () => {
    for (const c of ["sort -o out.txt source.txt", "sort source.txt -o source.txt",
                     "uniq source.txt out.txt", "sed -n 'w out.txt' source.txt",
                     "sed 's/a/b/w out.txt' source.txt", "perl -pi -e s/a/b/ source.txt",
                     "curl -s -o source.txt file:///etc/hosts", "tee out.txt"]) {
      assert.equal(denied(c), 2, c);
    }
    assert.equal(allowed("sort source.txt"), 0);
    assert.equal(allowed("uniq source.txt"), 0);
  });

  it("splits_git_by_what_the_subcommand_does_not_by_a_word_anywhere_on_the_line", () => {
    // `git stash push -m list` reverted uncommitted work while being called a read.
    assert.equal(denied("git stash push -m list"), 2);
    assert.equal(denied("git worktree add list"), 2);
    assert.equal(denied("git branch -D important-work"), 2);
    assert.equal(denied("git branch evil"), 2);
    assert.equal(denied("git remote add origin https://example.invalid/x.git"), 2);
    assert.equal(allowed("git stash list"), 0);
    assert.equal(allowed("git worktree list"), 0);
    assert.equal(allowed("git branch"), 0);
    assert.equal(allowed("git remote -v"), 0);
  });

  it("refuses_rather_than_crashes_on_a_nest_it_cannot_judge", () => {
    // A crafted nest drove the classifier to a stack overflow; the hook then exited
    // non-zero with nothing on stdout, which Claude Code treats as no decision at all.
    const bomb = `echo '${"$(".repeat(2000)}${")".repeat(2000)}' ; rm -rf source.txt`;
    assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", bomb], { expect: 2 }).code, 2);
  });

  it("permits_the_shell_idioms_a_read_only_state_must_not_forbid", () => {
    // Every one of these was refused, and `cd x && ls` is the commonest line there is.
    for (const c of ["cd sub && ls", "cd sub; ls", "test -f source.txt",
                     "[ -f source.txt ] && cat source.txt",
                     "for f in *.txt; do cat $f; done",
                     "if [ -f source.txt ]; then cat source.txt; fi",
                     "awk -F'|' '{print $1}' source.txt"]) {
      assert.equal(allowed(c), 0, c);
    }
  });

  it("says_so_rather_than_guessing_when_it_meets_a_heredoc", () => {
    const out = cb(dir, ["check", "--tool", "Bash", "--command", "cat <<EOF\nhello\nEOF"], { expect: 2 });
    assert.match(out.stdout, /heredoc/);
  });

  it("holds_the_cb_guard_against_a_rename_a_symlink_and_a_wrapper", () => {
    const CB_PATH = fileURLToPath(new URL("../bin/cb", import.meta.url)).replaceAll(path.sep, "/");
    const link = path.join(dir, "breaker");
    fs.symlinkSync(CB_PATH, link);
    for (const c of [`env node ${CB_PATH} end`, `true & node ${CB_PATH} end`,
                     `node ${link} end`, `time node ${CB_PATH} end`,
                     `cat source.txt & node ${CB_PATH} init`]) {
      assert.equal(denied(c), 2, c);
    }
  });
});

describe("the Stop gate's baseline, which a transition used to move", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("stays_the_tree_the_session_started_from", () => {
    // `state.diffHash` was re-stamped on every transition, so one `cb transition suspended`
    // after an edit made the session look as though it had changed nothing at all.
    fs.writeFileSync(path.join(dir, "source.txt"), "edited\n");
    assert.equal(cb(dir, ["check-stop"], { expect: 2 }).code, 2);
    cb(dir, ["transition", "hypothesize"]);
    assert.equal(cb(dir, ["check-stop"], { expect: 2 }).code, 2);
    cb(dir, ["transition", "suspended"]);
    assert.equal(cb(dir, ["check-stop"], { expect: 2 }).code, 2);
  });
});

describe("a cause that stops being confirmed", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("closes_the_patch_it_was_the_reason_for", () => {
    cb(dir, [...HYPOTHESIS]);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
    ran(dir, "./b");
    cb(dir, ["experiment", "record", "--hypothesis", "H1", "--command", "./b", "--exit", "0",
      "--classification", "supports"]);
    cb(dir, ["hypothesis", "confirm", "H1"]);
    cb(dir, ["transition", "patch", "--hypothesis", "H1"]);
    assert.equal(cb(dir, ["check", "--tool", "Edit", "--path", "source.txt"]).code, 0);
    cb(dir, ["hypothesis", "reject", "H1"]);
    // The skeptic's verdict has to mean something after it is recorded.
    const denied = cb(dir, ["check", "--tool", "Edit", "--path", "source.txt"], { expect: 2 });
    assert.match(denied.stdout, /now rejected/);
    const refused = cb(dir, ["hypothesis", "confirm", "H1"], { expect: 1 });
    assert.match(refused.stderr, /was rejected/);
  });
});

describe("a state file that cannot be trusted", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("fails_closed_rather_than_open", () => {
    const file = path.join(dir, ".claude", "circuit-breaker", "state.json");
    const good = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(file, JSON.stringify({ ...good, state: "BANANA" }));
    const denied = cb(dir, ["check", "--tool", "Edit", "--path", "source.txt"], { expect: 2 });
    assert.match(denied.stdout, /not a state/);
    assert.equal(cb(dir, ["check-stop"], { expect: 2 }).code, 2);
  });
});

describe("a project git never heard of", () => {
  it("refuses_to_open_a_session_it_could_not_enforce", () => {
    // Without git there is no diff, so the Stop gate would pass anything and the session
    // would look enforced while enforcing nothing.
    const bare = fs.mkdtempSync(path.join(os.tmpdir(), "cb-nogit-"));
    try {
      const refused = cb(bare, ["init"], { expect: 1 });
      assert.match(refused.stderr, /not a git repository/);
    } finally {
      fs.rmSync(bare, { recursive: true, force: true });
    }
  });
});

describe("the tree fingerprint, which could not fail before", () => {
  it("survives_a_diff_larger_than_any_buffer", () => {
    // At roughly 32 MB of changed content `git diff HEAD` overflowed the output buffer,
    // the error was swallowed, and the empty string it returned is exactly what a clean
    // tree produces. A dirty tree hashed identically to a clean one and a stale
    // verification passed the Stop gate.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-big-"));
    try {
      const git = (...args) =>
        execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      git("init", "-q");
      git("config", "user.email", "cb@example.invalid");
      git("config", "user.name", "cb");
      fs.writeFileSync(path.join(dir, "big.dat"), "A".repeat(40 * 1024 * 1024));
      git("add", "-A");
      git("commit", "-qm", "first");
      cb(dir, ["init"]);
      const clean = JSON.parse(cb(dir, ["status", "--json"]).stdout).treeNow;
      fs.writeFileSync(path.join(dir, "big.dat"), "B".repeat(40 * 1024 * 1024));
      const dirty = JSON.parse(cb(dir, ["status", "--json"]).stdout).treeNow;
      assert.notEqual(clean, dirty, "40MB of changed content must not hash as a clean tree");
      assert.notEqual(clean, "unknown");
      assert.equal(cb(dir, ["check-stop"], { expect: 2 }).code, 2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses_a_repository_with_no_baseline_to_measure_against", () => {
    // Every file is untracked in a commitless repo, and untracked files are fingerprinted
    // by name, so the source could be rewritten entirely without the hash moving.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cb-nocommit-"));
    try {
      execFileSync("git", ["-C", dir, "init", "-q"]);
      const refused = cb(dir, ["init"], { expect: 1 });
      assert.match(refused.stderr, /no commits/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a claim, which has to rest on something that ran", () => {
  let dir;
  beforeEach(() => {
    dir = repo().dir;
    cb(dir, ["init"]);
    cb(dir, HYPOTHESIS);
    cb(dir, ["transition", "hypothesize"]);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const record = (args, opts) =>
    cb(dir, ["experiment", "record", "--hypothesis", "H1", "--classification", "supports", ...args], opts);
  const last = () => JSON.parse(cb(dir, ["status", "--json"]).stdout).experiments.at(-1);
  const gate = (args, opts) => cb(dir, ["gate", ...args], opts);
  const verifying = () => { cb(dir, ["transition", "experiment"]); cb(dir, ["transition", "verify"]); };

  it("is_not_an_experiment_nobody_ran", () => {
    assert.match(record(["--command", "never ran"], { expect: 1 }).stderr, /session is in HYPOTHESIZE/);
    cb(dir, ["transition", "experiment"]);
    assert.match(record(["--command", "never ran"], { expect: 1 }).stderr, /no run of "never ran" is on record/);
    assert.match(record([], { expect: 1 }).stderr, /no run is on record/);
    assert.match(cb(dir, ["hypothesis", "confirm", "H1"], { expect: 1 }).stderr, /no experiment/);
  });

  it("takes_the_command_and_the_exit_code_from_the_run", () => {
    cb(dir, ["transition", "experiment"]);
    assert.match(ran(dir, "./bench", 3), /recorded as R1 \(exit 3\)/);
    assert.match(ran(dir, "./other"), /recorded as R2 \(exit 0\)/);
    ran(dir, `node "${CB}" status`);
    record(["--run", "R1"]);
    assert.deepEqual([last().run, last().command, last().exit], ["R1", "./bench", 3]);
    record([]);
    assert.deepEqual([last().run, last().command, last().exit], ["R2", "./other", 0]);
    record(["--command", "./bench"]);
    assert.equal(last().run, "R1");
    assert.match(record(["--run", "R1", "--exit", "0"], { expect: 1 }).stderr, /R1 exited 3, not 0/);
    assert.match(record(["--run", "R9"], { expect: 1 }).stderr, /no run of "R9"/);
    for (const exit of ["ok", "-1", "1.5"]) record([`--exit=${exit}`], { expect: 1 });
  });

  it("does_not_have_an_exit_code_made_up_for_it", () => {
    cb(dir, ["transition", "experiment"]);
    ran(dir, "tail -f log", 0, "Monitor");
    assert.match(record([], { expect: 1 }).stderr, /Say so with --exit/);
    record(["--exit", "1"]);
    assert.equal(last().exit, 1);
    ran(dir, "", 0, "mcp__claude-in-chrome__navigate");
    record([]);
    assert.equal(last().exit, null);
  });

  it("is_not_a_gate_that_passed_until_something_exits_zero_on_this_tree", () => {
    verifying();
    assert.match(gate(["unit", "--result", "pass"], { expect: 1 }).stderr, /needs a run in VERIFY/);
    gate(["unit", "--result", "unknown"]);
    gate(["unit", "--result", "fail"]);
    ran(dir, "npm test", 1);
    assert.match(gate(["unit", "--result", "pass", "--run", "R1"], { expect: 1 }).stderr, /R1 exited 1/);
    gate(["unit", "--result", "pass"], { expect: 1 });
    ran(dir, "cat results.txt");
    assert.match(gate(["unit", "--result", "pass"], { expect: 1 }).stderr, /needs a run/, "reading is not testing");
    ran(dir, "npm test");
    ran(dir, "ls");
    assert.match(gate(["unit", "--result", "pass"]).stdout, /unit pass \(R3: npm test\)/);
    fs.writeFileSync(path.join(dir, "source.txt"), "changed\n");
    gate(["unit", "--result", "pass"], { expect: 1 });
  });

  it("is_not_shown_by_an_exit_code_that_belongs_to_something_else", () => {
    verifying();
    for (const command of ["npm test | tail -5", "npm test; echo done", "npm test || true", "npm test & echo done", "npm test &", "npm test\necho done"]) {
      ran(dir, command);
      assert.match(gate(["unit", "--result", "pass"], { expect: 1 }).stderr, /whatever happened/, command);
    }
    for (const command of ["cd . && npm test", "cd .; npm test", "set -o pipefail; npm test | tail -5", "npm test 2>&1", "npm test && echo ok\n"]) {
      ran(dir, command);
      gate(["unit", "--result", "pass"]);
    }
  });

  it("is_not_a_fix_until_the_symptom_was_seen_and_then_was_not", () => {
    cb(dir, ["transition", "experiment"]);
    cb(dir, ["reproduce", "--command", "./repro.sh"]);
    cb(dir, ["transition", "verify"]);
    ran(dir, "./repro.sh");
    assert.match(gate(["reproduction", "--result", "pass"], { expect: 1 }).stderr, /never seen failing/);
    ran(dir, "./repro.sh", 1);
    ran(dir, "./repro.sh");
    assert.match(gate(["reproduction", "--result", "pass"], { expect: 1 }).stderr, /never seen failing/, "one that comes and goes is not fixed");
    cb(dir, ["transition", "hypothesize"]);
    assert.match(ran(dir, "./repro.sh", 1), /recorded/, "the symptom is recorded in any state");
    cb(dir, ["transition", "experiment"]);
    cb(dir, ["transition", "verify"]);
    assert.match(gate(["reproduction", "--result", "pass"], { expect: 1 }).stderr, /has not exited 0 in VERIFY/);
    ran(dir, "npm test");
    gate(["reproduction", "--result", "pass"], { expect: 1 });
    ran(dir, "./repro.sh");
    gate(["reproduction", "--result", "pass"]);
  });

  it("may_rest_on_the_browser_where_no_command_shows_it", () => {
    verifying();
    ran(dir, "npm test");
    assert.match(gate(["reproduction", "--result", "pass"], { expect: 1 }).stderr, /cb" reproduce/);
    ran(dir, "", 1, "mcp__claude-in-chrome__navigate");
    assert.match(gate(["ui", "--result", "pass", "--run", "R2"], { expect: 1 }).stderr, /R2 (failed|exited 1)/);
    ran(dir, "", 0, "mcp__claude-in-chrome__navigate");
    gate(["reproduction", "--result", "pass"]);
    gate(["ui", "--result", "pass"]);
    assert.match(gate(["unit", "--result", "pass"]).stdout, /npm test/);
  });

  it("may_rest_on_a_person_who_is_not_the_agent", () => {
    verifying();
    const say = `node "${CB}" confirm reproduction --result pass`;
    assert.match(gate(["review", "--result", "pass"], { expect: 1 }).stderr, /skeptic.*confirm review/);
    for (const state of ["VERIFY", "PATCH"]) {
      for (const command of [say, "echo confirm unit | xargs cb", "cb $(echo confirm) unit", "cb `echo end`", 'cb "$x"']) {
        assert.equal(judge({ state, scratch: [] }, { tool: "Bash", command, root: dir }).allow, false, command);
      }
      for (const command of ["cb help", "cb status", "cb gate unit --result fail"]) {
        assert.ok(judge({ state, scratch: [] }, { tool: "Bash", command, root: dir }).allow, command);
      }
    }
    cb(dir, ["confirm", "reproduction", "--result", "pass"]);
    assert.match(cb(dir, ["status"]).stdout, /reproduction pass \(person\)/);
  });
});

describe("verified work", () => {
  let dir, git;
  beforeEach(() => {
    ({ dir, git } = repo());
    cb(dir, ["init"]);
    for (const [file, text] of [["source.txt", "fixed\n"], ["é.js", "new\n"], ["run.sh", "new\n"]]) {
      fs.writeFileSync(path.join(dir, file), text);
    }
    fs.renameSync(repo().dir, path.join(dir, "inner"));
    cb(dir, ["transition", "verify"]);
    passes(dir);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("is_still_verified_once_it_is_committed", () => {
    const may = (command) => judge(JSON.parse(cb(dir, ["status", "--json"]).stdout), { tool: "Bash", command, root: dir }).allow;
    const commits = ["git add -A", "git commit -m fix"];
    for (const command of commits) assert.equal(may(command), false, "nothing has been verified yet");
    cb(dir, ["transition", "done"]);
    for (const command of commits) assert.ok(may(command), command);
    for (const command of ["git commit -m x && rm source.txt", "git checkout .", "git commit -m x > f", "git push",
                           "GIT_EDITOR='rm source.txt' git commit", "env GIT_EDITOR=rm git commit"]) {
      assert.equal(may(command), false, command);
    }
    git("add", "source.txt");
    cb(dir, ["check-stop"]);
    git("add", "-A");
    git("commit", "-qm", "fix");
    assert.match(cb(dir, ["check-stop"]).stdout, /verified against the current tree/);
    git("commit", "-q", "--amend", "-m", "fix, reworded");
    cb(dir, ["check-stop"]);
  });

  for (const [change, how] of [
    ["an_edit", () => fs.writeFileSync(path.join(dir, "source.txt"), "other\n")],
    ["an_edit_to_a_file_named_in_another_language", () => fs.writeFileSync(path.join(dir, "é.js"), "other\n")],
    ["an_edit_in_a_repository_inside_it", () => fs.writeFileSync(path.join(dir, "inner", "source.txt"), "other\n")],
    ["a_deletion", () => fs.unlinkSync(path.join(dir, "source.txt"))],
    ["undoing_the_fix", () => git("checkout", "-q", "source.txt")],
  ]) {
    it(`is_stale_after_${change}_committed_or_not`, () => {
      how();
      assert.match(cb(dir, ["check-stop"], { expect: 2 }).stdout, /stale/);
      git("add", "-A");
      git("commit", "-qm", "after");
      assert.match(cb(dir, ["check-stop"], { expect: 2 }).stdout, /stale/);
    });
  }

  it("is_not_verified_while_any_gate_says_it_failed", () => {
    cb(dir, ["gate", "integration", "--result", "fail", "--evidence", "broken"]);
    assert.match(cb(dir, ["check-stop"], { expect: 2 }).stdout, /integration .* is fail/);
    assert.match(cb(dir, ["transition", "done"], { expect: 1 }).stderr, /integration .* is fail/);
    cb(dir, ["gate", "integration", "--result", "unknown", "--evidence", "no database here"]);
    assert.match(cb(dir, ["check-stop"]).stdout, /unknown: integration/);
    assert.match(cb(dir, ["status"]).stdout, /VERIFICATION: 3 gates.*integration unknown/);
    cb(dir, ["transition", "done"]);
  });

  it("is_not_done_before_the_gates_say_so", () => {
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "observe"]);
    cb(dir, ["transition", "verify"]);
    assert.match(cb(dir, ["transition", "done"], { expect: 1 }).stderr, /reproduction .* is not recorded/);
    cb(dir, ["gate", "reproduction", "--result", "unknown", "--evidence", "never happened in 40 rounds"]);
    ran(dir, "npm test");
    cb(dir, ["gate", "unit", "--result", "pass", "--evidence", "ok"]);
    cb(dir, ["transition", "done"]);
  });
});

describe("another tool asking what cb would say", () => {
  let dir;
  beforeEach(() => { dir = repo().dir; cb(dir, ["init"]); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** A question as JSON on stdin, and the answer. */
  const ask = (name, question, args = []) => {
    const { status, stdout, stderr } = spawnSync(process.execPath, [CB, name, "--json", "--stdin", ...args], {
      cwd: dir, encoding: "utf8", input: typeof question === "string" ? question : JSON.stringify(question),
    });
    return { status, stderr, ...(stdout ? JSON.parse(stdout) : {}) };
  };
  const file = () => path.join(fs.realpathSync(dir), ".claude", "circuit-breaker", "state.json");

  it("is_told_whether_and_why_in_a_shape_that_will_not_change", () => {
    const { reason, ...no } = ask("check", { kind: "command", command: "rm -rf src" });
    assert.deepEqual(no, {
      status: 2, stderr: "", schema: "circuit-breaker.check/1", permitted: false,
      state: "OBSERVE", session: file(), pendingInterrupt: null,
    });
    assert.match(reason, /rm/);
    const yes = ask("check", { kind: "command", command: "ls" });
    assert.deepEqual([yes.status, yes.permitted], [0, true]);
    for (const [kind, status] of [["write", 2], ["read", 0], ["other", 0]]) {
      assert.equal(ask("check", { kind }).status, status, kind);
    }
    assert.equal(ask("check", { tool: "Edit", path: "source.txt" }).status, 2);
    assert.equal(cb(dir, ["check", "--kind", "write"], { expect: 2 }).code, 2);
  });

  it("is_judged_on_exactly_the_command_it_sent", () => {
    for (const command of ["ls\nrm x", 'echo "$(rm x)"', "--x; rm -rf src", "ls=1;rm x"]) {
      assert.equal(ask("check", { kind: "command", command }).status, 2, command);
    }
  });

  it("is_told_about_a_stop_somebody_asked_for", () => {
    cb(dir, ["interrupt"]);
    assert.equal(ask("check", { kind: "read" }).pendingInterrupt.from, "OBSERVE");
  });

  it("is_told_there_is_no_session", () => {
    cb(dir, ["end"]);
    const { permitted, state, session } = ask("check", { kind: "write" });
    assert.deepEqual([permitted, state, session], [true, "INACTIVE", null]);
    assert.equal(ask("check-stop", {}).outcome, "no-change");
  });

  it("is_refused_a_question_that_asks_nothing", () => {
    for (const question of ["", "not json", "[]", "null", {}, { kind: "nonsense" }, { kind: "toString" },
                            { kind: "command" }, { tool: "Bash", command: " " }, { tool: "Bash", command: ["rm"] }]) {
      const { status, stderr } = ask("check", question);
      assert.equal(status, 1, JSON.stringify(question));
      assert.match(stderr, /^cb: .*\n$/);
    }
  });

  it("can_tell_every_way_of_finishing_from_the_others", () => {
    const finish = (message) => ask("check-stop", message ? { message } : {});
    const report = (result) => ["STATE: DONE", "OBSERVATIONS: x", "HYPOTHESES: H1", "DISCONFIRMING TEST: x",
      `RESULT: ${result}`, "NEXT ACTION: none", "BLOCKED BY: nothing"].join("\n");
    assert.deepEqual([finish().status, finish().outcome], [0, "no-change"]);
    fs.writeFileSync(path.join(dir, "source.txt"), "changed\n");
    const { schema, outcome, missing, verifiedAt, treeNow, status } = finish();
    assert.deepEqual([schema, outcome, verifiedAt, status], ["circuit-breaker.check-stop/1", "unsupported", null, 2]);
    assert.ok(missing.length && treeNow);
    cb(dir, ["transition", "verify"]);
    cb(dir, ["gate", "reproduction", "--result", "unknown", "--evidence", "never happens"]);
    assert.deepEqual([finish().status, finish().outcome], [2, "unsupported"], "the tests have not been run either");
    ran(dir, "npm test");
    cb(dir, ["gate", "unit", "--result", "pass"]);
    assert.deepEqual([finish().status, finish().outcome], [3, "unverified-not-said"]);
    const said = finish(report("this is not verified"));
    assert.deepEqual([said.status, said.outcome], [0, "unverified-and-said-so"]);
    cb(dir, ["confirm", "reproduction", "--result", "pass"]);
    assert.deepEqual([finish().status, finish().outcome], [0, "verified"]);
    assert.ok(finish().verifiedAt);
    assert.equal(JSON.parse(cb(dir, ["status", "--json"]).stdout).schema, "circuit-breaker.status/1");
  });
});

describe("the session, which is not the agent's to undo", () => {
  const ALL = ["OBSERVE", "HYPOTHESIZE", "EXPERIMENT", "PATCH", "VERIFY", "SUSPENDED", "DONE"];
  const root = path.resolve(os.tmpdir(), "somewhere");
  const ask = (state, call) => judge(
    { state, hypotheses: [{ id: "H1", status: "confirmed" }], activeFix: { hypothesis: "H1" } }, { root, ...call },
  ).allow;
  const run = (state, command) => ask(state, { tool: "Bash", command });

  it("stays_suspended_until_a_person_says_otherwise", () => {
    for (const command of ["cb transition resume", "cb transition RESUME", 'cb transition "resume"',
                           "cb transition --hypothesis H1 resume", "cb transition $(echo resume)", "true && cb transition resume"]) {
      for (const state of ALL) assert.equal(run(state, command), false, `${state}: ${command}`);
    }
    for (const command of ["cb transition patch --hypothesis=H1", "cb transition verify"]) assert.ok(run("PATCH", command), command);
    const dir = repo().dir;
    try {
      cb(dir, ["init"]);
      submit(dir, "SUSPEND");
      submit(dir, "RESUME");
      assert.match(cb(dir, ["status"]).stdout, /STATE: OBSERVE/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is_not_closed_from_inside_another_shell", () => {
    for (const command of ["bash -c 'cb end'", 'sh -c "cb end"', "zsh -lc 'ls; cb end'", "eval cb end", 'eval "cb end"',
                           "bash -c 'bash -c \"cb end\"'", "sudo bash -c 'cb confirm unit --result pass'",
                           "bash <<EOF\ncb end\nEOF", "sh -c 'cb transition resume'"]) {
      for (const state of ALL) assert.equal(run(state, command), false, `${state}: ${command}`);
    }
    for (const command of ["bash -c 'npm test'", "bash ./build.sh", "cat <<EOF > notes.md\ntype cb end\nEOF"]) {
      assert.ok(run("PATCH", command), command);
    }
  });

  it("keeps_a_record_only_cb_writes", () => {
    const ledger = path.join(root, ".claude", "circuit-breaker", "state.json");
    for (const tool of ["Edit", "Write", "mcp__filesystem__write_file"]) {
      for (const target of [ledger, ".claude/circuit-breaker/state.json", "src/../.claude/circuit-breaker/x"]) {
        assert.equal(ask("PATCH", { tool, path: target }), false, `${tool} ${target}`);
      }
      assert.ok(ask("PATCH", { tool, path: path.join(root, ".claude", "settings.json") }));
    }
    for (const command of ["rm .claude/circuit-breaker/state.json", "rm -rf .claude", "rm -rf ./.claude/", "rm -rf .claude/*",
                           "cd .claude/circuit-breaker && rm state.json", "echo {} > .claude/circuit-breaker/state.json",
                           "mv '.claude/circuit-breaker' /tmp", "node -e 'x' .claude/circuit-breaker/state.json",
                           "git clean -fdx", "git clean -x -f", "git stash --all", "git add -f .claude/circuit-breaker"]) {
      assert.equal(run("PATCH", command), false, command);
    }
    for (const command of ["cat .claude/circuit-breaker/state.json", "ls .claude", "git clean -fd", "git stash",
                           "rm .claude/commands/x.md", "cb status"]) {
      assert.ok(run("PATCH", command), command);
    }
  });

  it("is_not_opened_over", () => {
    const dir = repo().dir;
    try {
      cb(dir, ["init"]);
      cb(dir, HYPOTHESIS);
      assert.match(cb(dir, ["init"], { expect: 1 }).stderr, /already open here, in OBSERVE.*end closes it/);
      assert.match(cb(dir, ["hypothesis", "list"]).stdout, /H1/);
      cb(dir, ["end"]);
      cb(dir, ["init"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what a session keeps", () => {
  let dir, git;
  beforeEach(() => { ({ dir, git } = repo()); cb(dir, ["init"]); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const ledger = () => fs.readFileSync(path.join(dir, ".claude", "circuit-breaker", "state.json"), "utf8");

  it("stays_out_of_git", () => {
    git("add", "-A");
    cb(dir, ["end"]);
    git("add", "-A");
    assert.equal(git("status", "--porcelain"), "");
  });

  it("leaves_out_what_looks_like_a_secret", () => {
    // Put together here so that nothing scanning this file takes them for real ones.
    const body = "A1b2C3d4E5f6G7h8I9j0K1l2";
    const secrets = [
      [`ghp${"_"}${body}`], [`xoxb${"-"}${body}`], [`AKIA${body.toUpperCase().slice(0, 16)}`], [`sk${"-"}ant-${body}`],
      [`eyJ${body}.${body}.${body}`], [body, "Authorization: Bearer "], [body, '"password": "'], [body, "API_TOKEN="],
      [body, "https://someone:", "@example.invalid/x"], [body, "-----BEGIN RSA PRIVATE KEY-----\n", "\n-----END RSA PRIVATE KEY-----"],
    ];
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
    const hook = fileURLToPath(new URL("../hooks/post-tool-use.mjs", import.meta.url));
    for (const [secret, before = "", after = ""] of secrets) {
      execFileSync(process.execPath, [hook], {
        encoding: "utf8", input: JSON.stringify({
          tool_name: "Bash", tool_input: { command: `curl -d '${before}${secret}${after}' x` }, cwd: dir,
          tool_response: { stdout: `sent ${before}${secret}${after}\nthe token was not valid` },
        }),
      });
      assert.ok(!ledger().includes(body), before + secret);
    }
    assert.match(ledger(), /the token was not valid/);
    cb(dir, HYPOTHESIS);
    const command = `curl -H 'x-token: ${body}' localhost`;
    ran(dir, command);
    cb(dir, ["experiment", "record", "--hypothesis", "H1", "--command", command, "--classification", "supports"]);
    cb(dir, ["reproduce", "--command", command]);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["check", "--tool", "Bash", "--command", command]);
    assert.ok(!ledger().includes(body));
  });
});

describe("the hooks, as Claude Code starts them", () => {
  const { hooks } = JSON.parse(fs.readFileSync(new URL("../hooks/hooks.json", import.meta.url), "utf8"));
  const plugin = fileURLToPath(new URL("..", import.meta.url));
  let dir;
  beforeEach(() => { dir = repo().dir; });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** The hooks Claude Code would run for an event. It matches a plain list of names exactly. */
  const matching = (event, tool = "") => hooks[event]
    .filter(({ matcher }) => !matcher || new RegExp(/^[\w|]+$/.test(matcher) ? `^(${matcher})$` : matcher).test(tool))
    .flatMap((group) => group.hooks);
  const start = (hook, { cwd = dir, project = dir, env = {} } = {}) => spawnSync("sh", ["-c", hook.command], {
    cwd, encoding: "utf8",
    input: JSON.stringify({ tool_name: "Edit", tool_input: {}, cwd }),
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: plugin, CLAUDE_PROJECT_DIR: project, ...env },
  });
  // A node that is there and does not work.
  const broken = () => {
    const bin = path.join(dir, "bin");
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, "node"), "#!/bin/sh\nexit 139\n", { mode: 0o755 });
    return { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  };
  const unattended = ["PreToolUse", "PostToolUse", "PostToolUseFailure", "UserPromptSubmit", "Stop"];

  it("are_told_about_every_tool_before_it_runs", () => {
    for (const tool of ["Bash", "PowerShell", "Monitor", "mcp__x__y", "Edit", "Read", "Grep", "Agent", "WebFetch", "NewTool"]) {
      assert.equal(matching("PreToolUse", tool).length, 1, tool);
    }
    for (const tool of ["Bash", "Edit", "mcp__x__y"]) assert.equal(matching("PostToolUse", tool).length, 1, tool);
    assert.equal(matching("PostToolUse", "Read").length, 0);
  });

  it("refuse_the_tool_call_when_they_cannot_run_and_a_session_is_open", () => {
    cb(dir, ["init"]);
    const [gate] = matching("PreToolUse", "Edit");
    assert.equal(gate.onFailure, "block");
    assert.match(start(gate).stdout, /"deny"/);
    const { status } = start(gate, { env: broken() });
    assert.ok(status !== 0 && status !== 2, `Claude Code calls exit ${status} a failure`);
  });

  it("do_not_even_start_node_where_no_session_is_open", () => {
    for (const event of unattended) {
      const { status, stdout, stderr } = start(matching(event, "Bash")[0], { env: broken() });
      assert.deepEqual([status, stdout, stderr], [0, "", ""], event);
    }
  });

  it("find_the_session_from_a_subdirectory_or_from_outside", () => {
    cb(dir, ["init"]);
    const sub = path.join(dir, "a", "b");
    fs.mkdirSync(sub, { recursive: true });
    const [gate] = matching("PreToolUse", "Edit");
    assert.match(start(gate, { cwd: sub, project: "" }).stdout, /"deny"/);
    assert.match(start(gate, { cwd: os.tmpdir() }).stdout, /"deny"/);
  });

  it("stop_an_agent_that_was_only_going_to_read", () => {
    cb(dir, ["init"]);
    cb(dir, ["interrupt"]);
    const hook = matching("PreToolUse", "Read")[0];
    const { stdout } = spawnSync("sh", ["-c", hook.command], {
      cwd: dir, encoding: "utf8", input: JSON.stringify({ tool_name: "Read", tool_input: {}, cwd: dir }),
      env: { ...process.env, CLAUDE_PLUGIN_ROOT: plugin },
    });
    assert.match(stdout, /"deny".*interrupted/);
  });
});

describe("what is typed after a command", () => {
  let dir;
  beforeEach(() => { dir = repo().dir; cb(dir, ["init"]); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("reaches_the_record_as_it_was_typed", () => {
    cb(dir, ["transition", "verify"]);
    for (const [args, evidence] of [
      [["--evidence=a=b c=d"], "a=b c=d"],
      [["--evidence", "--- FAIL: TestX (0.00s)"], "--- FAIL: TestX (0.00s)"],
      [["--evidence=--result"], "--result"],
    ]) {
      cb(dir, ["gate", "unit", "--result=fail", ...args]);
      assert.equal(JSON.parse(cb(dir, ["status", "--json"]).stdout).verification.gates.unit.evidence, evidence);
    }
  });

  it("is_refused_when_it_means_nothing", () => {
    cb(dir, ["transition", "verify"]);
    for (const [args, why] of [
      [["gate", "unit", "--result", "fail", "--evidnce", "x"], /unknown option --evidnce/],
      [["gate", "unit", "--evidence", "--result", "fail"], /--evidence needs a value/],
      [["status", "--__proto__", "x"], /unknown option/],
      [["check"], /check what/],
      [["check", "--tool", "Bash"], /which command/],
      [["check", "--tool", "Bash", "--command", ""], /which command/],
    ]) assert.match(cb(dir, args, { expect: 1 }).stderr, why, args.join(" "));
    for (const command of [["--command=ls=1;rm x"], ["--command", "--x; rm -rf src"]]) {
      cb(dir, ["check", "--tool", "Bash", ...command], { expect: 2 });
    }
  });
});

describe("a session file that is damaged or old", () => {
  let dir, file;
  beforeEach(() => {
    dir = repo().dir;
    cb(dir, ["init"]);
    file = path.join(dir, ".claude", "circuit-breaker", "state.json");
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const hook = (name, event) => execFileSync(
    process.execPath, [fileURLToPath(new URL(`../hooks/${name}.mjs`, import.meta.url))],
    { encoding: "utf8", input: JSON.stringify({ cwd: dir, ...event }) },
  );

  for (const [what, text] of [
    ["is_cut_short", '{"version": 2, "state": "OBS'], ["is_empty", ""], ["is_null", "null"],
    ["is_from_another_version", '{"version": 1, "state": "OBSERVE"}'],
    ["names_no_state", '{"version": 2, "state": "toString"}'],
  ]) {
    it(`stops_work_and_says_so_when_it_${what}`, () => {
      fs.writeFileSync(file, text);
      for (const args of [["status"], ["transition", "verify"], ["hypothesis", "list"]]) {
        const { stderr } = cb(dir, args, { expect: 1 });
        assert.match(stderr, /^cb: \S*state\.json .*bin\/cb" end closes it\.\n$/, args.join(" "));
      }
      assert.match(cb(dir, ["check", "--tool", "Read"], { expect: 2 }).stdout, /end closes it/);
      cb(dir, ["check-stop"], { expect: 2 });
      assert.match(hook("stop", { last_assistant_message: "done" }), /"systemMessage":".*end closes it/);
      for (const call of [{ tool_name: "Edit" }, { tool_name: "Bash", tool_input: { command: "rm x" } }]) {
        assert.match(hook("pre-tool-use", call), /"deny".*end closes it/);
      }
      for (const call of [{ tool_name: "Read" }, { tool_name: "Bash", tool_input: { command: "cat x" } }]) {
        assert.equal(hook("pre-tool-use", call), "");
      }
      for (const prompt of ["REFUTE H1", "STATUS", "SUSPEND"]) {
        assert.match(hook("user-prompt-submit", { prompt }), /"systemMessage":".*end closes it/);
      }
      assert.equal(hook("user-prompt-submit", { prompt: "hello" }), "");
      assert.match(hook("session-start", {}), /"systemMessage"/);
      hook("post-tool-use", { tool_name: "Bash", tool_input: { command: "ls" } });
      cb(dir, ["end"]);
      assert.match(cb(dir, ["status"]).stdout, /INACTIVE/);
    });
  }
});

describe("which project a tool call belongs to", () => {
  it("finds_the_open_session_above_it_rather_than_failing_open", () => {
    // A nested repository resolved to its own root, where no state file exists, and no
    // state file means INACTIVE, and INACTIVE permits everything. An edit to a file in the
    // governed repository was allowed because the shell happened to be inside a vendored one.
    const outer = repo();
    const inner = path.join(outer.dir, "vendor-lib");
    fs.mkdirSync(inner);
    execFileSync("git", ["-C", inner, "init", "-q"]);
    try {
      cb(outer.dir, ["init"]);
      const hook = fileURLToPath(new URL("../hooks/pre-tool-use.mjs", import.meta.url));
      const event = JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Edit",
        tool_input: { file_path: path.join(outer.dir, "source.txt") },
        cwd: inner,
      });
      const out = execFileSync(process.execPath, [hook], { input: event, encoding: "utf8" });
      assert.match(out, /"permissionDecision":"deny"/);
    } finally {
      fs.rmSync(outer.dir, { recursive: true, force: true });
    }
  });

  /** Whether an edit in `cwd` is refused, when Claude Code was started in `started`. */
  const refused = (cwd, started) => /"deny"/.test(execFileSync(
    process.execPath, [fileURLToPath(new URL("../hooks/pre-tool-use.mjs", import.meta.url))], {
      encoding: "utf8",
      input: JSON.stringify({ tool_name: "Edit", tool_input: { file_path: "x" }, cwd }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: started },
    }));
  const state = (dir) => /STATE: (\w+)/.exec(cb(dir, ["status"]).stdout)[1];

  for (const [where, place] of [
    ["nested", (dir) => path.join(dir, ".wt", "t1")],
    ["sibling", (dir) => `${dir}-t1`],
  ]) {
    it(`keeps_a_${where}_worktree_apart_from_the_checkout_it_came_from`, () => {
      const { dir: main, git } = repo();
      const tree = place(main);
      git("worktree", "add", "-q", tree, "-b", "t1");
      const sub = path.join(tree, "src");
      fs.mkdirSync(sub);
      try {
        cb(main, ["init"]);
        for (const dir of [tree, sub]) {
          assert.equal(state(dir), "INACTIVE");
          assert.equal(refused(dir, main), false, "the outer session is not this worktree's");
        }
        cb(main, ["transition", "hypothesize"]);
        cb(sub, ["init"]);
        assert.equal(state(main), "HYPOTHESIZE", "the outer ledger is untouched");
        cb(main, ["end"]);
        for (const dir of [tree, sub]) {
          assert.equal(state(dir), "OBSERVE");
          assert.ok(refused(dir, main), "and a session opened here is enforced here");
        }
        assert.equal(refused(main, main), false);
      } finally {
        fs.rmSync(tree, { recursive: true, force: true });
        fs.rmSync(main, { recursive: true, force: true });
      }
    });
  }

  it("is_still_the_one_around_a_submodule_wherever_it_is_kept", () => {
    const { dir, git } = repo();
    const { dir: library } = repo();
    const sub = path.join(dir, "worktrees", "lib");
    try {
      git("-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "worktrees/lib");
      cb(dir, ["init"]);
      assert.equal(state(sub), "OBSERVE");
      assert.ok(refused(sub, dir));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(library, { recursive: true, force: true });
    }
  });

  it("is_the_one_claude_was_started_in_when_a_cd_has_left_it", () => {
    const { dir } = repo();
    const sub = path.join(dir, "src");
    fs.mkdirSync(sub);
    try {
      cb(dir, ["init"]);
      assert.equal(state(sub), "OBSERVE");
      assert.ok(refused(sub, dir));
      assert.ok(refused(os.tmpdir(), dir), "leaving the project is not a way out of the session");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("what the twelve workflows needed and could not have", () => {
  let dir;
  before(() => {
    dir = repo().dir;
    cb(dir, ["init"]);
    cb(dir, ["hypothesis", "add", "--claim", "c", "--because", "b", "--falsifier", "f", "--blames", "self"]);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
  });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const allowed = (c) => cb(dir, ["check", "--tool", "Bash", "--command", c]).code;
  const denied = (c) => cb(dir, ["check", "--tool", "Bash", "--command", c], { expect: 2 }).code;

  it("never_lets_a_bare_git_stash_revert_the_patch_under_verification", () => {
    // `git stash` is `git stash push`. Classified as a read it would silently undo the very
    // change the session is in the middle of verifying.
    assert.equal(denied("git stash"), 2);
    assert.equal(denied("git stash pop"), 2);
    assert.equal(allowed("git stash list"), 0);
  });

  it("runs_a_script_under_timeout_which_is_what_a_flaky_repro_needs", () => {
    // `timeout` was a wrapper whose duration became the command, so this was refused as a
    // command called "5".
    assert.equal(allowed("timeout 5 ./repro.sh"), 0);
    assert.equal(allowed("timeout 30s ./repro.sh"), 0);
    assert.equal(allowed("nice -n 10 ./bench.sh"), 0);
    assert.equal(denied("timeout 5 rm -rf src"), 2);
  });

  it("stops_a_server_an_experiment_started", () => {
    assert.equal(allowed("kill 12345"), 0);
    assert.equal(allowed("pkill -f src/server.js"), 0);
  });

  it("writes_an_artifact_to_scratch_but_not_into_the_tree_or_the_system", () => {
    // `experiment record --artifact <path>` asks for a file the gate would otherwise never
    // let an experiment create.
    assert.equal(allowed("./bench.sh > /tmp/cb-bench.json"), 0);
    assert.equal(denied("./bench.sh > results.json"), 2);
    assert.equal(denied("ls > /etc/hosts"), 2);
  });

  it("does_not_call_a_diagnostic_read_only", () => {
    // Saying "read-only" about a command that runs code undercut every other message.
    const out = cb(dir, ["check", "--tool", "Bash", "--command", "./repro.sh"]);
    assert.doesNotMatch(out.stdout, /read-only/);
  });
});

describe("a tool the gate has never heard of", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("is_judged_by_what_its_verb_says_it_does", () => {
    // The tool list knew browser verbs and nothing else, so an MCP filesystem server wrote
    // in OBSERVE without the gate being asked.
    for (const tool of ["mcp__filesystem__write_file", "mcp__filesystem__edit_file",
                        "mcp__github__create_or_update_file", "mcp__anything__delete_thing"]) {
      assert.equal(cb(dir, ["check", "--tool", tool], { expect: 2 }).code, 2, tool);
    }
    for (const tool of ["mcp__filesystem__read_file", "mcp__anything__list_things"]) {
      assert.equal(cb(dir, ["check", "--tool", tool]).code, 0, tool);
    }
  });

  it("writes_only_where_an_edit_may_be_made", () => {
    const writes = [
      "mcp__filesystem__write_file", "mcp__github__create_pull_request", "mcp__x__delete_repo",
      "mcp__x__writeFile", "mcp__x__replace_in_file", "mcp__x__fork_repository",
      "mcp__x__send_message", "mcp__x__deploy", "mcp__slack__slack_send_message",
      "mcp__atlassian__executeWrite", "mcp__atlassian__transitionJiraIssue", "mcp__drive__share_file",
      "mcp__github__dismiss_notification", "mcp__x__find_and_replace", "mcp__x__get_or_create_user", "mcp__x__notion-update-page",
      "PowerShell",
    ];
    const cause = { hypotheses: [{ id: "H1", status: "confirmed" }], activeFix: { hypothesis: "H1" } };
    const ask = (state, tool) => judge({ state, ...cause }, { tool, command: "rm -rf src" }).allow;
    for (const tool of writes) {
      for (const state of ["OBSERVE", "HYPOTHESIZE", "EXPERIMENT", "VERIFY", "SUSPENDED", "DONE"]) {
        assert.equal(ask(state, tool), false, `${tool} in ${state}`);
      }
      for (const state of ["INACTIVE", "PATCH"]) assert.ok(ask(state, tool), `${tool} in ${state}`);
    }
  });

  it("reads_anywhere_and_drives_the_application_where_things_are_measured", () => {
    const ask = (state, tool) => judge({ state }, { tool }).allow;
    for (const tool of ["mcp__github__get_commit", "mcp__x__list_updates", "mcp__x__getPullRequest",
                        "mcp__x__search_posts", "mcp__github__pull_request_read",
                        "mcp__atlassian__executeRead"]) {
      assert.ok(ask("OBSERVE", tool), tool);
    }
    for (const tool of ["mcp__playwright__browser_run_code", "mcp__chrome-devtools__upload_file",
                        "mcp__playwright__browser_click", "mcp__claude-in-chrome__form_input", "mcp__db__run_query",
                        "mcp__github__run_workflow", "mcp__chrome-devtools__navigate_page"]) {
      for (const state of ["EXPERIMENT", "VERIFY"]) assert.ok(ask(state, tool), `${tool} in ${state}`);
    }
    for (const tool of ["mcp__db__run_query", "mcp__chrome-devtools__upload_file",
                        "mcp__playwright__browser_click"]) {
      assert.equal(ask("OBSERVE", tool), false, tool);
    }
  });

  it("has_its_command_read_when_it_has_one", () => {
    const ask = (command) => judge({ state: "OBSERVE" }, { tool: "Monitor", command }).allow;
    assert.equal(ask("rm -rf src"), false);
    assert.equal(ask("until grep -q ready log; do rm x; done"), false);
    assert.ok(ask("tail -f app.log | grep ERROR"));
  });

});

describe("the five things the workflow sweep said were awkward", () => {
  let dir;
  beforeEach(() => {
    dir = repo().dir;
    fs.writeFileSync(path.join(dir, "repro.sh"), "#!/bin/bash\nexit 0\n");
    fs.chmodSync(path.join(dir, "repro.sh"), 0o755);
    cb(dir, ["init"]);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("reproduces_the_symptom_before_guessing_at_its_cause", () => {
    // Running code is denied in OBSERVE, so reproduce-first, the first move in systematic
    // debugging, was the one move the first state could not make. Establishing that a bug
    // happens is not a causal claim, so it needs no hypothesis to justify it.
    assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", "./repro.sh"], { expect: 2 }).code, 2);
    cb(dir, ["reproduce", "--command", "./repro.sh"]);
    assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", "./repro.sh"]).code, 0);
    // Only that command, not a general licence to run scripts in OBSERVE.
    assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", "./other.sh"], { expect: 2 }).code, 2);
  });

  it("lets_an_investigation_that_changes_nothing_record_what_it_checked", () => {
    // VERIFY was reachable only from PATCH, so "I looked, and nothing needs changing" could
    // never put its evidence on the record.
    assert.match(cb(dir, ["transition", "verify"]).stdout, /OBSERVE -> VERIFY/);
    passes(dir);
    assert.match(cb(dir, ["check-stop"]).stdout, /verified against the current tree/);
  });

  it("does_not_go_stale_on_churn_the_session_has_called_scratch", () => {
    // A profiler log appearing after a verification invalidated it, and the only route to
    // deleting the log ran back through PATCH: four transitions to remove a file.
    cb(dir, ["transition", "verify"]);
    passes(dir);
    fs.writeFileSync(path.join(dir, "isolate-0x1-v8.log"), "profiler noise\n");
    assert.equal(cb(dir, ["check-stop"], { expect: 2 }).code, 2);
    cb(dir, ["scratch", "isolate-*.log"]);
    // Declaring scratch after a verification invalidates it, because a pattern must not be
    // able to reach back and excuse a change the gates were never run against. Re-recording
    // is two commands rather than the four transitions this replaced.
    assert.match(cb(dir, ["check-stop"], { expect: 2 }).stdout, /is not recorded/);
    passes(dir);
    assert.match(cb(dir, ["check-stop"]).stdout, /verified against the current tree/);
    // Declaring scratch is on the record, so a reader can see it and disagree.
    assert.match(cb(dir, ["scratch"]).stdout, /isolate-\*\.log/);
  });

  it("finishes_an_unreproducible_bug_only_while_saying_it_is_unverified", () => {
    // reproduction is a critical gate, so an honest unknown could never pass. There has to
    // be a way to end such a session truthfully rather than no way to end it.
    const report = (result) => [
      "STATE: DONE", "OBSERVATIONS: 40 rounds", "HYPOTHESES: H1",
      "DISCONFIRMING TEST: 40 rounds", `RESULT: ${result}`, "NEXT ACTION: none",
      "BLOCKED BY: nothing",
    ].join("\n");
    fs.writeFileSync(path.join(dir, "source.txt"), "a speculative fix\n");
    cb(dir, ["transition", "verify"]);
    ran(dir, "npm test");
    cb(dir, ["gate", "unit", "--result", "pass", "--evidence", "18 passed"]);
    cb(dir, ["gate", "reproduction", "--result", "unknown", "--evidence", "never reproduced in 40 rounds"]);
    const hedged = cb(dir, ["check-stop", "--message", report("inconclusive")], { expect: 3 });
    assert.equal(hedged.code, 3, "an honest unknown is not the same refusal as an unsupported claim");
    assert.match(hedged.stdout, /say plainly/i);
    assert.match(cb(dir, ["check-stop", "--message", report("the work is not verified; it never reproduced")]).stdout,
      /unverified, and the report says so/);
  });

  it("still_refuses_an_unknown_that_nobody_even_tried", () => {
    // The escape is for a gate that was attempted and could not be answered, not for one
    // recorded unknown with nothing behind it.
    fs.writeFileSync(path.join(dir, "source.txt"), "changed\n");
    cb(dir, ["transition", "verify"]);
    cb(dir, ["gate", "reproduction", "--result", "unknown"]);
    cb(dir, ["gate", "unit", "--result", "unknown"]);
    assert.equal(cb(dir, ["check-stop", "--message", "the work is not verified"], { expect: 2 }).code, 2);
  });
});

describe("the two commands that grant something, attacked", () => {
  let dir;
  beforeEach(() => {
    dir = repo().dir;
    fs.writeFileSync(path.join(dir, "repro.sh"), "#!/bin/bash\nexit 0\n");
    fs.chmodSync(path.join(dir, "repro.sh"), 0o755);
    cb(dir, ["init"]);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const CB_PATH = fileURLToPath(new URL("../bin/cb", import.meta.url)).replaceAll(path.sep, "/");

  it("will_not_let_a_write_be_called_a_reproduction", () => {
    // `reproduce` lifts "no running code in OBSERVE". It must never lift "no writing", or
    // naming `rm -rf src` as the reproduction permits it in every state.
    for (const command of ["rm -rf source.txt", `node ${CB_PATH} end`, "./repro.sh > source.txt",
                           "git commit -am x", "true & rm source.txt"]) {
      const refused = cb(dir, ["reproduce", "--command", command], { expect: 1 });
      assert.match(refused.stderr, /cannot be a reproduction/, command);
    }
    cb(dir, ["reproduce", "--command", "./repro.sh"]);
    assert.equal(cb(dir, ["check", "--tool", "Bash", "--command", "./repro.sh"]).code, 0);
  });

  it("will_not_let_scratch_be_an_off_switch", () => {
    for (const pattern of ["**", "*", ".", "/", "**/*"]) {
      assert.match(cb(dir, ["scratch", pattern], { expect: 1 }).stderr, /off switch/, pattern);
    }
    cb(dir, ["scratch", "isolate-*.log"]);
  });

  it("will_not_let_scratch_excuse_a_change_already_verified", () => {
    // Write the fix into a new file, verify it, rewrite it, then try to declare the file
    // irrelevant. The gates were never run against what is there now.
    cb(dir, [...HYPOTHESIS]);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
    ran(dir, "./repro.sh");
    cb(dir, ["experiment", "record", "--hypothesis", "H1", "--command", "./repro.sh",
      "--exit", "0", "--classification", "supports"]);
    cb(dir, ["hypothesis", "confirm", "H1"]);
    cb(dir, ["transition", "patch", "--hypothesis", "H1"]);
    fs.writeFileSync(path.join(dir, "newfix.js"), "the good fix\n");
    cb(dir, ["transition", "verify"]);
    passes(dir);
    assert.match(cb(dir, ["check-stop"]).stdout, /verified against the current tree/);

    fs.writeFileSync(path.join(dir, "newfix.js"), "something else entirely\n");
    cb(dir, ["scratch", "newfix.js"]);
    assert.equal(cb(dir, ["check-stop"], { expect: 2 }).code, 2,
      "declaring a file scratch must not excuse a rewrite the gates never saw");
  });
});

// ---------------------------------------------------------------------------------------
// v2: who a hypothesis blames, and what blaming someone else costs.
// ---------------------------------------------------------------------------------------

describe("who a hypothesis blames", () => {
  let dir;
  beforeEach(() => { dir = repo().dir; cb(dir, ["init"]); });

  it("refuses_a_hypothesis_that_does_not_say_who_it_blames", () => {
    const refused = cb(
      dir,
      ["hypothesis", "add", "--claim", "the cache is never evicted", "--because", "memory grows",
        "--falsifier", "memory is flat with eviction off"],
      { expect: 1 },
    );
    assert.match(refused.stderr, /--blames/);
  });

  it("refuses_a_blame_that_is_neither_self_nor_external", () => {
    const refused = cb(
      dir,
      ["hypothesis", "add", "--claim", "the cache is never evicted", "--because", "memory grows",
        "--falsifier", "memory is flat with eviction off", "--blames", "probably-tsc"],
      { expect: 1 },
    );
    assert.match(refused.stderr, /self or external/);
  });

  it("keeps_the_blame_on_the_record", () => {
    cb(dir, [...HYPOTHESIS]);
    const state = JSON.parse(cb(dir, ["status", "--json"]).stdout);
    assert.equal(state.hypotheses[0].blames, "self");
  });

  it("speaks_version_two_and_says_what_to_do_about_version_one", () => {
    const file = `${dir}/.claude/circuit-breaker/state.json`;
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(state.version, 2);
    fs.writeFileSync(file, JSON.stringify({ ...state, version: 1 }));
    const refused = cb(dir, ["status"], { expect: 1 });
    assert.match(refused.stderr, /version 1, this cb speaks 2/);
    assert.match(refused.stderr, /cb" end/);
  });
});

describe("grounding a claim that blames someone else", () => {
  let dir;
  const EXTERNAL = [
    "hypothesis", "add",
    "--claim", "tsc retains every program it has ever parsed",
    "--because", "peak memory never falls between builds",
    "--falsifier", "a build with one file peaks the same",
    "--blames", "external",
  ];
  beforeEach(() => { dir = repo().dir; cb(dir, ["init"]); });

  it("refuses_a_citation_that_is_prose", () => {
    const refused = cb(dir, [...EXTERNAL, "--cites", "it is well known"], { expect: 1 });
    assert.match(refused.stderr, /a URL or a path/);
  });

  it("refuses_a_citation_at_a_path_that_does_not_resolve", () => {
    const refused = cb(dir, [...EXTERNAL, "--cites", "node_modules/typescript/lib/tsc.js:41022"], { expect: 1 });
    assert.match(refused.stderr, /does not resolve/);
  });

  it("takes_a_url_and_a_path_that_resolves", () => {
    cb(dir, [...EXTERNAL, "--cites", "https://github.com/microsoft/TypeScript/pull/1#issue"]);
    cb(dir, [...EXTERNAL, "--cites", "source.txt:1"]);
    const state = JSON.parse(cb(dir, ["status", "--json"]).stdout);
    assert.equal(state.hypotheses[1].cites, "source.txt:1");
  });

  it("refuses_to_experiment_on_an_ungrounded_external_claim", () => {
    cb(dir, EXTERNAL);
    cb(dir, ["transition", "hypothesize"]);
    const refused = cb(dir, ["transition", "experiment"], { expect: 1 });
    assert.match(refused.stderr, /H1/);
    assert.match(refused.stderr, /--cites/);
    assert.match(refused.stderr, /--undocumented/);
  });

  it("lets_a_self_blame_claim_through_ungrounded", () => {
    cb(dir, [...HYPOTHESIS]);
    cb(dir, ["transition", "hypothesize"]);
    assert.match(cb(dir, ["transition", "experiment"]).stdout, /-> EXPERIMENT/);
  });

  it("takes_a_grounding_added_after_the_fact", () => {
    cb(dir, EXTERNAL);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["hypothesis", "ground", "H1", "--undocumented", "searched the 5.4 changelog and the issue tracker"]);
    assert.match(cb(dir, ["transition", "experiment"]).stdout, /-> EXPERIMENT/);
  });

  it("refuses_an_undocumented_statement_that_says_nothing", () => {
    cb(dir, EXTERNAL);
    const refused = cb(dir, ["hypothesis", "ground", "H1", "--undocumented", ""], { expect: 1 });
    assert.match(refused.stderr, /what you searched/);
  });

  it("counts_a_rejected_claim_as_out_of_the_way", () => {
    cb(dir, EXTERNAL);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["hypothesis", "reject", "H1"]);
    assert.match(cb(dir, ["transition", "experiment"]).stdout, /-> EXPERIMENT/);
  });

  it("is_not_satisfied_by_a_grounded_claim_beside_an_ungrounded_one", () => {
    cb(dir, [...EXTERNAL, "--cites", "source.txt"]);
    cb(dir, EXTERNAL);
    cb(dir, ["transition", "hypothesize"]);
    const refused = cb(dir, ["transition", "experiment"], { expect: 1 });
    assert.match(refused.stderr, /H2/);
    assert.doesNotMatch(refused.stderr, /H1/);
  });
});

describe("the skeptic's verdict, kept rather than asked for", () => {
  let dir;
  beforeEach(() => { dir = repo().dir; cb(dir, ["init"]); cb(dir, [...HYPOTHESIS]); });

  it("refuses_a_verdict_that_is_not_one_of_the_four", () => {
    const refused = cb(dir, ["hypothesis", "verdict", "H1", "--verdict", "probably fine"], { expect: 1 });
    assert.match(refused.stderr, /FALSIFIED, UNSUPPORTED, PLAUSIBLE or SUPPORTED/);
  });

  it("refuses_a_verdict_on_a_hypothesis_nobody_recorded", () => {
    const refused = cb(dir, ["hypothesis", "verdict", "H9", "--verdict", "SUPPORTED"], { expect: 1 });
    assert.match(refused.stderr, /no hypothesis H9/);
  });

  it("rejects_the_hypothesis_a_verdict_falsified", () => {
    const out = cb(dir, ["hypothesis", "verdict", "H1", "--verdict", "FALSIFIED"]).stdout;
    assert.match(out, /rejected/);
    assert.match(cb(dir, ["hypothesis", "list"]).stdout, /H1 \[rejected\]/);
  });

  it("rejects_the_hypothesis_a_verdict_left_unsupported", () => {
    cb(dir, ["hypothesis", "verdict", "H1", "--verdict", "UNSUPPORTED"]);
    assert.match(cb(dir, ["hypothesis", "list"]).stdout, /H1 \[rejected\]/);
  });

  it("keeps_a_plausible_verdict_without_rejecting_anything", () => {
    cb(dir, ["hypothesis", "verdict", "H1", "--verdict", "PLAUSIBLE",
      "--unresolved", "the allocator was never measured under load"]);
    const state = JSON.parse(cb(dir, ["status", "--json"]).stdout);
    assert.equal(state.hypotheses[0].status, "open");
    assert.equal(state.hypotheses[0].verdict.verdict, "PLAUSIBLE");
    assert.match(state.hypotheses[0].verdict.unresolved, /allocator/);
  });

  it("refuses_to_lift_a_rejection_with_a_kinder_verdict", () => {
    cb(dir, ["hypothesis", "reject", "H1"]);
    const refused = cb(dir, ["hypothesis", "verdict", "H1", "--verdict", "SUPPORTED"], { expect: 1 });
    assert.match(refused.stderr, /was rejected/);
  });

  it("takes_a_falsifying_verdict_on_an_already_rejected_claim", () => {
    cb(dir, ["hypothesis", "reject", "H1"]);
    assert.equal(cb(dir, ["hypothesis", "verdict", "H1", "--verdict", "FALSIFIED"]).code, 0);
  });
});

describe("patching a cause that blames someone else", () => {
  let dir;
  const EXTERNAL = [
    "hypothesis", "add",
    "--claim", "tsc retains every program it has ever parsed",
    "--because", "peak memory never falls between builds",
    "--falsifier", "a build with one file peaks the same",
    "--blames", "external",
  ];
  /** A confirmed external claim, grounded however the caller asks. */
  const confirmed = (grounding) => {
    cb(dir, [...EXTERNAL, ...grounding]);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
    ran(dir, "./bench");
    cb(dir, ["experiment", "record", "--hypothesis", "H1", "--command", "./bench",
      "--exit", "0", "--classification", "supports"]);
    cb(dir, ["hypothesis", "confirm", "H1"]);
  };
  beforeEach(() => { dir = repo().dir; cb(dir, ["init"]); });

  it("refuses_a_patch_no_skeptic_has_looked_at", () => {
    confirmed(["--cites", "source.txt:1"]);
    const refused = cb(dir, ["transition", "patch", "--hypothesis", "H1"], { expect: 1 });
    assert.match(refused.stderr, /hypothesis verdict H1/);
  });

  it("takes_the_patch_once_a_verdict_and_a_citation_are_on_the_record", () => {
    confirmed(["--cites", "source.txt:1"]);
    cb(dir, ["hypothesis", "verdict", "H1", "--verdict", "PLAUSIBLE"]);
    assert.match(cb(dir, ["transition", "patch", "--hypothesis", "H1"]).stdout, /-> PATCH/);
  });

  it("refuses_an_uncited_patch_until_a_person_acknowledges_it", () => {
    confirmed(["--undocumented", "searched the 5.4 changelog and the issue tracker"]);
    cb(dir, ["hypothesis", "verdict", "H1", "--verdict", "PLAUSIBLE"]);
    const refused = cb(dir, ["transition", "patch", "--hypothesis", "H1"], { expect: 1 });
    assert.match(refused.stderr, /acknowledge H1/);
    assert.match(refused.stderr, /cannot type it yourself/);
  });

  it("takes_the_uncited_patch_after_the_acknowledgement", () => {
    confirmed(["--undocumented", "searched the 5.4 changelog and the issue tracker"]);
    cb(dir, ["hypothesis", "verdict", "H1", "--verdict", "PLAUSIBLE"]);
    cb(dir, ["acknowledge", "H1"]);
    assert.match(cb(dir, ["transition", "patch", "--hypothesis", "H1"]).stdout, /-> PATCH/);
  });

  it("asks_none_of_this_of_a_claim_that_blames_your_own_code", () => {
    cb(dir, [...HYPOTHESIS]);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
    ran(dir, "./bench");
    cb(dir, ["experiment", "record", "--hypothesis", "H1", "--command", "./bench",
      "--exit", "0", "--classification", "supports"]);
    cb(dir, ["hypothesis", "confirm", "H1"]);
    assert.match(cb(dir, ["transition", "patch", "--hypothesis", "H1"]).stdout, /-> PATCH/);
  });

  it("refuses_an_acknowledgement_of_a_hypothesis_nobody_recorded", () => {
    const refused = cb(dir, ["acknowledge", "H9"], { expect: 1 });
    assert.match(refused.stderr, /no hypothesis H9/);
  });

  it("keeps_the_acknowledgement_out_of_the_agents_hands_in_every_spelling", () => {
    const CB_PATH = fileURLToPath(new URL("../bin/cb", import.meta.url)).replaceAll(path.sep, "/");
    const denied = (command) =>
      cb(dir, ["check", "--tool", "Bash", "--command", command], { expect: 2 }).code;
    assert.equal(denied("cb acknowledge H1"), 2);
    assert.equal(denied(`node "${CB_PATH}" acknowledge H1`), 2);
    assert.equal(denied("env cb acknowledge H1"), 2);
    // The two shapes this gate has historically been blind to: a separator that is not a
    // semicolon, and a command hiding inside a substitution.
    assert.equal(denied("ls && cb acknowledge H1"), 2);
    assert.equal(denied("echo $(cb interrupt)"), 2);
    assert.equal(denied("timeout 5 cb interrupt"), 2);
  });
});

describe("stopping a session from somewhere else", () => {
  let dir;
  /** An open hypothesis with one supporting experiment behind it, in EXPERIMENT. */
  const measuring = () => {
    cb(dir, [...HYPOTHESIS]);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
    ran(dir, "./bench");
    cb(dir, ["experiment", "record", "--hypothesis", "H1", "--command", "./bench",
      "--exit", "0", "--classification", "supports"]);
  };
  beforeEach(() => { dir = repo().dir; });

  it("has_nothing_to_interrupt_where_no_session_is_open", () => {
    const refused = cb(dir, ["interrupt"], { expect: 1 });
    assert.match(refused.stderr, /no session/);
  });

  it("marks_the_hypothesis_it_was_measuring_and_drops_to_hypothesize", () => {
    cb(dir, ["init"]);
    measuring();
    const out = cb(dir, ["interrupt"]).stdout;
    assert.match(out, /H1/);
    assert.match(cb(dir, ["status"]).stdout, /STATE: HYPOTHESIZE/);
    assert.match(cb(dir, ["hypothesis", "list"]).stdout, /H1 \[interrupted\]/);
  });

  it("prefers_the_hypothesis_it_is_told_about", () => {
    cb(dir, ["init"]);
    measuring();
    cb(dir, [...HYPOTHESIS]);
    cb(dir, ["interrupt", "--hypothesis", "H2"]);
    const list = cb(dir, ["hypothesis", "list"]).stdout;
    assert.match(list, /H2 \[interrupted\]/);
    assert.match(list, /H1 \[open\]/);
  });

  it("prefers_the_fix_in_progress_over_the_last_experiment", () => {
    cb(dir, ["init"]);
    measuring();
    cb(dir, ["hypothesis", "confirm", "H1"]);
    cb(dir, ["transition", "patch", "--hypothesis", "H1"]);
    cb(dir, ["interrupt"]);
    assert.match(cb(dir, ["hypothesis", "list"]).stdout, /H1 \[interrupted\]/);
    const state = JSON.parse(cb(dir, ["status", "--json"]).stdout);
    assert.equal(state.activeFix, null);
  });

  it("says_plainly_when_there_was_no_hypothesis_to_mark", () => {
    cb(dir, ["init"]);
    const out = cb(dir, ["interrupt"]).stdout;
    assert.match(out, /no hypothesis/);
    assert.match(cb(dir, ["status"]).stdout, /STATE: HYPOTHESIZE/);
  });

  it("does_not_let_the_evidence_from_before_the_stop_confirm_it_afterwards", () => {
    cb(dir, ["init"]);
    measuring();
    cb(dir, ["interrupt"]);
    const refused = cb(dir, ["hypothesis", "confirm", "H1"], { expect: 1 });
    assert.match(refused.stderr, /interrupted/);
    assert.match(refused.stderr, /run it again/i);
  });

  it("takes_the_confirmation_once_the_experiment_has_been_run_again", () => {
    cb(dir, ["init"]);
    measuring();
    cb(dir, ["interrupt"]);
    cb(dir, ["transition", "experiment"]);
    ran(dir, "./bench");
    cb(dir, ["experiment", "record", "--hypothesis", "H1", "--command", "./bench",
      "--exit", "0", "--classification", "supports"]);
    assert.match(cb(dir, ["hypothesis", "confirm", "H1"]).stdout, /H1 confirmed/);
  });
});

describe("what the agent is told about a stop it did not ask for", () => {
  let dir;
  const HOOK = fileURLToPath(new URL("../hooks/pre-tool-use.mjs", import.meta.url));
  /** The PreToolUse hook as Claude Code runs it: a process, an event on stdin. */
  const preToolUse = (tool, input) =>
    execFileSync(process.execPath, [HOOK], {
      encoding: "utf8",
      input: JSON.stringify({ tool_name: tool, tool_input: input, cwd: dir }),
      stdio: ["pipe", "pipe", "pipe"],
    });

  beforeEach(() => {
    dir = repo().dir;
    cb(dir, ["init"]);
    cb(dir, [...HYPOTHESIS]);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
  });

  it("denies_the_first_tool_call_after_an_interrupt_and_says_why", () => {
    cb(dir, ["interrupt"]);
    const answer = JSON.parse(preToolUse("Read", { file_path: "source.txt" }));
    assert.equal(answer.hookSpecificOutput.permissionDecision, "deny");
    const why = answer.hookSpecificOutput.permissionDecisionReason;
    assert.match(why, /interrupt/i);
    assert.match(why, /H1/);
    assert.match(why, /HYPOTHESIZE/);
  });

  it("judges_the_next_call_normally_once_the_stop_has_been_delivered", () => {
    cb(dir, ["interrupt"]);
    preToolUse("Read", { file_path: "source.txt" });
    // A read is permitted in HYPOTHESIZE, and a permitted call is an empty answer.
    assert.equal(preToolUse("Read", { file_path: "source.txt" }).trim(), "");
  });

  it("still_refuses_what_the_state_refuses_on_the_call_after", () => {
    cb(dir, ["interrupt"]);
    preToolUse("Read", { file_path: "source.txt" });
    const answer = JSON.parse(preToolUse("Write", { file_path: "source.txt" }));
    assert.equal(answer.hookSpecificOutput.permissionDecision, "deny");
    assert.match(answer.hookSpecificOutput.permissionDecisionReason, /mutation/);
  });

  it("says_nothing_extra_when_no_interrupt_has_happened", () => {
    assert.equal(preToolUse("Read", { file_path: "source.txt" }).trim(), "");
  });
});

describe("what an interrupt will not guess at", () => {
  let dir;
  beforeEach(() => {
    dir = repo().dir;
    cb(dir, ["init"]);
    cb(dir, [...HYPOTHESIS]);
    cb(dir, [...HYPOTHESIS]);
    cb(dir, ["transition", "hypothesize"]);
  });

  it("marks_nothing_where_two_explanations_are_still_competing", () => {
    // HYPOTHESIZE exists to hold more than one explanation at a time, and an interrupt is
    // not a verdict on all of them. Naming one is the caller's job.
    const out = cb(dir, ["interrupt"]).stdout;
    assert.match(out, /no hypothesis/);
    const list = cb(dir, ["hypothesis", "list"]).stdout;
    assert.match(list, /H1 \[open\]/);
    assert.match(list, /H2 \[open\]/);
  });
});

describe("what the status says about a claim against someone else", () => {
  let dir;
  const EXTERNAL = [
    "hypothesis", "add",
    "--claim", "tsc retains every program it has ever parsed",
    "--because", "peak memory never falls between builds",
    "--falsifier", "a build with one file peaks the same",
    "--blames", "external",
  ];
  beforeEach(() => { dir = repo().dir; cb(dir, ["init"]); });

  it("says_nothing_about_external_claims_where_there_are_none", () => {
    cb(dir, [...HYPOTHESIS]);
    assert.doesNotMatch(cb(dir, ["status"]).stdout, /EXTERNAL/);
  });

  it("names_what_each_external_claim_is_still_missing", () => {
    cb(dir, EXTERNAL);
    assert.match(cb(dir, ["status"]).stdout, /EXTERNAL: H1 ungrounded, no verdict/);
  });

  it("shows_a_cited_claim_with_the_verdict_it_carries", () => {
    cb(dir, [...EXTERNAL, "--cites", "source.txt:1"]);
    cb(dir, ["hypothesis", "verdict", "H1", "--verdict", "PLAUSIBLE"]);
    assert.match(cb(dir, ["status"]).stdout, /EXTERNAL: H1 cited, PLAUSIBLE/);
  });

  it("says_when_an_uncited_claim_is_waiting_on_a_person", () => {
    cb(dir, [...EXTERNAL, "--undocumented", "searched the changelog and the tracker"]);
    cb(dir, ["hypothesis", "verdict", "H1", "--verdict", "PLAUSIBLE"]);
    assert.match(cb(dir, ["status"]).stdout, /H1 undocumented, PLAUSIBLE, unacknowledged/);
    cb(dir, ["acknowledge", "H1"]);
    assert.match(cb(dir, ["status"]).stdout, /H1 undocumented, PLAUSIBLE, acknowledged/);
  });

  it("counts_the_interrupted_claims_beside_the_open_ones", () => {
    cb(dir, [...HYPOTHESIS]);
    cb(dir, ["interrupt"]);
    assert.match(cb(dir, ["status"]).stdout, /HYPOTHESES: 1 recorded, 0 open, 0 confirmed, 1 interrupted/);
  });

  it("says_a_stop_is_waiting_to_be_delivered", () => {
    cb(dir, [...HYPOTHESIS]);
    cb(dir, ["interrupt"]);
    assert.match(cb(dir, ["status"]).stdout, /INTERRUPTED: in OBSERVE, H1, not yet delivered/);
  });
});

// ---------------------------------------------------------------------------------------
// v2, attacked. Each of these was a way past a gate that had just been built.
// ---------------------------------------------------------------------------------------

describe("the ways past the external gate", () => {
  let dir;
  const EXTERNAL = [
    "hypothesis", "add",
    "--claim", "v8 never collects the retained maps",
    "--because", "the heap grows across a forced gc",
    "--falsifier", "a forced gc drops the retained set",
    "--blames", "external",
  ];
  beforeEach(() => { dir = repo().dir; cb(dir, ["init"]); });

  it("does_not_let_an_ungrounded_claim_collect_evidence_from_inside_experiment", () => {
    // The grounding gate is on the way into EXPERIMENT. A session already in EXPERIMENT
    // never transitions again, so the claim recorded there was never asked for grounding.
    cb(dir, [...HYPOTHESIS]);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
    cb(dir, EXTERNAL);
    const refused = cb(
      dir,
      ["experiment", "record", "--hypothesis", "H2", "--command", "./bench", "--exit", "0",
        "--classification", "supports"],
      { expect: 1 },
    );
    assert.match(refused.stderr, /H2/);
    assert.match(refused.stderr, /--cites/);
  });

  it("does_not_let_an_acknowledgement_stand_in_for_grounding", () => {
    // acknowledge answers "no citation was found". It is not an answer to "nobody looked".
    cb(dir, EXTERNAL);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["hypothesis", "ground", "H1", "--cites", "source.txt"]);
    cb(dir, ["transition", "experiment"]);
    ran(dir, "./bench");
    cb(dir, ["experiment", "record", "--hypothesis", "H1", "--command", "./bench", "--exit", "0",
      "--classification", "supports"]);
    cb(dir, ["hypothesis", "confirm", "H1"]);
    cb(dir, ["hypothesis", "verdict", "H1", "--verdict", "PLAUSIBLE"]);
    // Now strip the grounding the way a hand-edited ledger would, and try to buy it back.
    const file = `${dir}/.claude/circuit-breaker/state.json`;
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    state.hypotheses[0].cites = null;
    fs.writeFileSync(file, JSON.stringify(state, null, 2));
    cb(dir, ["acknowledge", "H1"]);
    const refused = cb(dir, ["transition", "patch", "--hypothesis", "H1"], { expect: 1 });
    assert.match(refused.stderr, /ground/);
  });

  it("treats_a_hypothesis_with_no_blame_on_record_as_the_stricter_answer", () => {
    // A ledger a hand-edit or a future bug left without the field must not be the way past
    // the gate. Anything that does not say "self" is judged as though it said "external".
    cb(dir, [...HYPOTHESIS]);
    const file = `${dir}/.claude/circuit-breaker/state.json`;
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    delete state.hypotheses[0].blames;
    fs.writeFileSync(file, JSON.stringify(state, null, 2));
    cb(dir, ["transition", "hypothesize"]);
    const refused = cb(dir, ["transition", "experiment"], { expect: 1 });
    assert.match(refused.stderr, /H1/);
  });

  it("refuses_a_citation_that_points_at_a_directory", () => {
    fs.mkdirSync(`${dir}/vendor`);
    const refused = cb(dir, [...EXTERNAL, "--cites", "vendor"], { expect: 1 });
    assert.match(refused.stderr, /not a file/);
  });

  it("takes_the_blame_however_it_is_capitalised", () => {
    cb(dir, ["hypothesis", "add", "--claim", "c", "--because", "b", "--falsifier", "f",
      "--blames", "External"]);
    const state = JSON.parse(cb(dir, ["status", "--json"]).stdout);
    assert.equal(state.hypotheses[0].blames, "external");
  });
});

describe("the ways past an interrupt", () => {
  let dir;
  const measure = (id) => {
    ran(dir, "./bench");
    cb(dir, ["experiment", "record", "--hypothesis", id, "--command", "./bench", "--exit", "0",
      "--classification", "supports"]);
  };
  beforeEach(() => {
    dir = repo().dir;
    cb(dir, ["init"]);
    cb(dir, [...HYPOTHESIS]);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
  });

  it("does_not_let_a_second_stop_leave_the_first_ones_evidence_standing", () => {
    // The re-run between two stops was itself interrupted. Only the status is checked when
    // marking, so an already-interrupted claim kept the older timestamp and the middle
    // experiment counted.
    cb(dir, ["interrupt"]);
    cb(dir, ["transition", "experiment"]);
    measure("H1");
    cb(dir, ["interrupt"]);
    const refused = cb(dir, ["hypothesis", "confirm", "H1"], { expect: 1 });
    assert.match(refused.stderr, /interrupted/);
  });

  it("says_why_a_hypothesis_it_was_told_about_was_not_marked", () => {
    measure("H1");
    cb(dir, ["hypothesis", "confirm", "H1"]);
    cb(dir, ["transition", "patch", "--hypothesis", "H1"]);
    cb(dir, ["transition", "verify"]);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["hypothesis", "reject", "H1"]);
    const out = cb(dir, ["interrupt", "--hypothesis", "H1"]).stdout;
    assert.match(out, /H1 is rejected/);
  });
});

describe("names that are not commands", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("does_not_find_a_command_on_the_object_prototype", () => {
    const refused = cb(dir, ["toString"], { expect: 1 });
    assert.match(refused.stderr, /unknown command toString/);
  });

  it("does_not_find_a_refusal_on_the_object_prototype", () => {
    // `HUMAN_ONLY[sub]` found Object.prototype.toString, which is truthy, so the gate denied
    // with a reason that was a function and serialised to nothing at all.
    const answer = cb(dir, ["check", "--tool", "Bash", "--command", "cb toString"]);
    assert.equal(answer.code, 0);
  });
});

describe("what happens when the ledger cannot be written", () => {
  let dir;
  const HOOK = fileURLToPath(new URL("../hooks/pre-tool-use.mjs", import.meta.url));
  const preToolUse = () =>
    execFileSync(process.execPath, [HOOK], {
      encoding: "utf8",
      input: JSON.stringify({
        tool_name: "Read", tool_input: { file_path: "source.txt" }, cwd: dir,
      }),
      stdio: ["pipe", "pipe", "pipe"],
    });

  beforeEach(() => {
    dir = repo().dir;
    cb(dir, ["init"]);
    cb(dir, [...HYPOTHESIS]);
    cb(dir, ["interrupt"]);
  });
  afterEach(() => {
    try { fs.chmodSync(`${dir}/.claude/circuit-breaker`, 0o755); } catch { /* already gone */ }
  });

  it("still_delivers_the_stop_when_the_flag_cannot_be_cleared", () => {
    // Clearing the flag is a write, and a write can fail. If that failure escapes, the hook
    // exits non-zero with nothing on stdout and the tool call proceeds: a stop lost to a
    // full disk is a stop that did not happen.
    fs.chmodSync(`${dir}/.claude/circuit-breaker`, 0o500);
    const answer = JSON.parse(preToolUse());
    assert.equal(answer.hookSpecificOutput.permissionDecision, "deny");
    assert.match(answer.hookSpecificOutput.permissionDecisionReason, /interrupted/i);
  });
});

describe("commands that were given no argument at all", () => {
  let dir;
  before(() => { dir = repo().dir; cb(dir, ["init"]); cb(dir, [...HYPOTHESIS]); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  it("asks_for_the_hypothesis_grounding_is_for", () => {
    const refused = cb(dir, ["hypothesis", "ground", "--cites", "source.txt"], { expect: 1 });
    assert.match(refused.stderr, /which hypothesis/);
  });

  it("asks_for_the_hypothesis_a_verdict_is_about", () => {
    const refused = cb(dir, ["hypothesis", "verdict", "--verdict", "SUPPORTED"], { expect: 1 });
    assert.match(refused.stderr, /which hypothesis/);
  });

  it("asks_for_the_hypothesis_being_acknowledged", () => {
    const refused = cb(dir, ["acknowledge"], { expect: 1 });
    assert.match(refused.stderr, /which hypothesis/);
  });
});

describe("the packet the skeptic is handed", () => {
  let dir;
  const HOOK = fileURLToPath(new URL("../hooks/user-prompt-submit.mjs", import.meta.url));
  const submit = (prompt) => {
    const out = execFileSync(process.execPath, [HOOK], {
      encoding: "utf8",
      input: JSON.stringify({ prompt, cwd: dir }),
      stdio: ["pipe", "pipe", "pipe"],
    });
    return JSON.parse(out).hookSpecificOutput.additionalContext;
  };

  beforeEach(() => {
    dir = repo().dir;
    cb(dir, ["init"]);
    cb(dir, ["hypothesis", "add", "--claim", "v8 never collects the retained maps",
      "--because", "the heap grows across a forced gc",
      "--falsifier", "a forced gc drops the retained set",
      "--blames", "external", "--cites", "source.txt:1"]);
  });

  it("tells_the_skeptic_who_the_claim_blames_and_what_it_cites", () => {
    // A reviewer asked to break a claim about a compiler needs to know the claim is about a
    // compiler, and needs the citation, because checking whether it says what the claim says
    // is the review.
    const packet = submit("REFUTE H1");
    assert.match(packet, /BLAMES: external/);
    assert.match(packet, /source\.txt:1/);
  });

  it("asks_for_the_verdict_to_be_recorded_rather_than_acted_on_by_hand", () => {
    const packet = submit("REFUTE H1");
    assert.match(packet, /hypothesis verdict H1/);
  });

  it("says_when_a_claim_found_nothing_written_down", () => {
    cb(dir, ["hypothesis", "add", "--claim", "the scheduler starves the worker",
      "--because", "latency spikes on one core", "--falsifier", "pinning removes the spike",
      "--blames", "external", "--undocumented", "searched the kernel changelog"]);
    const packet = submit("REFUTE H2");
    assert.match(packet, /NO DOCUMENTATION FOUND: searched the kernel changelog/);
  });
});

describe("what the status says about a claim with no blame on record", () => {
  let dir;
  beforeEach(() => { dir = repo().dir; cb(dir, ["init"]); });

  it("shows_the_claim_the_gate_is_about_to_stop", () => {
    // The gates judge anything that does not say "self" as external. If the status line
    // uses a different predicate, a person reading it cannot see what is blocking them.
    cb(dir, [...HYPOTHESIS]);
    const file = `${dir}/.claude/circuit-breaker/state.json`;
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    delete state.hypotheses[0].blames;
    fs.writeFileSync(file, JSON.stringify(state, null, 2));
    assert.match(cb(dir, ["status"]).stdout, /EXTERNAL: H1 ungrounded, no verdict/);
  });
});

describe("a refusal you can paste", () => {
  let dir;
  const EXTERNAL = [
    "hypothesis", "add", "--claim", "v8 never collects the retained maps",
    "--because", "the heap grows across a forced gc",
    "--falsifier", "a forced gc drops the retained set", "--blames", "external",
  ];
  beforeEach(() => { dir = repo().dir; cb(dir, ["init"]); });

  it("names_the_hypothesis_in_the_command_it_tells_you_to_run", () => {
    cb(dir, EXTERNAL);
    cb(dir, ["transition", "hypothesize"]);
    const refused = cb(dir, ["transition", "experiment"], { expect: 1 });
    assert.match(refused.stderr, /hypothesis ground H1 --cites/);
  });

  it("falls_back_to_a_placeholder_where_more_than_one_is_missing", () => {
    cb(dir, EXTERNAL);
    cb(dir, EXTERNAL);
    cb(dir, ["transition", "hypothesize"]);
    const refused = cb(dir, ["transition", "experiment"], { expect: 1 });
    assert.match(refused.stderr, /H1, H2/);
    assert.match(refused.stderr, /hypothesis ground <id> --cites/);
  });
});

describe("the lock on the ledger", () => {
  let dir;
  beforeEach(() => { dir = repo().dir; cb(dir, ["init"]); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const lock = () => path.join(dir, ".claude", "circuit-breaker", "lock");

  it("is_let_go_of_when_a_command_is_refused", () => {
    cb(dir, ["transition", "patch"], { expect: 1 });
    assert.equal(fs.existsSync(lock()), false);
  });

  it("loses_nothing_when_commands_race_after_a_refusal", async () => {
    cb(dir, ["transition", "patch"], { expect: 1 });
    const add = () => new Promise((resolve, reject) => execFile(
      process.execPath, [CB, ...HYPOTHESIS], { cwd: dir },
      (error, stdout) => (error ? reject(error) : resolve(stdout.trim())),
    ));
    const ids = await Promise.all(Array.from({ length: 8 }, add));
    assert.equal(new Set(ids).size, 8, ids.join(" "));
    assert.equal(JSON.parse(cb(dir, ["status", "--json"]).stdout).hypotheses.length, 8);
  });

  it("refuses_rather_than_carrying_on_without_it", () => {
    fs.mkdirSync(lock());
    let ran = false;
    assert.throws(() => withLock(dir, () => { ran = true; }, 50), /another command is holding/);
    assert.equal(ran, false);
    assert.equal(fs.existsSync(lock()), true, "somebody else's lock is theirs to release");
  });

  it("is_taken_by_every_command_that_writes", async () => {
    // As a fresh process meets it: a lock held for the whole of its wait.
    fs.mkdirSync(lock());
    const run = (args) => new Promise((resolve) => execFile(
      process.execPath, [CB, ...args], { cwd: dir },
      (error, stdout, stderr) => resolve(stderr),
    ));
    const refusals = await Promise.all([
      run(["reproduce", "--command", "npm test"]), run(["scratch", "*.log"]), run([...HYPOTHESIS]),
    ]);
    for (const refusal of refusals) assert.match(refusal, /another command is holding/);
  });

  it("is_not_needed_to_read", () => {
    fs.mkdirSync(lock());
    for (const args of [["status"], ["hypothesis", "list"], ["experiment"], ["scratch"]]) cb(dir, args);
  });

  it("leaves_no_trace_in_a_project_with_no_session", () => {
    const bare = repo().dir;
    cb(bare, ["hypothesis", "list"]);
    assert.equal(fs.existsSync(path.join(bare, ".claude")), false);
    fs.rmSync(bare, { recursive: true, force: true });
  });
});

describe("what a run leaves in the ledger", () => {
  const HOOK = fileURLToPath(new URL("../hooks/post-tool-use.mjs", import.meta.url));
  let dir;
  beforeEach(() => {
    dir = repo().dir;
    cb(dir, ["init"]);
    cb(dir, ["transition", "hypothesize"]);
    cb(dir, ["transition", "experiment"]);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  /** The hook, on a payload in the shape Claude Code 2.1.341 was seen to send. */
  const ran = (payload) => {
    const out = execFileSync(process.execPath, [HOOK], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm test" }, cwd: dir, ...payload }),
      encoding: "utf8",
      cwd: dir,
    });
    const log = JSON.parse(cb(dir, ["status", "--json"]).stdout).log;
    return { out: JSON.parse(out), entry: log[log.length - 1] };
  };
  const ok = (extra = {}) => ({
    hook_event_name: "PostToolUse",
    tool_response: { stdout: "ok", stderr: "", interrupted: false, isImage: false, noOutputExpected: false, ...extra },
  });

  it("keeps_a_command_that_failed_with_its_exit_code", () => {
    const { out, entry } = ran({
      hook_event_name: "PostToolUseFailure", error: "Exit code 3\nboom", is_interrupt: false,
    });
    assert.equal(entry.event, "observation");
    assert.equal(entry.exit, 3);
    assert.match(entry.tail, /boom/);
    assert.equal(out.hookSpecificOutput.hookEventName, "PostToolUseFailure");
  });

  it("calls_a_command_that_succeeded_exit_zero", () => {
    assert.equal(ran(ok()).entry.exit, 0);
  });

  it("does_not_call_one_that_was_stopped_or_has_not_finished_a_success", () => {
    assert.equal(ran(ok({ interrupted: true })).entry.exit, 130);
    assert.equal(ran({ hook_event_name: "PostToolUseFailure", error: "stopped", is_interrupt: true }).entry.exit, 130);
    assert.equal(ran(ok({ backgroundTaskId: "b1" })).entry.exit, null);
    assert.equal(ran({ ...ok(), tool_input: { command: "npm test", run_in_background: true } }).entry.exit, null);
    assert.equal(ran(ok({ returnCodeInterpretation: "No matches found" })).entry.exit, null);
  });

  it("is_told_about_by_both_events", () => {
    const { hooks } = JSON.parse(fs.readFileSync(new URL("../hooks/hooks.json", import.meta.url), "utf8"));
    assert.deepEqual(hooks.PostToolUseFailure, hooks.PostToolUse);
  });
});

describe("a command the scanner used to read as text", () => {
  const allowed = (state, command) => judge(
    { state, hypotheses: [], scratch: [], reproduction: null, activeFix: null },
    { tool: "Bash", command, root: os.tmpdir() },
  ).allow;

  const HIDDEN = [
    "# look around\nrm -rf src",
    "ls\n# it's a trap\nrm -rf src",
    'echo "$(rm -rf src)"',
    'echo "`rm -rf src`"',
    "echo ${x:-$(rm -rf src)}",
    'echo "${x:-`rm -rf src`}"',
    'echo "$(echo "$(rm x)")"',
    "echo $(ls # )\nrm x\n)",
    "echo $(( a[$(rm x)] ))",
    "echo $((rm x); ls)",
    'echo "a\\"" ; rm x',
    // Single quotes mean nothing inside "${ }", so a scan that honours them loses its place.
    "echo \"${x:-'}\"; rm f; echo '}\"' \\'",
    // A `#` that is part of a word starts no comment.
    "echo {#; rm x",
    "echo a}#; rm x",
    'echo ""#; rm x',
    "echo ''\\\n#; rm x",
    "echo {\\\n#; rm x",
    "echo $(case x in x) rm x;; esac)",
    'echo "$(case x in x) rm x;; esac)"',
    'echo "$(ca\\\nse x in x) rm x;; esac)"',
    "echo x > /tmp/$(echo ../..)$PWD/src",
    "echo x > /tmp/${x:-../..}$PWD/src",
    'echo x > "/tmp/"$(echo ../..)/src',
    "echo x > /tmp/{a,../src}",
    'echo x > "/tmp/a /../../src"',
    'echo ${x:-"a}"; rm x; echo "b"}',
  ];

  it("is_judged_wherever_it_hides", () => {
    for (const command of HIDDEN) assert.equal(allowed("OBSERVE", command), false, command);
  });

  it("cannot_be_the_one_that_closes_the_session", () => {
    for (const command of [
      "# x\ncb end", 'echo "$(cb end)"', "echo `cb end`", "echo ${x:-$(cb end)}", "c\\\nb end",
    ]) {
      for (const state of ["OBSERVE", "PATCH"]) assert.equal(allowed(state, command), false, `${state}: ${command}`);
    }
  });

  it("is_still_text_when_it_is_text", () => {
    for (const command of [
      "echo '$(rm x)'", 'echo "\\$(rm x)"', "ls # rm x", "# look around\nls -la", "grep 'a#b' f",
      'echo "$(ls | wc -l) files"', 'echo "${x:-none}"', "echo $((1+2))", "cat a | \\\n  grep b",
      'echo "${x:-"a b"}"', 'echo ${x:+"a"}', "echo a > /tmp/out.txt", "ls 2>/dev/null", "{ ls; } # rm x", "case x in x) ls;; esac",
      'grep "in case it fails" f',
      'echo "$(git log -1 --format="%h (%s)")"',
    ]) {
      assert.equal(allowed("OBSERVE", command), true, command);
    }
  });
});

describe("the manifests", () => {
  it("agree_on_the_version", () => {
    const read = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), "utf8"));
    assert.equal(read("../package.json").version, read("../.claude-plugin/plugin.json").version);
  });
});
