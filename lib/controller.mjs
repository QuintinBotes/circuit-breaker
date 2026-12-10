// The circuit-breaker controller.
//
// A debugging session has states, and this file is what makes them real rather than
// advice. Everything the hooks enforce is decided here, so the rules live in one place
// that a person can read and a test can drive, and the hooks stay thin enough to be
// obviously correct.
//
// No dependencies on purpose. This runs inside a PreToolUse hook, which sits in front of
// every tool call the agent makes, so its start-up cost is paid hundreds of times in a
// session and a dependency tree would be felt.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The states, and what each one permits.
 *
 * `mutation` is the whole point: a state either allows the agent to change the working
 * tree or it does not, and "diagnostic" is the middle answer that lets an experiment run
 * a test suite without letting it write a fix. `reads` is what a shell command may do.
 */
export const STATES = {
  // Nothing has asked for this discipline here. A plugin that governed every project the
  // moment it was installed would be uninstalled, and a session that has to be started on
  // purpose is one somebody meant to start. `cb init` leaves INACTIVE; `cb end` returns.
  INACTIVE: { mutation: "allowed", shell: "any", next: ["OBSERVE"] },
  OBSERVE: { mutation: "denied", shell: "read", next: ["HYPOTHESIZE", "VERIFY", "SUSPENDED"] },
  HYPOTHESIZE: { mutation: "denied", shell: "read", next: ["EXPERIMENT", "OBSERVE", "SUSPENDED"] },
  EXPERIMENT: {
    mutation: "denied",
    shell: "diagnostic",
    next: ["HYPOTHESIZE", "OBSERVE", "PATCH", "VERIFY", "SUSPENDED"],
  },
  PATCH: { mutation: "allowed", shell: "any", next: ["VERIFY", "SUSPENDED"] },
  // No new fixes in VERIFY. A failed gate sends the session back to a hypothesis rather
  // than into another patch, which is the reset systematic debugging asks for and the
  // thing an agent skips when it is left to its own judgement.
  VERIFY: { mutation: "denied", shell: "diagnostic", next: ["DONE", "HYPOTHESIZE", "SUSPENDED"] },
  SUSPENDED: { mutation: "denied", shell: "read", next: ["RESUME"] },
  DONE: { mutation: "denied", shell: "read", next: ["OBSERVE", "HYPOTHESIZE"] },
};

/** The gates a completion claim is measured against. Critical ones are binary. */
export const GATES = [
  { id: "reproduction", critical: true, what: "the original symptom, re-run" },
  { id: "equivalence", critical: false, what: "output equivalence against a known artifact" },
  { id: "unit", critical: true, what: "unit tests" },
  { id: "integration", critical: false, what: "integration or API tests" },
  { id: "ui", critical: false, what: "UI behaviour, as recorded assertions" },
  { id: "performance", critical: false, what: "the performance target, as a distribution" },
  { id: "memory", critical: false, what: "the memory target, peak and retained" },
  { id: "review", critical: false, what: "the skeptic's verdict" },
];

/**
 * Shell commands that read and do not write.
 *
 * An allowlist rather than a parser, because a parser that is wrong about one line of
 * Bash lets a mutation through while looking like it worked. Anything absent from this
 * list is treated as mutating, which costs the agent an explicit transition and costs a
 * mistake nothing at all.
 */
const READ_COMMANDS = [
  "ls", "cat", "head", "tail", "wc", "file", "stat", "du", "df", "pwd", "echo", "date",
  "grep", "egrep", "fgrep", "rg", "ag", "find", "fd", "which", "type", "printenv",
  "sed", "awk", "sort", "uniq", "cut", "tr", "jq", "yq", "diff", "cmp", "column",
  "ps", "top", "lsof", "uptime", "uname", "sysctl", "ioreg", "vm_stat", "nm", "otool",
  "man", "less", "more", "tree", "basename", "dirname", "realpath", "readlink", "true",
  "cb",
  // Shell builtins that inspect or move about without writing anything.
  "cd", "pushd", "popd", "test", "[", "[[", "]]", "]", "false", ":", "printf", "shift",
  "set", "unset", "local", "export", "declare", "typeset", "wait", "jobs", "hash", "alias",
];

/** Git subcommands that only read. `git` itself is neither, so it is split by subcommand. */
const READ_GIT = [
  "status", "log", "diff", "show", "grep", "blame", "describe", "rev-parse", "rev-list",
  "ls-files", "ls-tree", "cat-file", "shortlog", "reflog", "config", "remote", "branch",
  "worktree", "stash",
];

/**
 * Commands an experiment may run beyond reading: they execute code and may write to a
 * build directory, but they do not change source. A benchmark that cannot be run is an
 * experiment that cannot be done, which would make the EXPERIMENT state useless.
 */
const DIAGNOSTIC_COMMANDS = [
  "node", "python", "python3", "ruby", "perl", "deno", "bun",
  "npm", "npx", "pnpm", "yarn", "cargo", "go", "make", "just", "task",
  "vitest", "jest", "mocha", "pytest", "tox", "hyperfine", "time", "valgrind", "instruments",
  "curl", "http", "ab", "wrk", "dtrace", "sample", "leaks", "heap",
  // Exercising the running thing, which is what a verification of a UI or an API is. A
  // gate that can only be answered by a unit test is the substitution this plugin exists
  // to catch, so the tools that answer it properly have to be runnable.
  "playwright", "puppeteer", "cypress", "webdriver", "chromedriver", "selenium",
  "grpcurl", "websocat", "k6", "lighthouse", "axe", "newman", "hurl", "xcrun", "adb",
  // A server an experiment started is a server it has to be able to stop.
  "kill", "pkill", "killall", "lsof", "fuser",
];

/**
 * Tools that are not the shell, and what they are allowed to be.
 *
 * A browser or an API client is how a UI gate and an integration gate get answered, so
 * these are diagnostics rather than mutations: they drive the running application without
 * changing its source. Reading a page is a read. Anything not named here is left alone,
 * because a controller that denied tools it had never heard of would break sessions it
 * knows nothing about.
 */
const TOOL_KINDS = {
  read: [
    /^mcp__.*__(read_page|get_page_text|read_console_messages|read_network_requests)$/,
    /^mcp__.*__(tabs_context_mcp|list_connected_browsers|shortcuts_list|find)$/,
    /^(WebFetch|WebSearch|Read|Grep|Glob)$/,
  ],
  diagnostic: [
    // Navigating, clicking, typing and scripting: side effects in the application under
    // test, which is the point of a verification and not something OBSERVE should do.
    /^mcp__.*__(navigate|computer|form_input|javascript_tool|file_upload|upload_image)$/,
    /^mcp__.*__(browser_batch|shortcuts_execute|resize_window|gif_creator)$/,
    /^mcp__.*__(tabs_create_mcp|tabs_close_mcp|select_browser|switch_browser)$/,
  ],
};

const words = (list) => new Set(list.trim().split(/\s+/));

/**
 * What an MCP tool's verb says it does, whichever server provides it.
 *
 * Servers are named by their author, so the verb is matched rather than the server.
 */
const MCP_VERBS = {
  read: words(`get list read search find fetch view show describe check query count lookup browse`),
  // Running something is what EXPERIMENT is for, the same as running it from the shell.
  diagnostic: words(`run rerun execute exec click navigate type fill press drag evaluate`),
  write: words(`write create update edit delete remove move rename copy append put post patch
    push commit merge upload insert set add apply install replace fork send deploy save upsert
    publish release reply comment submit assign archive close reopen revert restore drop
    truncate destroy purge trash cancel approve enable disable modify transition forward share
    respond label unlabel mark dismiss star refund pause resume duplicate reset schedule start
    stop restart grant revoke invite`),
};

function classifyMcp(name) {
  const [, server, ...rest] = name.split("__");
  const said = rest.join("_")
    .replace(/([a-z0-9])([A-Z])|([A-Z])(?=[A-Z][a-z])/g, "$1$3_$2")
    .toLowerCase().split(/[^a-z0-9]+/);
  const kindOf = (word) => Object.keys(MCP_VERBS).find((kind) => MCP_VERBS[kind].has(word));
  const verbs = said.filter(kindOf);
  // The first verb decides, so `get_commit` reads, and running something defers to what is
  // run, so `execute_write` writes. `find_and_replace` and `get_or_create` name a second one.
  const deciding = [
    verbs.find((word) => kindOf(word) !== "diagnostic") ?? verbs[0],
    ...said.filter((word, i) => word === "replace" || ["and", "or"].includes(said[i - 1])),
  ].map(kindOf);
  if (kindOf(verbs[0]) === "diagnostic" && !said.includes("read")) deciding.push("diagnostic");
  const kind = ["write", "diagnostic"].find((k) => deciding.includes(k)) ?? null;
  // Uploading a file to the page under test is driving it, not editing the source.
  return kind === "write" && /playwright|puppeteer|chrome|browser/i.test(server) ? "diagnostic" : kind;
}

/** What a non-shell tool counts as, or `null` when nothing is known about it. */
export function classifyTool(tool) {
  const name = String(tool ?? "");
  for (const [kind, patterns] of Object.entries(TOOL_KINDS)) {
    if (patterns.some((re) => re.test(name))) return kind;
  }
  return name.startsWith("mcp__") ? classifyMcp(name) : null;
}

/** Subcommands of a package manager that install or write rather than run. */
const MUTATING_SUBCOMMANDS = {
  npm: ["install", "i", "ci", "add", "remove", "rm", "uninstall", "update", "publish", "link"],
  pnpm: ["install", "i", "add", "remove", "rm", "update", "publish", "link", "patch"],
  yarn: ["install", "add", "remove", "up", "publish", "link"],
  cargo: ["install", "publish", "add", "remove", "fix", "fmt", "clean"],
  go: ["install", "get", "mod", "clean"],
  git: null, // handled by READ_GIT
};

const STATE_VERSION = 2;

/**
 * How to run this CLI, as a string an agent can paste into a shell.
 *
 * `cb` is not on anyone's PATH. A plugin cannot put it there, and it lives under a cache
 * directory whose name contains a version. A deny message that says "run cb hypothesis add"
 * is an instruction the agent cannot follow, which is worse than no instruction: it is
 * blocked and sent somewhere that does not exist. So every message this file produces
 * names the absolute path it was loaded from.
 */
// With `/` on Windows too, where bash would take a `\` for an escape.
const CB_BIN = fileURLToPath(new URL("../bin/cb", import.meta.url)).replaceAll(path.sep, "/");
export const CB = `node ${JSON.stringify(CB_BIN)}`;

/**
 * The headings an investigation report has to carry.
 *
 * The spec's point is that this is not a style preference: open prose is where an
 * acknowledgement, an apology and a hedge go, and a slot named BLOCKED BY is answered or
 * visibly empty. Checked as headings on their own line, so the content is the model's.
 */
export const REPORT_HEADINGS = [
  "STATE:", "OBSERVATIONS:", "HYPOTHESES:", "DISCONFIRMING TEST:", "RESULT:",
  "NEXT ACTION:", "BLOCKED BY:",
];

/** Which of the report headings a message is missing. */
export function missingHeadings(message) {
  const lines = String(message ?? "").split("\n").map((l) => l.trim());
  return REPORT_HEADINGS.filter((h) => !lines.some((l) => l.startsWith(h)));
}

/**
 * The nearest open session at or above `dir`, or the worktree that ends the search, if either.
 *
 * A linked worktree is a separate checkout, so it never answers to a session outside itself.
 * A repository vendored inside this one does.
 */
function sessionAbove(dir) {
  for (;; dir = path.dirname(dir)) {
    if (fs.existsSync(stateFile(dir))) return dir;
    try {
      // A submodule's `.git` is a file too, but only a linked worktree shares another's.
      const gitdir = /^gitdir: (.*)/.exec(fs.readFileSync(path.join(dir, ".git"), "utf8"))[1];
      if (fs.existsSync(path.resolve(dir, gitdir, "commondir"))) return dir;
    } catch { /* a directory, or not there */ }
    if (dir === path.dirname(dir)) return null;
  }
}

/**
 * The project root, for something happening in `hint`.
 *
 * Claude Code's own CLAUDE_PROJECT_DIR comes second: inside a worktree it still names the main
 * checkout. It is what is left when a `cd` has wandered out of the project.
 */
export function projectDir(hint) {
  const env = process.env.CLAUDE_PROJECT_DIR;
  const from = path.resolve(hint || env || ".");

  const here = sessionAbove(from);
  if (here) return here;
  const there = env && sessionAbove(path.resolve(env));
  if (there && fs.existsSync(stateFile(there))) return there;

  try {
    return execFileSync("git", ["rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      cwd: from,
    }).trim();
  } catch {
    return from;
  }
}

/** Whether `root` is inside a git working tree. */
export function isGitRepo(root) {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "--is-inside-work-tree"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim() === "true";
  } catch {
    return false;
  }
}

export function stateFile(root = projectDir()) {
  return path.join(root, ".claude", "circuit-breaker", "state.json");
}

/** What a tree is called when git cannot describe it. */
export const UNKNOWN_TREE = "unknown";

/**
 * A fingerprint of the working tree, so a verification can be told from a stale one.
 *
 * Every file that differs from `base`, by content, wherever it has got to: edited, staged,
 * committed or untracked. So committing a verified fix leaves the fingerprint alone and
 * editing one does not. `base` is the commit the session opened on.
 *
 * A git call that fails returns UNKNOWN_TREE rather than a hash, because the hash of nothing
 * is exactly what a clean tree produces.
 */
export function diffHash(root = projectDir(), { scratch = [], base = null } = {}) {
  const git = (...args) => execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 256 * 1024 * 1024,
  });
  try {
    const from = base ?? git("rev-parse", "HEAD").trim();
    // Path to whether the session added it, which is all that scratch can excuse.
    const added = new Map();
    const changed = git("diff", "--name-status", "--no-renames", "--relative", "-z", from).split("\0");
    for (let i = 0; i + 1 < changed.length; i += 2) added.set(changed[i + 1], changed[i] === "A");
    for (const listed of git("ls-files", "--others", "--exclude-standard", "-z").split("\0")) {
      const rel = listed.replace(/\/$/, "");
      if (rel && !added.has(rel)) added.set(rel, true);
    }

    const hash = createHash("sha256").update(`${from}\n`);
    for (const rel of [...added.keys()].sort()) {
      // The ledger is written by every command, so counting it would make every session stale.
      if (rel.startsWith(".claude/circuit-breaker/")) continue;
      if (added.get(rel) && scratch.some((pattern) => matchesGlob(rel, pattern))) continue;
      hash.update(`${rel}\0${fileHash(path.join(root, rel))}\n`);
    }
    return hash.digest("hex").slice(0, 16);
  } catch {
    return UNKNOWN_TREE;
  }
}

/** One file's content. Git only ever names a directory when it is a repository of its own. */
function fileHash(file) {
  const hash = createHash("sha256");
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return "gone";
  hash.update(stat.mode & 0o100 ? "x" : "-");
  if (stat.isSymbolicLink()) return hash.update(fs.readlinkSync(file)).digest("hex");
  if (stat.isDirectory()) return hash.update(diffHash(file)).digest("hex");
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buffer = Buffer.allocUnsafe(1024 * 1024);
      for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0;) hash.update(buffer.subarray(0, n));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    hash.update(`unreadable ${stat.size} ${stat.mtimeMs}`);
  }
  return hash.digest("hex");
}

/** The fingerprint of the tree now, as this session measures it. */
export function treeOf(state, root) {
  return diffHash(root, { scratch: state.scratch ?? [], base: state.base });
}

/** A path match for the scratch list: `*` within a segment, `**` across them. */
export function matchesGlob(candidate, pattern) {
  const escaped = String(pattern)
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${escaped}$`).test(candidate) || candidate.startsWith(`${pattern}/`);
}

/** The commit everything is measured from, or `null` where there is none yet. */
export function headOf(root) {
  try {
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], {
      encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Whether a citation is a thing a reader can go and look at.
 *
 * Shape, never content. Nothing here can know whether tsc.js:41022 says what the claim
 * says; what it knows is that the model went and found a specific line rather than writing
 * "it is well known", and that a person can follow it. A citation that resolves and does
 * not support the claim is what the skeptic's verdict is for.
 */
/**
 * Whether a claim points outside this code, and whether it has been grounded.
 *
 * Anything that does not say "self" is judged as though it said "external". A ledger a
 * hand-edit or a future bug left without the field must not be the way past the gate, and
 * the stricter branch is the safe default for the same reason an unknown shell command is
 * treated as a write.
 */
export function blamesExternal(hypothesis) {
  return hypothesis?.blames !== "self";
}

/** Whether a claim names where the behaviour is written down, or says nothing was found. */
export function grounded(hypothesis) {
  return Boolean(hypothesis?.cites || hypothesis?.undocumented);
}

export function checkCitation(cites, root = projectDir()) {
  const text = String(cites ?? "").trim();
  if (!text) return { ok: false, why: "a citation with nothing in it is not one" };
  if (/^https?:\/\/\S+$/.test(text)) return { ok: true };
  if (/\s/.test(text)) {
    return {
      ok: false,
      why:
        `"${text}" is prose. A citation is a URL or a path into the tree, optionally with ` +
        `a line: "node_modules/typescript/lib/tsc.js:41022". Prose is the claim again in ` +
        `a smaller voice`,
    };
  }
  const withoutLine = text.replace(/:\d+$/, "");
  const full = path.resolve(root, withoutLine);
  if (!fs.existsSync(full)) {
    return { ok: false, why: `"${withoutLine}" does not resolve under ${root}` };
  }
  // A package is not a mechanism. `node_modules/typescript` says where to start looking,
  // which is what the claim already said.
  try {
    if (!fs.statSync(full).isFile()) {
      return { ok: false, why: `"${withoutLine}" is not a file, so it names no mechanism` };
    }
  } catch {
    return { ok: false, why: `"${withoutLine}" could not be read` };
  }
  return { ok: true };
}

export function emptyState(root = projectDir()) {
  const base = headOf(root);
  return {
    version: STATE_VERSION,
    state: "OBSERVE",
    since: new Date().toISOString(),
    base,
    diffHash: diffHash(root, { base }),
    suspendedFrom: null,
    interrupt: null,
    reproduction: null,
    scratch: [],
    hypotheses: [],
    experiments: [],
    activeFix: null,
    verification: null,
    log: [],
  };
}

export function load(root = projectDir()) {
  const file = stateFile(root);
  // No session means nothing to compare against, so the tree is not fingerprinted here.
  // Doing it cost a full `git diff` on every tool call in every project that merely had
  // the plugin installed, which on a large repository exceeded the hook's own timeout.
  if (!fs.existsSync(file)) {
    return {
      version: STATE_VERSION, state: "INACTIVE", since: new Date().toISOString(),
      diffHash: UNKNOWN_TREE, suspendedFrom: null, interrupt: null, hypotheses: [], experiments: [],
      activeFix: null, verification: null, log: [],
    };
  }
  const unreadable = (why) => new Unreadable(`${file} ${why}. ${CB} end closes it.`);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    throw unreadable(error instanceof SyntaxError ? "is damaged" : `cannot be read (${error.code})`);
  }
  // An older ledger answered different questions, and filling in the ones it never asked
  // would be inventing them.
  if (raw?.version !== STATE_VERSION) {
    throw unreadable(raw?.version ? `is version ${raw.version}, this cb speaks ${STATE_VERSION}` : "is damaged");
  }
  if (!Object.hasOwn(STATES, raw.state)) throw unreadable(`is damaged: ${JSON.stringify(raw.state)} is not a state`);
  // Shape, not just version. A file missing `log` or `hypotheses` crashed the hooks on the
  // first field access, and a crashed hook is a hook that did not deny.
  return {
    ...raw,
    hypotheses: Array.isArray(raw.hypotheses) ? raw.hypotheses : [],
    experiments: Array.isArray(raw.experiments) ? raw.experiments : [],
    log: Array.isArray(raw.log) ? raw.log : [],
    verification: raw.verification ? { ...raw.verification, gates: raw.verification.gates ?? {} } : null,
  };
}

/** A command that was refused. Thrown rather than exited on, so that locks are let go of. */
class Refusal extends Error {}

/** A ledger that is there and cannot be read, which is a session that is open and cannot be judged. */
class Unreadable extends Error {}

function refuse(message) {
  throw new Refusal(message);
}

/**
 * Run `mutate` against the freshest state, with other writers held off.
 *
 * `save` writes atomically, but load-modify-save is not atomic, and the PostToolUse hook
 * writes at the same time as the agent's own `cb` calls. Twenty parallel `hypothesis add`
 * calls lost ten of them and told five callers they had created H2. A directory is the
 * lock because mkdir is atomic on every filesystem worth having.
 *
 * A wait that runs out is a refusal. Carrying on without the lock is what lost the updates.
 */
export function withLock(root, mutate, wait = 5000) {
  const lock = path.join(path.dirname(stateFile(root)), "lock");
  const deadline = Date.now() + wait;
  for (;;) {
    try {
      fs.mkdirSync(path.dirname(lock), { recursive: true });
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (error.code !== "EEXIST") {
        refuse(`cb: the session at ${path.dirname(lock)} could not be locked (${error.code}).\n`);
      }
    }
    // A lock this old belonged to something that died holding it.
    try {
      if (Date.now() - fs.statSync(lock).mtimeMs > 30000) { fs.rmdirSync(lock); continue; }
    } catch { /* it was released while we looked */ }
    if (Date.now() > deadline) {
      refuse(
        `cb: another command is holding this session, so nothing was recorded. Try again; ` +
          `if nothing else is running, remove ${lock}.\n`,
      );
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  try {
    return mutate();
  } finally {
    try { fs.rmdirSync(lock); } catch { /* already gone */ }
  }
}

const SECRETS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[^]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:gh[pousr]_|github_pat_|glpat-|npm_|xox[abeprs]-|(?:sk|rk|pk)[-_]|AKIA|ASIA|AIza)[\w-]{16,}/g,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g,
  /(?<=\bauthorization["']?\s*[:=]\s*["']?)(?:\w+ +)?[^\s"']+/gi,
  /(?<=\bbearer +)[\w.~+/=-]{16,}/gi,
  /(?<=:\/\/[^\s/:@]*:)[^\s/@]+(?=@)/g,
  /(?<=(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)["']?\s*[:=]\s*["']?)[^\s"',;&]{6,}/gi,
];

/** Text with what looks like a secret taken out. A likeness is all it can go on. */
export function redact(text) {
  return SECRETS.reduce((found, secret) => found.replace(secret, "[redacted]"), text);
}

export function save(state, root = projectDir()) {
  const file = stateFile(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Written beside the target and renamed, because a PreToolUse hook can be killed
  // mid-write when the user interrupts, and a truncated state file would deny every
  // subsequent tool call with a parse error.
  const tmp = `${file}.${process.pid}.tmp`;
  const scrubbed = JSON.stringify(state, (key, value) => (typeof value === "string" ? redact(value) : value), 2);
  try {
    // The ledger quotes what commands printed, which is nothing to commit.
    const ignore = path.join(path.dirname(file), ".gitignore");
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
    fs.writeFileSync(tmp, `${scrubbed}\n`);
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch { /* it may never have been created */ }
    throw new Error(
      `the circuit-breaker state at ${file} could not be written (${error.code ?? error.message}). ` +
      `The session cannot record anything until that is fixed.`,
    );
  }
  return file;
}

function note(state, entry) {
  state.log.push({ at: new Date().toISOString(), ...entry });
  // A session's log is read by a person after something went wrong, and the last hundred
  // entries are what they need. Older ones are the part nobody scrolls to.
  if (state.log.length > 500) state.log.splice(0, state.log.length - 500);
}

/**
 * Attach a citation, or the statement that there was none to find.
 *
 * Both are allowed at once: a citation that is only tangential is worth having beside the
 * note that nothing better exists. Where both are present the claim counts as cited, since
 * the reader has something to follow.
 */
function ground(entry, opts, root) {
  const hasCites = opts.cites !== undefined && opts.cites !== true;
  const hasUndoc = opts.undocumented !== undefined && opts.undocumented !== true;
  if (!hasCites && !hasUndoc) {
    refuse(
      `cb: nothing to ground with. Give --cites <url|path[:line]> naming the mechanism, or ` +
        `--undocumented "<what you searched and did not find>".\n`,
    );
  }
  if (hasCites) {
    const verdict = checkCitation(opts.cites, root);
    if (!verdict.ok) {
      refuse(`cb: that is not a citation: ${verdict.why}.\n`);
    }
    entry.cites = String(opts.cites).trim();
  }
  if (hasUndoc) {
    const text = String(opts.undocumented).trim();
    if (!text) {
      refuse(
        `cb: --undocumented takes what you searched and did not find, because that sentence ` +
          `is the whole record. An empty one claims a search nobody can check.\n`,
      );
    }
    entry.undocumented = text;
  }
}

function nextId(items, prefix) {
  const used = items
    .map((item) => Number.parseInt(String(item.id).slice(prefix.length), 10))
    .filter((n) => Number.isFinite(n));
  return `${prefix}${(used.length ? Math.max(...used) : 0) + 1}`;
}

/**
 * A command line, taken apart with the quotes respected.
 *
 * The previous version of this split on a regular expression and took the first word of
 * each piece, which is the wrong shape for the job in a way that only shows up under
 * attack. It missed `&` as a separator, so `true & rm f.txt` was judged as `true`. It was
 * blind to quoting, so `$'\''` desynchronised it and `awk -F'|'` was torn in half. It did
 * not see `<(rm f)`. Every one of those was a proven write in a state where mutation is
 * denied.
 *
 * So the line is scanned once, character by character, tracking quote state, and what
 * comes back is what the gate needs to decide: the segments, each segment's words, and
 * three flags for constructs that have to be judged rather than skimmed.
 *
 * Returns `{ segments, joins, redirects, subs, unsupported }`:
 *   segments   arrays of words, split on unquoted ; | || && & and newline
 *   joins      which of those it was, and how many segments came before
 *   redirects  true when output goes to a file that is not a discard device
 *   subs       command lines found inside $( ), backticks and <( )
 *   unsupported  a construct this lexer will not vouch for, such as a heredoc
 */
export function lexCommandLine(command, root = null) {
  const text = String(command ?? "");
  const segments = [];
  const joins = [];
  const subs = [];
  let words = [];
  let word = "";
  let quote = null;
  let redirects = false;
  let unsupported = null;

  // Whether a `#` here would be part of a word, which an empty `word` cannot say after `""`.
  let midWord = false;

  const endWord = () => { if (word) { words.push(word); word = ""; } midWord = false; };
  const endSegment = (op) => {
    endWord();
    if (words.length) segments.push(words);
    words = [];
    if (op) joins.push({ op, after: segments.length });
  };

  /** Take in a `$( )`, `${ }`, or backtick that starts at `i`, and return where it ends. */
  const expansion = (i) => {
    if (text[i] === "`") {
      const end = skipBacktick(text, i);
      if (end > text.length) unsupported = unsupported ?? "an unterminated backtick";
      subs.push(text.slice(i + 1, end - 1).replace(/\\([`$\\])/g, "$1"));
      return end;
    }
    if (text[i + 1] === "(") {
      const end = skipParens(text, i + 2);
      const body = text.slice(i + 2, end - 1);
      // $(( )) is arithmetic and runs nothing itself, but may hold something that does.
      if (body.startsWith("(") && skipParens(body, 1) === body.length) subs.push(...embedded(body));
      else subs.push(body);
      return end;
    }
    const { end, quoted } = skipBraces(text, i + 2);
    // What a quote means in here depends on the operator and on the quotes around it.
    if (quoted) unsupported = unsupported ?? "quotes inside ${ }";
    subs.push(...embedded(text.slice(i + 2, end - 1)));
    return end;
  };
  const expands = (i) => text[i] === "`" || (text[i] === "$" && /[({]/.test(text[i + 1] ?? ""));

  // The `)` of a case pattern looks like the end of the substitution it is in.
  if (/[$<>]\([^]*\bcase\s[^]*\bin\b/.test(text.replace(/\\\n/g, ""))) unsupported = "a case inside $( )";

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];

    if (quote) {
      // Inside $'...' a backslash escapes the next character, including the closing quote.
      if (quote !== "'" && ch === "\\") { word += ch + (text[i + 1] ?? ""); i += 1; continue; }
      if (ch === (quote === "$'" ? "'" : quote)) { quote = null; continue; }
      // Double quotes hold text together. They do not stop what is in them from running.
      if (quote === '"' && expands(i)) { i = expansion(i) - 1; word += " "; continue; }
      word += ch;
      continue;
    }

    if (ch === "$" && text[i + 1] === "'") { quote = "$'"; midWord = true; i += 1; continue; }
    if (ch === "'" || ch === '"') { quote = ch; midWord = true; continue; }
    if (ch === "\\") { if (text[i + 1] !== "\n") word += text[i + 1] ?? ""; i += 1; continue; }
    // A comment ends with its line, and the next line is a command like any other.
    if (ch === "#" && !word && !midWord) { i = endOfLine(text, i) - 1; continue; }

    // $( ) and ` ` and <( ) each run a command line of their own.
    if (expands(i)) { i = expansion(i) - 1; word += " "; continue; }
    if ((ch === "<" || ch === ">") && text[i + 1] === "(") {
      const end = skipParens(text, i + 2);
      subs.push(text.slice(i + 2, end - 1)); i = end - 1; word += " "; continue;
    }

    // A heredoc body is data, not commands, and this lexer will not pretend to know where
    // it ends. Saying so is better than judging `hello world` as a command called `hello`.
    if (ch === "<" && text[i + 1] === "<") { unsupported = "a heredoc"; break; }

    if (ch === ">" || ch === "<") {
      if (ch === ">") {
        let j = i + 1;
        if (text[j] === ">") j += 1;
        // `>&word` is a file redirect unless the word is a descriptor number or `-`.
        if (text[j] === "&") {
          const tail = text.slice(j + 1).trimStart();
          if (!/^(\d+|-)(\s|$|[;|&])/.test(tail)) {
            const target = tail.split(/[\s;|&]/)[0] ?? "";
            if (!isDiscardTarget(target, root)) redirects = true;
          }
          i = j; endWord(); continue;
        }
        const target = text.slice(j).trimStart().split(/[\s;|&<>]/)[0] ?? "";
        if (!isDiscardTarget(target, root)) redirects = true;
      }
      endWord();
      continue;
    }

    if (ch === ";" || ch === "\n") { endSegment(";"); continue; }
    if (ch === "|" || ch === "&") {
      const twice = text[i + 1] === ch;
      if (twice) i += 1;
      endSegment(twice ? ch + ch : ch);
      continue;
    }
    if (ch === "(" || ch === ")") { endSegment(); continue; }
    if (ch === "{" || ch === "}") { endSegment(); midWord = true; continue; }
    if (/\s/.test(ch)) { endWord(); continue; }
    word += ch;
  }
  if (quote) unsupported = unsupported ?? "an unterminated quote";
  endSegment();
  return { segments, joins, redirects, subs, unsupported };
}

// Where each construct ends: the index after its last character, or past the end of the text
// if it never does. Each follows the quoting rules of what it is inside, because a scan that
// loses its place in the quotes reads a command as text.

function endOfLine(text, i) {
  const end = text.indexOf("\n", i);
  return end === -1 ? text.length : end;
}

function skipSingle(text, i) {
  const end = text.indexOf("'", i + 1);
  return end === -1 ? text.length + 1 : end + 1;
}

function skipBacktick(text, i) {
  for (let j = i + 1; j < text.length; j++) {
    if (text[j] === "\\") j += 1;
    else if (text[j] === "`") return j + 1;
  }
  return text.length + 1;
}

/** A `$( )`, `${ }` or backtick at `i`, or `i` itself when there is none. */
function skipExpansion(text, i) {
  if (text[i] === "`") return skipBacktick(text, i);
  if (text[i] === "$" && text[i + 1] === "(") return skipParens(text, i + 2);
  if (text[i] === "$" && text[i + 1] === "{") return skipBraces(text, i + 2).end;
  return i;
}

/** From inside a `"`, or a `$'`, to past the quote that closes it. */
function skipQuoted(text, i, close) {
  for (let j = i; j < text.length; j++) {
    if (text[j] === "\\") { j += 1; continue; }
    if (text[j] === close) return j + 1;
    if (close === '"') {
      const end = skipExpansion(text, j);
      if (end > j) j = end - 1;
    }
  }
  return text.length + 1;
}

/** From inside a `(` to past the `)` that closes it. */
function skipParens(text, i) {
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    const end = skipExpansion(text, j);
    if (end > j) j = end - 1;
    else if (c === "\\") j += 1;
    else if (c === "$" && text[j + 1] === "'") j = skipQuoted(text, j + 2, "'") - 1;
    else if (c === "'") j = skipSingle(text, j) - 1;
    else if (c === '"') j = skipQuoted(text, j + 1, '"') - 1;
    else if (c === "#" && (j === i || /[\s;&|(]/.test(text[j - 1]))) j = endOfLine(text, j) - 1;
    else if (c === "(") j = skipParens(text, j + 1) - 1;
    else if (c === ")") return j + 1;
  }
  return text.length + 1;
}

/** From inside a `${` to past its `}`, and whether there were quotes on the way. */
function skipBraces(text, i) {
  let quoted = false;
  for (let j = i; j < text.length; j++) {
    const end = skipExpansion(text, j);
    if (end > j) { j = end - 1; continue; }
    if (/["'\\]/.test(text[j])) quoted = true;
    if (text[j] === "}") {
      // Plain double quotes, in pairs, leave no doubt about which `}` this is.
      const body = text.slice(i, j);
      if (!/['\\$`{]/.test(body) && body.split('"').length % 2) quoted = false;
      return { end: j + 1, quoted };
    }
  }
  return { end: text.length + 1, quoted };
}

/** The command lines inside a piece of text that is not one itself, quoted or not. */
function embedded(body) {
  const found = [];
  for (let i = 0; i < body.length; i++) {
    if (body[i] === "`") {
      const end = skipBacktick(body, i);
      found.push(body.slice(i + 1, end - 1));
      i = end - 1;
    } else if (/[$<>]/.test(body[i]) && body[i + 1] === "(") {
      found.push(body.slice(i + 2, skipParens(body, i + 2) - 1));
    }
  }
  return found;
}

/** Whether a redirection target throws the bytes away rather than keeping them. */
function isDiscardTarget(target, root = null) {
  // Plain characters only: what an expansion will become cannot be known from here.
  const clean = /^(["']?)([\w./+:@%,=-]+)\1$/.exec(target)?.[2] ?? "";
  if (/^\/dev\/(null|stdout|stderr|fd\/\d+|tty)$/.test(clean)) return true;
  // Somewhere to put a benchmark's output, which `experiment record --artifact` asks for
  // and the gate would otherwise never let an experiment create. The temp directory only:
  // "anywhere outside the project" would have included /etc/hosts and the user's own
  // dotfiles, which is not what an experiment needs and not a trade worth making.
  // Both spellings: os.tmpdir() is /var/folders/... on macOS while everyone writes /tmp.
  const scratches = [path.resolve(os.tmpdir()), "/tmp", "/private/tmp"];
  // A leading slash is bash's, and node would put the drive in front of it on Windows.
  const resolved = clean.startsWith("/") ? path.posix.normalize(clean) : path.isAbsolute(clean) ? path.resolve(clean) : null;
  return resolved !== null && scratches.some((dir) => resolved.startsWith(`${dir}/`) || resolved.startsWith(`${dir}${path.sep}`));
}

/**
 * The commands a line will run, each with the wrappers stripped from the front.
 *
 * `env`, `time`, `nice` and the rest are not commands in their own right here: they take a
 * command and run it, so judging them as themselves made every one of them a way to run
 * anything. `cd` is stripped because `cd x && ls` is the commonest line in the language and
 * refusing it made OBSERVE unusable.
 */
const WRAPPERS = new Set([
  "sudo", "command", "exec", "nohup", "env", "time", "nice", "ionice", "timeout", "stdbuf",
  "xcrun", "setsid", "chroot", "doas", "script", "caffeinate", "watch", "xargs",
]);

/**
 * Leading words to step over, after which the rest of the segment is still a command.
 * `if grep -q x f` runs grep, and `do rm x` runs rm, so neither may be waved through.
 */
const SKIP_WORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}"]);

/** Leading words after which the segment is a construct header and runs no command. */
const HEADER_WORDS = new Set(["for", "select", "case", "in", "esac", "fi", "done", "function"]);

function leadingCommands(command) {
  return lexCommandLine(command).segments.map(commandOf).filter(Boolean);
}

function commandOf(words) {
  let i = 0;
  while (i < words.length) {
    const w = words[i];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w)) { i += 1; continue; }
    if (WRAPPERS.has(path.basename(w))) {
      const wrapper = path.basename(w);
      i += 1;
      // Skip the wrapper's own flags and, for `env`, its VAR=value arguments.
      while (i < words.length && (words[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) i += 1;
      // `timeout` and `nice` take a value before the command, and treating that value as
      // the command made `timeout 5 ./repro.sh` a command called `5`.
      if ((wrapper === "timeout" || wrapper === "nice") && /^[\d.]+[smhd]?$/.test(words[i] ?? "")) i += 1;
      continue;
    }
    if (HEADER_WORDS.has(w)) return null;
    if (SKIP_WORDS.has(w)) { i += 1; continue; }
    // `bare`: with nothing in front of it, such as GIT_EDITOR='rm -rf src'.
    return { name: path.basename(w), raw: w, args: words.slice(i + 1), bare: i === 0 };
  }
  return null;
}

/** Whether a line runs code, rather than only reading what is there. */
function runsCode(line) {
  return leadingCommands(line).some(({ name, args, raw }) => classifyCommand(name, args, raw) === "diagnostic");
}

/** Whether a line does nothing but talk to this controller, which is not evidence of anything. */
export function onlyCb(command) {
  const commands = leadingCommands(command);
  return commands.length > 0 && commands.every(({ name, args, raw }) => cbSubcommand(name, args, raw) !== null);
}

/**
 * Whether a line's exit code is that of what it ran, rather than of what came after.
 *
 * `npm test | tail` and `npm test; echo done` exit 0 whatever the tests did.
 */
function exitIsItsOwn(line) {
  const { segments, joins } = lexCommandLine(line);
  if (joins.some(({ op }) => op === "||" || op === "&")) return false;
  if (joins.some(({ op }) => op === "|") && !/\bpipefail\b/.test(line)) return false;
  const last = Math.max(0, ...joins.filter(({ op, after }) => op === ";" && after < segments.length).map((j) => j.after));
  return segments.slice(0, last).map(commandOf)
    .every((command) => !command || classifyCommand(command.name, command.args, command.raw) !== "diagnostic");
}

/**
 * `find` actions that do something to what they found.
 *
 * `find` reads until you give it one of these, and then it is whatever it was told to run.
 * `-exec rm` is the obvious one and `-fprintf` is the one nobody remembers.
 */
const FIND_ACTIONS = [
  "-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fprintf", "-fls",
];

/**
 * Read-listed commands that write when given the right argument.
 *
 * A name alone does not say what a command does. `sort -o src.txt` overwrites source and
 * `sed -n "w src.txt"` does too, both while being called a read. Each entry says what to
 * look for in the arguments.
 */
const WRITE_FLAGS = {
  sort: (args) => args.some((a) => a === "-o" || a.startsWith("--output")),
  // uniq's second positional argument is an output file.
  uniq: (args) => args.filter((a) => !a.startsWith("-")).length >= 2,
  sed: (args) => args.some((a) => a === "-i" || a.startsWith("-i") || a.startsWith("--in-place")) ||
    args.some((a) => /(^|[;}\/])\s*w\s+\S/.test(a)),
  perl: (args) => args.some((a) => /^-[a-zA-Z]*i/.test(a)),
  curl: (args) => args.some((a) => ["-o", "-O", "--output", "--remote-name"].includes(a)),
  http: (args) => args.some((a) => a === "--download" || a === "-d"),
  tee: () => true,
  fd: (args) => args.some((a) => a === "-x" || a === "-X" || a.startsWith("--exec")),
};

/** Subcommand forms of `git config` that only read. Anything else sets something. */
const READ_GIT_CONFIG = ["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--list", "-l"];

/**
 * Whether an `awk` program writes.
 *
 * awk redirects with `>` and `>>` and pipes with `|` from inside its own program text,
 * where the shell cannot see it, and `system()` runs anything at all. Telling
 * `print > "out"` from `$1 > 5` needs an awk parser, so this does not try: a program
 * containing any of them is a write. That denies a comparison in OBSERVE, which costs one
 * transition, and the alternative costs the guarantee.
 */
function awkWrites(args) {
  // The program is the first argument that is not a flag. The lexer preserves quoting, so
  // it arrives whole; reading every argument instead made `awk -F'|'` look like a pipe.
  const program = args.find((a) => !a.startsWith("-")) ?? "";
  return /[>|]/.test(program) || program.includes("system(");
}

/**
 * The controller's own subcommand, if this command line is the controller.
 *
 * It arrives two ways and both have to be recognised. `cb status` is what a person with an
 * alias types. `node "/abs/path/bin/cb" status` is what the agent is told to run, because
 * `cb` is on nobody's PATH, and there the leading word is `node`: the CLI is an argument.
 * Missing that form deadlocked a real session. OBSERVE told it to record a hypothesis, then
 * denied `node` as a thing that runs code, so the only route out of the state was the one
 * command the state forbade.
 *
 * Only when the CLI is the first non-flag argument, so `node -e '<code>' bin/cb` stays a
 * script that runs code rather than becoming a free pass.
 */
export function cbSubcommand(name, args, raw = name) {
  const nonFlag = args.filter((a) => !a.startsWith("-"));
  if (isThisCli(raw) || name === "cb") return nonFlag[0] ?? "";
  if (["node", "bun", "deno"].includes(name) && nonFlag[0] && isThisCli(nonFlag[0])) {
    return nonFlag[1] ?? "";
  }
  return null;
}

/**
 * Whether a word names this controller's own binary.
 *
 * Resolved rather than compared by spelling: a symlink under another name, and a copy
 * reached by a different relative path, are both still the command that can close the
 * session, and a guard that matched the string `cb` missed both of them.
 */
function isThisCli(word) {
  const candidate = String(word).replace(/^["']|["']$/g, "");
  if (/(^|[/\\])cb$/.test(candidate)) return true;
  try {
    return fs.realpathSync(candidate) === fs.realpathSync(CB_BIN);
  } catch {
    return false;
  }
}

/** Whether one command is read-only, a diagnostic, or something that may write. */
export function classifyCommand(name, args, raw = name) {
  // The controller reads and writes its own ledger and nothing else, so it is allowed in
  // every state. Which of its subcommands an agent may run is a separate question, decided
  // in `judge` where the state is known.
  if (cbSubcommand(name, args, raw) !== null) return "read";
  // A path to a local executable is the project's own script: `./repro.sh`, `./bench.sh`,
  // `scripts/build.sh`. That is what an experiment runs and what answers the reproduction
  // gate, so treating it as an unknown write made EXPERIMENT and VERIFY unable to do the
  // one thing they exist for. It is a diagnostic, which is no weaker than the `node` and
  // `make` already on that list: both run arbitrary code and can write. OBSERVE still
  // refuses it, because OBSERVE refuses everything that runs.
  //
  // Relative only. An absolute path is classified by its basename instead, so `/bin/rm`
  // stays the write that `rm` is and `/usr/bin/node` stays the diagnostic that `node` is.
  if (!raw.startsWith("/") && raw.includes("/")) return "diagnostic";
  // `sed -i` edits in place, and is otherwise the same program as the one that prints.
  // `-i` and `--in-place` both, and GNU's `-i.bak` form, which is one word.
  if (name === "sed" && args.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place")) {
    return "write";
  }
  if (name === "perl" && args.some((a) => a.startsWith("-i"))) return "write";
  if (name === "find" || name === "fd") {
    if (args.some((a) => FIND_ACTIONS.includes(a))) return "write";
  }
  if (name === "awk" || name === "gawk" || name === "mawk" || name === "nawk") {
    if (awkWrites(args)) return "write";
  }
  if (name === "git") {
    const sub = args.find((a) => !a.startsWith("-")) ?? "";
    // `git stash` and `git worktree` have mutating subcommands of their own; the plain
    // listing forms are the only ones worth reading, and the rest fall through as writes.
    // The reading form of these is the word `list` as the SUBCOMMAND, not anywhere in the
    // line. `git stash push -m list` reverted an agent's uncommitted work while being
    // called a read, and `git worktree add list` created a directory and a branch.
    const after = args.filter((a) => !a.startsWith("-"));
    if (sub === "stash" || sub === "worktree") {
      // Bare `git stash` is `git stash push`: it would revert the very patch a session is
      // verifying. Only the explicit listing form reads.
      return after[1] === "list" ? "read" : "write";
    }
    // `git branch` and `git remote` read when listing and write with anything else.
    if (sub === "branch" || sub === "remote") {
      const writesBranch = args.some((a) => /^-(d|D|m|M|c|C)$/.test(a) || a === "--delete" || a === "--move");
      const writesRemote = ["add", "remove", "rm", "rename", "set-url", "prune"].includes(after[1]);
      return writesBranch || writesRemote || (sub === "branch" && after.length > 1) ? "write" : "read";
    }
    // `git config x y` sets x. Only the reading forms are reads.
    if (sub === "config") {
      return args.some((a) => READ_GIT_CONFIG.includes(a)) ? "read" : "write";
    }
    return READ_GIT.includes(sub) ? "read" : "write";
  }
  const mutating = MUTATING_SUBCOMMANDS[name];
  if (mutating) {
    const sub = args.find((a) => !a.startsWith("-")) ?? "";
    if (mutating.includes(sub)) return "write";
    return "diagnostic";
  }
  if (READ_COMMANDS.includes(name)) {
    const writes = WRITE_FLAGS[name];
    return writes && writes(args) ? "write" : "read";
  }
  if (DIAGNOSTIC_COMMANDS.includes(name)) return "diagnostic";
  return "write";
}

/** The session file's directory, or one that holds it, as it might be written in a command. */
const LEDGER_PATH = /\.claude(?:\/?(?:["'\s;|&)*]|$)|\/circuit-breaker)/i;
const LEDGER =
  `that would change this session's own record, which is only ever written by cb. To close ` +
  `the session, ask the person you are working with to type ${CB} end.`;

/** The command line a shell was handed as an argument, or `null`. */
function scriptIn(name, args) {
  if (name === "eval") return args.join(" ");
  if (!/^(ba|z|da|k)?sh$/.test(name)) return null;
  const flag = args.findIndex((a) => /^-\w*c$/.test(a));
  return flag === -1 ? null : args[flag + 1] ?? null;
}

/**
 * What the current state says about a tool call.
 *
 * Returns `{ allow, reason }`. The reason is written for the agent to read in a hook's
 * output, so it says what is forbidden, why, and which transition would make it legal.
 */
export function judge(state, { tool, command, path: target, root = null }, substitutionDepth = 0) {
  const rules = STATES[state?.state];
  if (!rules) {
    return {
      allow: false,
      reason:
        `the circuit-breaker state file says this session is in "${state?.state}", which is ` +
        `not a state. It has been corrupted or written by another tool. Ask for it to be ` +
        `repaired or for the session to be closed; until then nothing here is safe to judge.`,
    };
  }

  if (tool === "Monitor") tool = "Bash";

  const ledger = path.join(root ?? ".", ".claude", "circuit-breaker").toLowerCase();
  if (state.state !== "INACTIVE" && target && classifyTool(tool) !== "read" &&
      `${path.resolve(root ?? ".", target)}${path.sep}`.toLowerCase().startsWith(path.resolve(ledger) + path.sep)) {
    return { allow: false, reason: LEDGER };
  }

  // PowerShell because nothing here can read it, and what cannot be read is not vouched for.
  const writesFiles = ["Edit", "Write", "NotebookEdit", "MultiEdit", "PowerShell"].includes(tool);
  if (writesFiles || classifyTool(tool) === "write") {
    if (rules.mutation !== "allowed") {
      return {
        allow: false,
        reason:
          `${tool} is a mutation and this session is in ${state.state}, where mutation is ` +
          `${rules.mutation}. Finish the diagnosis first: record a hypothesis with ` +
          `${CB} hypothesis add, run an experiment that could falsify it, and then ` +
          `${CB} transition patch --hypothesis <id> with the one it confirmed.`,
      };
    }
    if (state.state === "INACTIVE") return { allow: true, reason: "no session is open here" };
    if (!state.activeFix) {
      return {
        allow: false,
        reason:
          "PATCH was entered without a confirmed hypothesis, so there is nothing this " +
          `edit is a fix for. Run ${CB} transition patch --hypothesis <id>.`,
      };
    }
    const cause = state.hypotheses.find((h) => h.id === state.activeFix.hypothesis);
    if (!cause || cause.status !== "confirmed") {
      return {
        allow: false,
        reason:
          `the fix in progress is for ${state.activeFix.hypothesis}, which is now ` +
          `${cause ? cause.status : "missing"}. A patch needs a cause that is still ` +
          `confirmed. Go back to HYPOTHESIZE and name what you are fixing instead.`,
      };
    }
    return { allow: true, reason: `patching for ${state.activeFix.hypothesis}` };
  }

  if (tool !== "Bash") {
    const kind = classifyTool(tool);
    if (kind === null || kind === "read") return { allow: true, reason: "not a mutation" };
    if (rules.shell === "diagnostic" || rules.shell === "any") {
      return { allow: true, reason: `${tool} drives the application under test` };
    }
    return {
      allow: false,
      reason:
        `${tool} acts on the running application, which ${state.state} does not permit. ` +
        `Reading a page is allowed here; clicking, typing and navigating belong in ` +
        `EXPERIMENT, where a hypothesis names what the interaction would discriminate, or ` +
        `in VERIFY, where it answers a gate.`,
    };
  }

  const line = command ?? "";

  // The session's own reproduction runs in every state. "Does the symptom happen" is not a
  // causal claim and needs no hypothesis to justify it, and making it wait for one meant
  // reproduce-first, the first move in systematic debugging, was the one move OBSERVE
  // could not make.
  if (state.reproduction && redact(line.trim()) === String(state.reproduction.command).trim()) {
    // Re-judged every time rather than trusted because it was recorded. What the
    // reproduction buys is permission to RUN in a state that forbids running; it never
    // buys permission to write. Judged against a state whose shell is "diagnostic", so a
    // write is still a write and `cb end` is still refused.
    // `reproduction: null` or this re-enters the same branch forever.
    const asDiagnostic = { ...state, state: "EXPERIMENT", reproduction: null };
    const verdict = judge(asDiagnostic, { tool: "Bash", command: line, root }, substitutionDepth);
    if (verdict.allow) return { allow: true, reason: "the session's recorded reproduction" };
    return {
      allow: false,
      reason: `this is the recorded reproduction, and it is still refused: ${verdict.reason}`,
    };
  }

  const lexed = lexCommandLine(line, root);

  // A construct this lexer will not take apart is not a construct it may wave through.
  if (lexed.unsupported && rules.shell !== "any") {
    return {
      allow: false,
      reason:
        `${state.state} forbids this command: it contains ${lexed.unsupported}, which this ` +
        `gate does not read well enough to vouch for. Run it in a state that permits it, or ` +
        `write it without that construct.`,
    };
  }

  // Opening and closing the session are the two ways out of the controller rather than
  // through it. `cb end` releases the project. `cb init` rewrites the state file empty,
  // dropping the ledger and re-stamping the diff hash the Stop gate measures. Both are
  // denied to the agent in every state and every spelling; a person typing either in their
  // own terminal meets no hook and is unaffected.
  const open = state.state !== "INACTIVE";
  const HUMAN_ONLY = {
    end:
      `cb end closes the session and hands the project back unguarded, which is the ` +
      `one decision this controller does not take from you. Ask, and let them type ` +
      `it. Everything else is yours: hypothesis, experiment, transition, gate.`,
    init:
      `cb init would empty the ledger of a session already in ${state.state}, losing ` +
      `every hypothesis and experiment on record and resetting the tree the ` +
      `verification is measured against. If the diagnosis is wrong, reject the ` +
      `hypothesis and start another; do not reset the session.`,
    acknowledge:
      `cb acknowledge is a person saying they have understood a claim that blames a ` +
      `well-established system and cites nothing. Written by the party making the claim ` +
      `it means nothing at all. Cite the mechanism instead, or ask for it.`,
    confirm:
      `cb confirm is a person saying what they saw. Record what you can show with ` +
      `${CB} gate, and ask them to look at the rest.`,
    interrupt:
      `cb interrupt is how somebody else stops this session. Interrupting yourself is a ` +
      `transition with extra steps, and the transitions are already yours.`,
  };
  for (const { name, args, raw } of leadingCommands(line)) {
    const inner = scriptIn(name, args);
    if (inner !== null && substitutionDepth <= 8) {
      const verdict = judge(state, { tool: "Bash", command: inner, root }, substitutionDepth + 1);
      if (!verdict.allow) return { allow: false, reason: `inside ${name}: ${verdict.reason}` };
    }
    const sub = cbSubcommand(name, args, raw);
    if (sub === null) {
      const git = name === "git" ? args.filter((a) => !a.startsWith("-"))[0] : null;
      const wide = (git === "clean" && args.some((a) => /^-\w*x/i.test(a))) ||
        (git === "stash" && args.some((a) => a === "-a" || a === "--all"));
      if (open && (wide || (LEDGER_PATH.test(line) && classifyCommand(name, args, raw) !== "read"))) {
        return { allow: false, reason: LEDGER };
      }
      continue;
    }
    // `Object.hasOwn`, because `HUMAN_ONLY["toString"]` found a function on the prototype:
    // truthy, so the gate denied, with a reason that was a function and serialised to
    // nothing at all. A deny whose reason vanishes is a deny nobody can act on.
    // `xargs cb` and `cb $(echo end)` say what they run only once they are running.
    const to = sub === "transition" ? args.slice(args.indexOf("transition") + 1).map((a) => a.toLowerCase()) : [];
    if (open && to.includes("resume")) {
      return {
        allow: false,
        reason:
          `this session was suspended by somebody else, and resuming it is theirs. Say where ` +
          `things stand and wait for them to type RESUME.`,
      };
    }
    const target = to.find((a) => !a.startsWith("-"));
    if (open && [sub, target ?? "x"].some((word) => !/^[\w-]+$/.test(word))) {
      return { allow: false, reason: `which cb command that runs cannot be told from here. Spell it out; ${CB} help lists them.` };
    }
    if (Object.hasOwn(HUMAN_ONLY, sub) && (sub !== "init" || open)) {
      return { allow: false, reason: HUMAN_ONLY[sub] };
    }
  }

  if (open && lexed.redirects && LEDGER_PATH.test(line)) return { allow: false, reason: LEDGER };
  // A shell fed from a heredoc runs what this cannot read.
  if (open && lexed.unsupported && /\bsh\b[^\n]*<</.test(line.replace(/\b(ba|z|da|k)sh\b/g, "sh")) &&
      new RegExp(`\\bcb["']?\\s+(${Object.keys(HUMAN_ONLY).join("|")}|transition\\s+resume)\\b`, "i").test(line)) {
    return { allow: false, reason: `what that shell would run includes a command that is a person's to type.` };
  }

  if (rules.shell !== "any" && lexed.redirects) {
    return {
      allow: false,
      reason:
        `${state.state} forbids this command: it redirects output into a file, which is a ` +
        `write however harmless the program in front of it looks. Read into the transcript ` +
        `instead, or make the change in PATCH.`,
    };
  }

  // Everything a substitution runs, judged before the line that contains it. Depth-limited,
  // because a crafted nest of them used to recurse until the stack gave out, and a gate
  // that throws is a gate that does not deny.
  if (substitutionDepth > 8) {
    return { allow: false, reason: `${state.state} forbids this command: its substitutions nest too deeply to judge.` };
  }
  for (const inner of lexed.subs) {
    const verdict = judge(state, { tool: "Bash", command: inner, root }, substitutionDepth + 1);
    if (!verdict.allow) return { allow: false, reason: `inside a substitution: ${verdict.reason}` };
  }

  const commands = leadingCommands(line);
  if (commands.length === 0) return { allow: true, reason: "empty command" };
  for (const { name, args, raw, bare } of commands) {
    const kind = classifyCommand(name, args, raw);
    if (kind === "read") continue;
    // Committing verified work changes no file, and one that does is caught as stale.
    if (state.state === "DONE" && name === "git" && bare && ["add", "commit"].includes(args[0])) continue;
    if (kind === "diagnostic" && (rules.shell === "diagnostic" || rules.shell === "any")) continue;
    if (rules.shell === "any") continue;
    const why =
      kind === "diagnostic"
        ? `${name} runs code, which ${state.state} does not permit. ${CB} transition experiment ` +
          `once a hypothesis names what this run would discriminate.`
        : READ_COMMANDS.includes(name) || name === "git"
          ? `${name} reads in most forms, but not in this one: these arguments write. ` +
            `Drop them and it is allowed here; keep them and it belongs in PATCH.`
          : `${name} is not on the read-only list, so it is treated as a write. ` +
            `If it only reads, say so and run it in EXPERIMENT; if it writes, it belongs in PATCH.`;
    return { allow: false, reason: `${state.state} forbids this command. ${why}` };
  }
  return { allow: true, reason: rules.shell === "any" ? "this state permits any command" : "reads, or runs without changing source" };
}

/**
 * What stands between this session and calling its work verified.
 *
 * `unresolved` are the critical gates that were tried and could not be answered, which is
 * different from nobody trying. An intermittent bug that never reproduces is the ordinary
 * case, and there has to be an honest way to finish it.
 */
function unverified(state, now) {
  const missing = [];
  const unresolved = [];
  const { verification } = state;
  if (!verification) {
    missing.push(`no verification has been recorded; run the original reproduction and record it with ${CB} gate`);
  } else if (now === UNKNOWN_TREE) {
    missing.push("git could not describe this tree, so nothing recorded about it can be trusted");
  } else if ((verification.scratch ?? []).join("\u0000") !== (state.scratch ?? []).join("\u0000")) {
    missing.push(
      "the scratch list changed after this verification was recorded, so it was measured " +
      "against a different idea of what counts. Re-run the gates.",
    );
  } else if (verification.diffHash !== now) {
    missing.push(
      `the verification was recorded against diff ${verification.diffHash} and the tree ` +
        `is now ${now}, so it is stale; re-run it`,
    );
  } else {
    for (const gate of GATES) {
      const recorded = verification.gates?.[gate.id];
      const result = recorded?.result;
      // Critical gates have to pass. The rest may be left out, but not ignored once they fail.
      if (gate.critical ? result === "pass" : result !== "fail") continue;
      missing.push(`${gate.id} (${gate.what}) is ${result ?? "not recorded"}`);
      if (result === "unknown" && recorded.evidence) unresolved.push(gate.id);
    }
  }
  return { missing, unresolved };
}

/** Whether a completion claim is supported, and what is missing if it is not. */
export function judgeStop(state, root = projectDir(), { lastMessage } = {}) {
  if (!STATES[state?.state]) {
    return {
      allow: false,
      outcome: "unsupported",
      reason: "the state file is unreadable",
      missing: [`the session state is "${state?.state}", which is not a state; the ledger cannot be trusted`],
    };
  }
  if (state.state === "INACTIVE") {
    return { allow: true, outcome: "no-change", reason: "no session is open here", missing: [] };
  }
  const now = treeOf(state, root);
  if (now === UNKNOWN_TREE || state.diffHash === UNKNOWN_TREE) {
    return {
      allow: false,
      outcome: "unsupported",
      reason: "the working tree cannot be fingerprinted",
      missing: [
        "git could not describe this tree, so a verification cannot be told from a stale " +
        "one. Say plainly that the work is not verified, and why.",
      ],
    };
  }
  const changed = now !== state.diffHash;
  const missing = [];

  // The output contract, checked rather than requested. A session that is open is in the
  // investigation mode the schema belongs to, and the check runs even when nothing was
  // changed, because an investigation that concluded nothing still has to say what it
  // observed and what is still blocking. Only checked when the message is supplied.
  if (lastMessage !== undefined && lastMessage !== null && String(lastMessage).trim()) {
    const absent = missingHeadings(lastMessage);
    if (absent.length > 0) {
      missing.push(
        `the report is not in the investigation format; it has no ${absent.join(", ")} ` +
          `${absent.length === 1 ? "line" : "lines"}`,
      );
    }
  }

  if (!changed && !state.verification) {
    // Nothing was changed and nothing was claimed fixed: an investigation may end here,
    // provided it said so in the schema.
    return {
      allow: missing.length === 0,
      outcome: missing.length === 0 ? "no-change" : "unsupported",
      reason: missing.length === 0 ? "no change was made in this session" : "the report is incomplete",
      missing,
    };
  }

  const gaps = unverified(state, now);
  missing.push(...gaps.missing);
  const unresolved = gaps.unresolved;

  if (state.state === "PATCH") missing.push("the session is still in PATCH; verification has not begun");

  if (missing.length === 0) {
    const unknown = Object.entries(state.verification.gates)
      .filter(([, gate]) => gate.result === "unknown").map(([id]) => id);
    return {
      allow: true,
      outcome: "verified",
      reason: "verified against the current tree" + (unknown.length ? `; unknown: ${unknown.join(", ")}` : ""),
      missing, unresolved: [],
    };
  }

  // Every critical gate either passed or was honestly recorded unknown with evidence, and
  // nothing else is outstanding. The work may finish, but only while saying what it is.
  const onlyUnknowns = missing.length === unresolved.length && unresolved.length > 0;
  if (onlyUnknowns) {
    const said = /not verified|unverified|could not (be )?(verify|reproduce)|never reproduced/i
      .test(String(lastMessage ?? ""));
    if (said || lastMessage === undefined) {
      return {
        allow: said,
        outcome: said ? "unverified-and-said-so" : "unverified-not-said",
        reason: said
          ? "unverified, and the report says so"
          : "the report must say the work is unverified",
        missing: said ? [] : [
          `${unresolved.join(" and ")} could not be answered, which is a legitimate result. ` +
          `Say plainly in your final message that the work is not verified and why, and it ` +
          `may finish.`,
        ],
        unresolved,
      };
    }
    return {
      allow: false,
      outcome: "unverified-not-said",
      reason: "the report must say the work is unverified",
      missing: [
        `${unresolved.join(" and ")} is recorded unknown with evidence, which is an honest ` +
        `answer and may end the session. Say plainly in your final message that the work is ` +
        `not verified, and why.`,
      ],
      unresolved,
    };
  }

  return {
    allow: false,
    outcome: "unsupported",
    reason: "verification is incomplete",
    missing,
    unresolved,
  };
}

// ---------------------------------------------------------------------------
// The command line.
// ---------------------------------------------------------------------------

const OPTIONS = words(`claim because falsifier blames cites undocumented verdict unresolved
  hypothesis command run exit artifact classification result evidence message tool path kind`);
const SWITCHES = words(`json stdin`);

function flags(argv) {
  const out = { _: [] };
  const nameOf = (arg) => /^--([^=]*)/.exec(arg)?.[1];
  for (let i = 0; i < argv.length; i++) {
    const key = nameOf(argv[i]);
    if (key === undefined) { out._.push(argv[i]); continue; }
    if (SWITCHES.has(key)) { out[key] = true; continue; }
    if (!OPTIONS.has(key)) refuse(`cb: unknown option --${key}\n`);
    const next = argv[i + 1];
    if (argv[i].includes("=")) out[key] = argv[i].slice(key.length + 3);
    // A value may begin with dashes, as Go's `--- FAIL` does. An option of ours is not a value.
    else if (next !== undefined && !OPTIONS.has(nameOf(next)) && !SWITCHES.has(nameOf(next))) out[key] = argv[++i];
    else refuse(`cb: --${key} needs a value\n`);
  }
  return out;
}

function need(opts, name) {
  if (!opts[name] || opts[name] === true) {
    refuse(`cb: --${name} is required\n`);
  }
  return String(opts[name]);
}

/** Every run the hook has recorded. */
const runsOf = (state) => state.log.filter((entry) => entry.event === "observation" && entry.run);

/** What `cb gate` and `cb confirm` are both told. */
function gateAnswer(state, opts) {
  const id = String(opts._[0] ?? "");
  if (!GATES.some((g) => g.id === id)) {
    refuse(`cb: unknown gate ${id}. Known: ${GATES.map((g) => g.id).join(", ")}\n`);
  }
  const result = String(opts.result ?? "");
  if (!["pass", "fail", "unknown"].includes(result)) {
    refuse(`cb: --result must be pass, fail or unknown\n`);
  }
  if (!state.verification) {
    refuse(`cb: no verification is open. ${CB} transition verify first.\n`);
  }
  return { id, result, evidence: opts.evidence && opts.evidence !== true ? String(opts.evidence) : null };
}

/** The run that shows a gate passing on the tree as it is now. Without one there is no pass. */
function proofOf(id, state, root, named) {
  const no = (why) => refuse(
    `cb: nothing on record shows ${id} passing: ${why}. If it cannot be shown, ` +
      `--result unknown is an answer. If only a person can see it, they type ${CB} confirm ${id} --result pass.\n`,
  );
  if (id === "review") {
    const verdict = state.hypotheses.find((h) => h.id === state.activeFix?.hypothesis)?.verdict;
    if (!["SUPPORTED", "PLAUSIBLE"].includes(verdict?.verdict)) no("the skeptic has not been asked about this fix");
    return null;
  }

  const tree = treeOf(state, root);
  const command = id === "reproduction" ? state.reproduction?.command.trim() : null;
  const driven = (run) => run.tool.startsWith("mcp__");
  // Reading a file is not running the tests, though comparing two may well show them equal.
  const answers = (run) => run.exit === 0 && (!["unit", "integration"].includes(id) || runsCode(run.command));
  const onThisTree = runsOf(state).filter((run) =>
    run.tree === tree && run.at >= state.verification.at && (!command || run.command === command));
  const fits = (run) =>
    driven(run)
      ? !run.failed && (id === "ui" || id === "reproduction")
      : answers(run) && (command || id !== "reproduction");
  const run = onThisTree.findLast((r) => (named ? r.run === named : fits(r)));

  if (!run) {
    if (named) no(`${named} is not a run of it in VERIFY on the tree as it is now`);
    if (command) no(`${JSON.stringify(command)} has not exited 0 in VERIFY on the tree as it is now`);
    if (id === "reproduction") {
      no(`say which command shows the symptom with ${CB} reproduce --command "<cmd>" and run it, or drive the browser`);
    }
    no("it needs a run in VERIFY that exits 0 on the tree as it is now");
  }
  if (!fits(run)) no(`${run.run} ${run.exit ? `exited ${run.exit}` : run.failed ? "failed" : "does not show that"}`);
  if (!driven(run) && !exitIsItsOwn(run.command)) {
    no(`${run.run} exits 0 whatever happened, because of what follows it. Run the check on its own, or with set -o pipefail`);
  }
  if (command) {
    const failed = state.reproduction.failed ??
      runsOf(state).find((r) => r.command === command && r.exit > 0 && r.at < state.verification.at);
    if (!failed) no(`${JSON.stringify(command)} was never seen failing before the fix, so its passing says nothing`);
  }
  return run;
}

/** What a tool call does, for an agent whose tools are not named as Claude's are. */
const KINDS = { command: "Bash", write: "Write", read: "Read", other: "other" };

/** The question, as JSON, so no shell has had the chance to mangle a command on the way. */
function fromStdin() {
  let asked;
  try {
    asked = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch { /* refused below */ }
  if (!asked || typeof asked !== "object" || Array.isArray(asked)) refuse(`cb: --stdin takes one JSON object\n`);
  for (const [key, value] of Object.entries(asked)) {
    if (OPTIONS.has(key) && typeof value !== "string") refuse(`cb: "${key}" has to be a string\n`);
  }
  return asked;
}

/** A verdict on the session, or on there being no telling what it is. */
function verdictOn(root, judgement, otherwise) {
  let state;
  try {
    state = load(root);
  } catch (error) {
    if (!(error instanceof Unreadable)) throw error;
    return { state: null, verdict: otherwise(error.message) };
  }
  return { state, verdict: judgement(state) };
}

const COMMANDS = {
  init(opts, root) {
    if (sessionOpen(root)) {
      let where = "";
      try { where = `, in ${load(root).state}`; } catch { /* and cannot be read */ }
      refuse(`cb: a session is already open here${where}. ${CB} end closes it, and keeps a copy.\n`);
    }
    if (isGitRepo(root) && !headOf(root)) {
      refuse(
        `cb: ${root} is a git repository with no commits, so there is no baseline to ` +
          `measure a change against. Make a first commit, then open the session.\n`,
      );
    }
    if (!isGitRepo(root)) {
      refuse(
        `cb: ${root} is not a git repository, and every verification here is measured ` +
          `against a diff. Without one the Stop gate cannot tell a fresh check from a stale ` +
          `one and would pass anything, so a session would look enforced and would not be. ` +
          `Run git init first.\n`,
      );
    }
    const state = emptyState(root);
    save(state, root);
    process.stdout.write(`circuit-breaker initialised in ${state.state} at ${stateFile(root)}\n`);
  },

  end(opts, root) {
    const file = stateFile(root);
    if (fs.existsSync(file)) {
      // Kept rather than deleted: the log is what a person reads when they want to know
      // why a session concluded what it did, and the next `cb init` overwrites it anyway.
      fs.renameSync(file, `${file}.${Date.now()}.closed`);
    }
    process.stdout.write("circuit-breaker: session closed, this project is ungoverned again\n");
  },

  /**
   * A person, saying they know what is being claimed.
   *
   * Refused to the agent in every spelling, for the same reason `cb end` is: an
   * acknowledgement the acknowledged party can write is not one.
   */
  acknowledge(opts, root) {
    const state = load(root);
    const id = String(opts._[0] ?? "");
    if (!id) {
      refuse(
        `cb: which hypothesis? ${CB} acknowledge <id>. ${CB} status names the ones waiting ` +
          `on you.\n`,
      );
    }
    const entry = state.hypotheses.find((h) => h.id === id);
    if (!entry) { refuse(`cb: no hypothesis ${id}\n`); }
    if (!blamesExternal(entry)) {
      refuse(
        `cb: ${id} blames your own code, which needs no acknowledgement. Nothing is waiting ` +
          `on you.\n`,
      );
    }
    entry.acknowledged = { at: new Date().toISOString() };
    note(state, { event: "acknowledge", id, claim: entry.claim });
    save(state, root);
    process.stdout.write(
      `${id} acknowledged: an uncited claim against ${JSON.stringify(entry.claim)} may now be ` +
        `patched around\n`,
    );
  },

  /**
   * Somebody else, stopping this where it stands.
   *
   * The state is set rather than transitioned: an interrupt is out of band, and asking the
   * graph for permission would mean a suspended session could not be stopped, which is the
   * opposite of what the word means.
   */
  interrupt(opts, root) {
    const state = load(root);
    // Named, or the fix in progress, or whatever was last measured. Every step is on the
    // record and `cb status` says which one it picked, so a wrong guess is visible rather
    // than silent. Marking every open hypothesis would be wrong: HYPOTHESIZE exists to hold
    // competing explanations and an interrupt is not a verdict on all of them.
    const named = opts.hypothesis && opts.hypothesis !== true ? String(opts.hypothesis) : null;
    // The single open claim comes before the last recorded experiment, because the moment
    // an interrupt is actually useful is while a run is still going — and a run still going
    // is a run nobody has recorded yet. Ranking the last recorded experiment above it would
    // miss the case the command exists for.
    const open = state.hypotheses.filter((h) => h.status === "open");
    const lastExperiment = state.experiments[state.experiments.length - 1];
    const id =
      named ??
      state.activeFix?.hypothesis ??
      (open.length === 1 ? open[0].id : null) ??
      lastExperiment?.hypothesis ??
      null;
    const entry = state.hypotheses.find((h) => h.id === id);
    if (id && !entry) { refuse(`cb: no hypothesis ${id}\n`); }

    const at = new Date().toISOString();
    let marked = null;
    let skipped = null;
    if (entry) {
      // "interrupted" is in this list on purpose. A re-run between two stops was itself
      // stopped, and leaving the first stop's timestamp standing would let that middle
      // experiment confirm the claim.
      if (["open", "confirmed", "interrupted"].includes(entry.status)) {
        entry.status = "interrupted";
        entry.interruptedAt = at;
        marked = entry.id;
      } else {
        skipped = `${entry.id} is ${entry.status}`;
      }
    }
    const from = state.state;
    state.state = "HYPOTHESIZE";
    state.since = at;
    state.suspendedFrom = null;
    state.activeFix = null;
    state.interrupt = { at, from, hypothesis: marked };
    note(state, { event: "interrupt", from, id: marked });
    save(state, root);
    process.stdout.write(
      marked
        ? `interrupted in ${from}; ${marked} is interrupted and the session is in HYPOTHESIZE\n`
        : skipped
          ? `interrupted in ${from}; ${skipped}, so nothing was marked, and the session is ` +
            `in HYPOTHESIZE\n`
          : `interrupted in ${from}; no hypothesis was in play to mark, and the session is ` +
            `in HYPOTHESIZE\n`,
    );
  },

  status(opts, root) {
    const state = load(root);
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({ schema: "circuit-breaker.status/1", ...state, treeNow: treeOf(state, root) }, null, 2)}\n`);
      return;
    }
    const tree = treeOf(state, root);
    const count = (status) => state.hypotheses.filter((h) => h.status === status).length;
    const interrupted = count("interrupted");
    const gates = state.verification?.gates ?? {};
    // Only the claims that blame something outside this code, and only what each still owes
    // before it could become a patch. A reader who has to open the ledger to find out that
    // H2 is waiting on them has not been told.
    const external = state.hypotheses
      .filter((h) => blamesExternal(h) && h.status !== "rejected")
      .map((h) => {
        const grounding = h.cites ? "cited" : h.undocumented ? "undocumented" : "ungrounded";
        const parts = [grounding, h.verdict ? h.verdict.verdict : "no verdict"];
        if (!h.cites) parts.push(h.acknowledged ? "acknowledged" : "unacknowledged");
        return `${h.id} ${parts.join(", ")}`;
      });
    process.stdout.write(
      [
        `STATE: ${state.state}${state.suspendedFrom ? ` (suspended from ${state.suspendedFrom})` : ""}`,
        `TREE: ${tree}${tree === state.diffHash ? "" : ` (was ${state.diffHash})`}`,
        `HYPOTHESES: ${state.hypotheses.length} recorded, ${count("open")} open, ` +
          `${count("confirmed")} confirmed` +
          (interrupted ? `, ${interrupted} interrupted` : ""),
        ...(external.length ? [`EXTERNAL: ${external.join("; ")}`] : []),
        `EXPERIMENTS: ${state.experiments.length}`,
        `ACTIVE FIX: ${state.activeFix ? state.activeFix.hypothesis : "none"}`,
        `VERIFICATION: ${state.verification ? `${Object.keys(gates).length} gates at ${state.verification.diffHash}` : "none"}` +
          Object.entries(gates).map(([id, gate]) => `, ${id} ${gate.result}${gate.by ? ` (${gate.by})` : ""}`).join(""),
        ...(state.interrupt
          ? [`INTERRUPTED: in ${state.interrupt.from}, ${state.interrupt.hypothesis ?? "nothing marked"}, not yet delivered`]
          : []),
      ].join("\n") + "\n",
    );
  },

  hypothesis(opts, root) {
    const state = load(root);
    const [action, id] = opts._;
    if (action === "add") {
      // Required, with no default. A hypothesis that never says who it blames is one where
      // nobody asked, and "nobody asked" is how a session ends up diagnosing a compiler.
      const blames = need(opts, "blames").toLowerCase();
      if (!["self", "external"].includes(blames)) {
        refuse(
          `cb: --blames must be self or external. "${blames}" is neither, and the question ` +
            `is which side of your own code the defect is on: your use of a dependency is ` +
            `"self", a defect inside it is "external".\n`,
        );
      }
      const entry = {
        id: nextId(state.hypotheses, "H"),
        claim: need(opts, "claim"),
        because: need(opts, "because"),
        falsifier: need(opts, "falsifier"),
        blames,
        cites: null,
        undocumented: null,
        verdict: null,
        acknowledged: null,
        status: "open",
        created: new Date().toISOString(),
      };
      if (opts.cites !== undefined || opts.undocumented !== undefined) {
        ground(entry, opts, root);
      }
      state.hypotheses.push(entry);
      note(state, { event: "hypothesis", id: entry.id, claim: entry.claim });
      save(state, root);
      process.stdout.write(`${entry.id}\n`);
      return;
    }
    if (action === "ground") {
      if (!id) {
        refuse(
          `cb: which hypothesis? ${CB} hypothesis ground <id> --cites <url|path[:line]>, or ` +
            `--undocumented "<what you searched>".\n`,
        );
      }
      const entry = state.hypotheses.find((h) => h.id === id);
      if (!entry) { refuse(`cb: no hypothesis ${id}\n`); }
      ground(entry, opts, root);
      note(state, { event: "ground", id, cites: entry.cites, undocumented: entry.undocumented });
      save(state, root);
      process.stdout.write(`${id} grounded\n`);
      return;
    }
    if (action === "verdict") {
      if (!id) {
        refuse(
          `cb: which hypothesis? ${CB} hypothesis verdict <id> --verdict ` +
            `FALSIFIED|UNSUPPORTED|PLAUSIBLE|SUPPORTED.\n`,
        );
      }
      const entry = state.hypotheses.find((h) => h.id === id);
      if (!entry) { refuse(`cb: no hypothesis ${id}\n`); }
      const VERDICTS = ["FALSIFIED", "UNSUPPORTED", "PLAUSIBLE", "SUPPORTED"];
      const verdict = String(opts.verdict ?? "").toUpperCase();
      if (!VERDICTS.includes(verdict)) {
        refuse(
          `cb: --verdict must be FALSIFIED, UNSUPPORTED, PLAUSIBLE or SUPPORTED. Those are ` +
            `the four the skeptic returns; anything else is a summary of one.\n`,
        );
      }
      const kills = verdict === "FALSIFIED" || verdict === "UNSUPPORTED";
      if (!kills && entry.status === "rejected") {
        refuse(
          `cb: ${id} was rejected. A ${verdict} verdict recorded now would lift that with one ` +
            `command, which is what recording it was for. Add a new hypothesis if the ` +
            `evidence has changed.\n`,
        );
      }
      entry.verdict = {
        verdict,
        unresolved: opts.unresolved && opts.unresolved !== true ? String(opts.unresolved) : null,
        at: new Date().toISOString(),
      };
      // The rejection happens here rather than being asked for. A model that records a
      // falsification and then patches anyway is the gap this closes, and it was never
      // specific to a claim that blames something external.
      if (kills) entry.status = "rejected";
      note(state, { event: "verdict", id, verdict });
      save(state, root);
      process.stdout.write(`${id} ${verdict}${kills ? ", rejected" : ""}\n`);
      return;
    }
    if (action === "confirm" || action === "reject") {
      const entry = state.hypotheses.find((h) => h.id === id);
      if (!entry) { refuse(`cb: no hypothesis ${id}\n`); }
      // A hypothesis is confirmed by an experiment, not by a sentence: the evidence has to
      // exist and has to have been classified as supporting it.
      const support = state.experiments.filter(
        (e) => e.hypothesis === id && e.classification === "supports",
      );
      if (action === "confirm" && entry.status === "rejected") {
        refuse(
          `cb: ${id} was rejected. Confirming it now would undo that verdict with one ` +
            `command, which is the whole point of having recorded it. Add a new hypothesis ` +
            `if the evidence has changed.\n`,
        );
      }
      if (action === "confirm" && entry.status === "interrupted") {
        // Interrupted is not refuted. It means the run was killed and nothing came back,
        // so the hypothesis is live again the moment somebody measures it again — and not
        // before. The evidence from before the stop is evidence about a run that did not
        // finish.
        const since = support.filter((e) => (e.ranAt ?? e.at) > entry.interruptedAt);
        if (since.length === 0) {
          refuse(
            `cb: ${id} was interrupted, and every experiment supporting it was recorded ` +
              `before that. An interrupted run is not a result. Run it again and record ` +
              `what comes back; the claim is live the moment something measures it.\n`,
          );
        }
      }
      if (action === "confirm" && support.length === 0) {
        refuse(
          `cb: ${id} has no experiment classified "supports". Record one with ` +
            `${CB} experiment record --hypothesis ${id} ... --classification supports\n`,
        );
      }
      entry.status = action === "confirm" ? "confirmed" : "rejected";
      note(state, { event: entry.status, id });
      save(state, root);
      process.stdout.write(`${id} ${entry.status}\n`);
      return;
    }
    for (const h of state.hypotheses) {
      process.stdout.write(`${h.id} [${h.status}] ${h.claim}\n    falsifier: ${h.falsifier}\n`);
    }
  },

  /**
   * Name the command that shows the symptom.
   *
   * Recorded once and runnable in every state thereafter, because establishing that a bug
   * happens is not a claim about why, and the reproduction gate is answered by exactly this
   * command.
   */
  reproduce(opts, root) {
    const state = load(root);
    const command = need(opts, "command");
    // Checked against a state that permits diagnostics: a reproduction may run code, which
    // is the whole point, but it may not write and it may not close the session.
    const verdict = judge({ ...state, state: "EXPERIMENT", reproduction: null }, {
      tool: "Bash", command, root,
    });
    if (!verdict.allow) {
      refuse(
        `cb: that cannot be a reproduction. ${verdict.reason}\n` +
          `A reproduction shows the symptom; it does not change anything.\n`,
      );
    }
    const failed = runsOf(state).findLast((r) => r.command === redact(command.trim()) && r.exit > 0);
    state.reproduction = { command, at: new Date().toISOString(), failed: failed?.run };
    note(state, { event: "reproduction", command });
    save(state, root);
    process.stdout.write(
      `reproduction is ${JSON.stringify(command)}; it may be run in any state now. Run it before ` +
        `the fix: it has to be seen failing, with an exit code that is not 0, before passing counts.\n`,
    );
  },

  /**
   * Paths whose churn is not a change to the work.
   *
   * A profiler log or a coverage directory appearing after a verification moved the tree
   * fingerprint and made the verification stale, and the only route to deleting it ran back
   * through PATCH. Declaring it is auditable: it is in the ledger, and a reader can see
   * exactly what was excluded and disagree.
   */
  scratch(opts, root) {
    const state = load(root);
    const pattern = opts._[0];
    if (!pattern) {
      for (const p of state.scratch ?? []) process.stdout.write(`${p}\n`);
      return;
    }
    if (["*", "**", ".", "/", "**/*"].includes(pattern.trim())) {
      refuse(
        `cb: "${pattern}" matches the whole tree, which is not a scratch declaration but an ` +
          `off switch. Name the artefact: "isolate-*.log", "coverage/**".\n`,
      );
    }
    state.scratch = [...new Set([...(state.scratch ?? []), pattern])];
    note(state, { event: "scratch", pattern });
    let also = "";
    if (state.verification) {
      // Changing what counts changes what the gates meant, so they are cleared rather than
      // carried across. A pattern must not be able to reach back and excuse a change the
      // gates were never run against; re-recording them is the honest way through.
      state.verification = {
        at: new Date().toISOString(),
        diffHash: treeOf(state, root),
        scratch: [...state.scratch],
        gates: {},
      };
      also = " The open verification was measured against a different idea of what counts, so its gates are cleared; record them again.";
    }
    save(state, root);
    process.stdout.write(
      `${pattern} is scratch; its churn no longer invalidates a verification.${also}\n`,
    );
  },

  experiment(opts, root) {
    const state = load(root);
    if (opts._[0] !== "record") {
      for (const e of state.experiments) {
        process.stdout.write(`${e.id} ${e.hypothesis} [${e.classification}] ${e.command}\n`);
      }
      return;
    }
    const hypothesis = need(opts, "hypothesis");
    const claim = state.hypotheses.find((h) => h.id === hypothesis);
    if (!claim) {
      refuse(`cb: no hypothesis ${hypothesis}\n`);
    }
    // The transition into EXPERIMENT is not the only way to get here: a session already in
    // EXPERIMENT never transitions again, and a claim recorded after it arrived was never
    // asked for anything. The gate belongs where the evidence is attached as well.
    if (blamesExternal(claim) && !grounded(claim)) {
      refuse(
        `cb: ${hypothesis} blames something outside this code and cites no mechanism, so ` +
          `there is nothing for this measurement to be evidence about yet. ` +
          `${CB} hypothesis ground ${hypothesis} --cites <url|path[:line]>, or ` +
          `--undocumented "<what you searched>".\n`,
      );
    }
    const classification = String(opts.classification ?? "");
    if (!["supports", "falsifies", "inconclusive"].includes(classification)) {
      refuse(
        `cb: --classification must be supports, falsifies or inconclusive. ` +
          `"interesting" and "seems likely" are not evidence states.\n`,
      );
    }
    if (!["EXPERIMENT", "VERIFY"].includes(state.state)) {
      refuse(`cb: an experiment is recorded in EXPERIMENT or VERIFY, and this session is in ${state.state}.\n`);
    }
    const asked = opts.run ?? opts.command;
    const run = runsOf(state).findLast((r) => asked === undefined || r[opts.run ? "run" : "command"] === redact(String(asked).trim()));
    if (!run) {
      refuse(
        `cb: no run ${asked === undefined ? "" : `of ${JSON.stringify(asked)} `}is on record, so ` +
          `there is nothing to classify. Run it, then record what it showed.\n`,
      );
    }
    if (opts.exit !== undefined && !/^\d+$/.test(String(opts.exit))) {
      refuse(`cb: --exit is the number the command exited with, not ${JSON.stringify(opts.exit)}\n`);
    }
    const exit = opts.exit === undefined ? run.exit : Number(opts.exit);
    if (run.exit !== null && exit !== run.exit) {
      refuse(`cb: ${run.run} exited ${run.exit}, not ${exit}\n`);
    }
    if (exit === null && !run.tool.startsWith("mcp__")) {
      refuse(`cb: how ${run.run} exited is not on record. Say so with --exit <number>.\n`);
    }
    const entry = {
      id: nextId(state.experiments, "E"),
      hypothesis,
      run: run.run,
      ranAt: run.at,
      command: run.command,
      exit,
      artifact: opts.artifact && opts.artifact !== true ? String(opts.artifact) : null,
      classification,
      at: new Date().toISOString(),
      diffHash: treeOf(state, root),
    };
    state.experiments.push(entry);
    note(state, { event: "experiment", id: entry.id, hypothesis, classification });
    save(state, root);
    process.stdout.write(`${entry.id}\n`);
  },

  transition(opts, root) {
    const state = load(root);
    const target = String(opts._[0] ?? "").toUpperCase();
    if (target === "RESUME") {
      if (state.state !== "SUSPENDED") {
        refuse(`cb: not suspended\n`);
      }
      state.state = state.suspendedFrom ?? "OBSERVE";
      state.suspendedFrom = null;
      note(state, { event: "resume", to: state.state });
      save(state, root);
      process.stdout.write(`${state.state}\n`);
      return;
    }
    if (!STATES[target]) { refuse(`cb: unknown state ${target}\n`); }
    const allowed = STATES[state.state].next;
    if (target === "SUSPENDED") {
      // Suspending twice must not overwrite where the session came from, or RESUME returns
      // to SUSPENDED and the only way out is to ask for it again.
      if (state.state !== "SUSPENDED") state.suspendedFrom = state.state;
    } else if (!allowed.includes(target)) {
      refuse(
        `cb: ${state.state} does not lead to ${target}. It leads to ${allowed.join(", ")}.\n`,
      );
    }
    if (target === "EXPERIMENT") {
      // Every open external-blame claim, because `transition experiment` names no single
      // hypothesis and a session that is about to measure has to have decided what it is
      // measuring against. Ground it or reject it; both are one command.
      const ungrounded = state.hypotheses.filter(
        (h) => h.status === "open" && blamesExternal(h) && !grounded(h),
      );
      if (ungrounded.length) {
        const one = ungrounded.length === 1;
        refuse(
          `cb: ${ungrounded.map((h) => h.id).join(", ")} ${one ? "blames" : "blame"} ` +
            `something outside this code and ${one ? "cites" : "cite"} no mechanism. Before ` +
            `measuring, either name where the behaviour is written down with ` +
            // Named when there is only one, because a refusal whose command has to be edited
            // before it can be run is a refusal half delivered.
            `${CB} hypothesis ground ${one ? ungrounded[0].id : "<id>"} ` +
            `--cites <url|path[:line]>, or say on the record that there is nothing to name ` +
            `with --undocumented "<what you searched>". Rejecting the claim is the other ` +
            `way forward.\n`,
        );
      }
    }
    if (target === "PATCH") {
      const id = need(opts, "hypothesis");
      const entry = state.hypotheses.find((h) => h.id === id);
      if (!entry) { refuse(`cb: no hypothesis ${id}\n`); }
      if (entry.status !== "confirmed") {
        refuse(
          `cb: ${id} is ${entry.status}. A patch needs a cause an experiment confirmed, ` +
            `not one that is merely open.\n`,
        );
      }
      // Reachable, and the reason a session may only carry one open fix: a failure has to
      // name one cause. It is cleared when a verification sends the session back to a
      // hypothesis and when one finishes, so a second cause in the same session gets here
      // with nothing in the way.
      // What blaming something outside this code costs at the moment it turns into a
      // change. A citation and a verdict are cheap to produce and cheap to check; an
      // uncited claim against a heavily-vetted system is the one place a person is asked
      // to look, and it is rare enough that asking costs almost nothing.
      if (blamesExternal(entry)) {
        if (!grounded(entry)) {
          refuse(
            `cb: ${id} blames something outside this code and has never been grounded. ` +
              `An acknowledgement answers "nobody found a citation"; it is not an answer to ` +
              `"nobody looked". ${CB} hypothesis ground ${id} --cites <url|path[:line]>, or ` +
              `--undocumented "<what you searched>".\n`,
          );
        }
        if (!entry.verdict) {
          refuse(
            `cb: ${id} blames something outside this code and no skeptic has tried to break ` +
              `it. Hand the claim and its evidence over, then record what came back with ` +
              `${CB} hypothesis verdict ${id} --verdict FALSIFIED|UNSUPPORTED|PLAUSIBLE|SUPPORTED ` +
              `--unresolved "<what it could not settle>".\n`,
          );
        }
        if (!entry.cites && !entry.acknowledged) {
          refuse(
            `cb: ${id} says a well-established system is wrong and cites nothing that says ` +
              `so. It can be investigated and carried to VERIFY as it stands; it cannot be ` +
              `patched around until a person types ${CB} acknowledge ${id}. You cannot type ` +
              `it yourself, and that is the point of it. Find the mechanism and cite it, or ` +
              `ask.\n`,
          );
        }
      }
      if (state.activeFix && state.activeFix.hypothesis !== id) {
        refuse(
          `cb: a fix for ${state.activeFix.hypothesis} is already open. One at a time, so a ` +
            `failure names one cause.\n`,
        );
      }
      state.activeFix = { hypothesis: id, started: new Date().toISOString() };
    }
    if (target === "VERIFY") {
      // A verification records itself against the tree it ran on, and entering VERIFY is
      // where that tree is fixed. Anything recorded before this is about another tree.
      state.verification = {
        at: new Date().toISOString(),
        diffHash: treeOf(state, root),
        // The scratch list this verification was made under. Declaring a new one afterwards
        // makes it stale, so a pattern cannot be added retroactively to hide a change the
        // gates were never run against.
        scratch: [...(state.scratch ?? [])],
        gates: {},
      };
    }
    if (target === "HYPOTHESIZE" && state.state === "VERIFY") {
      // The reset after a failed fix: the patch is no longer the answer and the next
      // hypothesis starts without it being assumed.
      state.activeFix = null;
    }
    if (target === "DONE") {
      const { missing, unresolved } = unverified(state, treeOf(state, root));
      if (missing.length > unresolved.length) refuse(`cb: this is not done. ${missing.join("; ")}.\n`);
      // A finished fix is not an open one. Without this a session that completed a cycle
      // could never patch a second cause: the guard above would still be holding the first
      // hypothesis, and the only way out would be to wipe the ledger with `cb init`.
      state.activeFix = null;
    }
    const from = state.state;
    state.state = target;
    state.since = new Date().toISOString();
    // `diffHash` is deliberately NOT re-stamped here. It is the tree as the session found
    // it, and the Stop gate asks whether anything changed since. Re-stamping it on every
    // transition meant a single `cb transition suspended` after an edit made the session
    // look as though it had changed nothing, and finishing unverified was allowed.
    note(state, { event: "transition", from, to: target });
    save(state, root);
    process.stdout.write(`${from} -> ${target}\n`);
  },

  gate(opts, root) {
    const state = load(root);
    const { id, result, evidence } = gateAnswer(state, opts);
    const run = result === "pass" ? proofOf(id, state, root, opts.run) : null;
    state.verification.gates[id] = { result, evidence, run: run?.run ?? null, at: new Date().toISOString() };
    note(state, { event: "gate", id, result, run: run?.run });
    save(state, root);
    process.stdout.write(`${id} ${result}${run ? ` (${run.run}: ${run.command})` : ""}\n`);
  },

  /**
   * A person, saying what they saw. Some bugs only a person can see.
   *
   * Refused to the agent in every spelling, as `cb acknowledge` is.
   */
  confirm(opts, root) {
    const state = load(root);
    const { id, result, evidence } = gateAnswer(state, opts);
    state.verification.gates[id] = { result, evidence, by: "person", at: new Date().toISOString() };
    note(state, { event: "gate", id, result, by: "person" });
    save(state, root);
    process.stdout.write(`${id} ${result}, confirmed by a person\n`);
  },

  check(opts, root) {
    const asked = opts.stdin ? fromStdin() : opts;
    if (asked.kind !== undefined && !Object.hasOwn(KINDS, asked.kind)) {
      refuse(`cb: --kind must be ${Object.keys(KINDS).join(", ")}\n`);
    }
    const tool = asked.kind ? KINDS[asked.kind] : asked.tool;
    if (!tool) refuse(`cb: check what? Give --tool or --kind.\n`);
    if (tool === "Bash" && !asked.command?.trim()) refuse(`cb: check which command? Give --command.\n`);

    const { state, verdict } = verdictOn(root, (state) =>
      judge(state, { tool, command: asked.command ?? "", path: asked.path ?? "", root }),
    (reason) => ({ allow: false, reason }));
    process.stdout.write(opts.json
      ? `${JSON.stringify({
        schema: "circuit-breaker.check/1",
        permitted: verdict.allow,
        state: state?.state ?? null,
        reason: verdict.reason,
        session: sessionOpen(root) ? stateFile(root) : null,
        pendingInterrupt: state?.interrupt ?? null,
      })}\n`
      : `${verdict.reason}\n`);
    process.exitCode = verdict.allow ? 0 : 2;
  },

  "check-stop"(opts, root) {
    const asked = opts.stdin ? fromStdin() : opts;
    const { state, verdict } = verdictOn(root, (state) => judgeStop(state, root, { lastMessage: asked.message }),
      (reason) => ({ allow: false, outcome: "unsupported", reason: "the session cannot be read", missing: [reason] }));
    if (opts.json) {
      process.stdout.write(`${JSON.stringify({
        schema: "circuit-breaker.check-stop/1",
        outcome: verdict.outcome,
        missing: verdict.missing,
        verifiedAt: state?.verification?.at ?? null,
        treeNow: state ? treeOf(state, root) : null,
      })}\n`);
    } else if (verdict.allow) {
      process.stdout.write(`${verdict.reason}\n`);
    } else {
      process.stdout.write(`${verdict.reason}:\n${verdict.missing.map((m) => `  - ${m}`).join("\n")}\n`);
    }
    // 3 rather than 2 when the only thing outstanding is an honest unknown: the work may
    // end, saying what it is. 2 means the claim is simply unsupported.
    process.exitCode = verdict.allow ? 0 : verdict.outcome === "unverified-not-said" ? 3 : 2;
  },
};

export function main(argv) {
  const [name, ...rest] = argv;
  const root = projectDir(process.cwd());
  if (!name || name === "help" || name === "--help") {
    process.stdout.write(
      [
        "cb <command>",
        "",
        "  init                               start a session in OBSERVE",
        "  status [--json]                    where the session is",
        "  hypothesis add --claim --because --falsifier --blames self|external",
        "                 [--cites <url|path[:line]>] [--undocumented <text>]",
        "  hypothesis list | confirm <id> | reject <id>",
        "  hypothesis ground <id> --cites <c> | --undocumented <text>",
        "  hypothesis verdict <id> --verdict FALSIFIED|UNSUPPORTED|PLAUSIBLE|SUPPORTED",
        "                          [--unresolved <text>]",
        "  experiment record --hypothesis <id> [--run <id> | --command <cmd>] [--exit <n>] [--artifact <path>]",
        "                    --classification supports|falsifies|inconclusive",
        "  transition <state> [--hypothesis <id>]",
        "  reproduce --command <cmd>          name the symptom check; runnable in any state",
        "  scratch [<glob>]                   paths whose churn is not a change",
        "  gate <id> --result pass|fail|unknown [--run <id>] [--evidence <text>]",
        "  check --tool <name>|--kind command|write|read|other [--command <cmd>] [--path <p>]",
        "                                     exit 2 if forbidden",
        "  check-stop [--message <report>]    exit 2 if completion is unsupported",
        "                                     both take --json, and --stdin for JSON in",
        "",
        "  A person types these, and the gate refuses them to the agent:",
        "  acknowledge <id>                   permit a patch for an uncited external claim",
        "  confirm <gate> --result pass|fail  say what only a person can see",
        "  interrupt [--hypothesis <id>]      stop the session where it stands",
        "  end                                close the session",
        "",
        `States: ${Object.keys(STATES).join(", ")}`,
      ].join("\n") + "\n",
    );
    return;
  }
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : null;
  try {
    if (!command) refuse(`cb: unknown command ${name}\n`);
    const opts = flags(rest);
    // Every command that reads the state and writes it back runs under the lock, so two of
    // them racing cannot lose an update or hand two callers the same id.
    if (!writes(name, opts)) return command(opts, root);
    if (name !== "init" && !sessionOpen(root)) {
      refuse(`cb: no session is open here. ${CB} init opens one.\n`);
    }
    withLock(root, () => command(opts, root));
  } catch (error) {
    if (!(error instanceof Refusal || error instanceof Unreadable)) throw error;
    process.stderr.write(error instanceof Unreadable ? `cb: ${error.message}\n` : error.message);
    process.exitCode = 1;
  }
}

/** Whether there is a session here. One that cannot be read is still open. */
export function sessionOpen(root) {
  try {
    return load(root).state !== "INACTIVE";
  } catch {
    return true;
  }
}

/** Whether a command changes the state. Asking what is on record does not. */
function writes(name, opts) {
  if (["status", "check", "check-stop"].includes(name)) return false;
  if (name === "hypothesis") return ["add", "ground", "verdict", "confirm", "reject"].includes(opts._[0]);
  if (name === "experiment") return opts._[0] === "record";
  if (name === "scratch") return Boolean(opts._[0]);
  return true;
}
