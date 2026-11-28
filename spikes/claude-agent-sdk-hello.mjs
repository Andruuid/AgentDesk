// S-00 spike: run one scripted prompt through @anthropic-ai/claude-agent-sdk and
// write every raw SDK message to spikes/out/claude.jsonl. Throwaway code.
//
// Runs against the user-installed `claude` CLI (CLAUDE_CLI_PATH or ~/.local/bin/claude[.exe]).
// Phases: 1) main prompt (read + edit + shell), 2) resume by session id, 3) abort mid-stream.
// Every record is { t, phase, kind, ...}. kind "sdk" = raw SDK message (in `msg`),
// kind "spike" = something this script observed (permission callback, file state, errors).
import { query } from "@anthropic-ai/claude-agent-sdk";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, createWriteStream, existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "out");
mkdirSync(outDir, { recursive: true });
const log = createWriteStream(join(outDir, "claude.jsonl"), { flags: "w" });
let phase = "setup";
const rec = (kind, data) => log.write(JSON.stringify({ t: new Date().toISOString(), phase, kind, ...data }) + "\n");

// --- scratch repo outside the AgentDesk repo -------------------------------------------
const repo = mkdtempSync(join(tmpdir(), "agentdesk-s00-claude-"));
const notes = join(repo, "notes.txt");
writeFileSync(notes, "title: spike notes\nstatus: draft\nowner: nobody\n");
const git = (...a) => execFileSync("git", a, { cwd: repo, encoding: "utf8" });
git("init", "-q");
git("-c", "user.email=spike@example.invalid", "-c", "user.name=spike", "add", ".");
git("-c", "user.email=spike@example.invalid", "-c", "user.name=spike", "commit", "-qm", "init");
const edited = () => readFileSync(notes, "utf8").includes("status: reviewed");
rec("spike", { note: "scratch repo", repo });

const PROMPT =
  "In this repository: 1) read notes.txt, 2) change the line 'status: draft' to 'status: reviewed' " +
  "using your file edit tool, 3) run the shell command `git status --short` and " +
  "4) reply with one short sentence containing the command output.";

const exe =
  process.env.CLAUDE_CLI_PATH ??
  [join(homedir(), ".local", "bin", "claude.exe"), join(homedir(), ".local", "bin", "claude")].find(existsSync);
rec("spike", { note: "claude executable", exe });

const inside = (p) => typeof p === "string" && resolve(repo, p).toLowerCase().startsWith(repo.toLowerCase() + sep);

// canUseTool: log every permission request, record whether the edit already hit the disk,
// auto-approve inside the scratch repo, deny anything else.
const canUseTool = async (toolName, input, opts) => {
  const { signal, ...rest } = opts;
  const path = input.file_path ?? input.path ?? input.notebook_path;
  const allow = toolName === "Bash" || path === undefined || inside(path);
  rec("spike", { note: "canUseTool", toolName, input, options: rest, fileAlreadyEdited: edited(), decision: allow ? "allow" : "deny" });
  return allow
    ? { behavior: "allow", updatedInput: input }
    : { behavior: "deny", message: "outside scratch repo" };
};

const base = {
  cwd: repo,
  pathToClaudeCodeExecutable: exe,
  model: "haiku", // cheap
  includePartialMessages: true, // stream_event text deltas
  permissionMode: "default", // keep manual approvals flowing through canUseTool
  settingSources: [], // don't load user/project settings (their allow rules would hide prompts)
  canUseTool,
  maxTurns: 8,
  stderr: (d) => rec("spike", { note: "cli stderr", data: String(d).slice(0, 2000) }),
};

async function run(prompt, options) {
  let sessionId;
  const q = query({ prompt, options });
  try {
    for await (const msg of q) {
      rec("sdk", { msg, fileEdited: edited() });
      if (msg.session_id) sessionId = msg.session_id;
      if (options.onMsg) options.onMsg(msg, q);
    }
  } catch (err) {
    rec("spike", { note: "query threw", name: err?.name, message: String(err?.message ?? err), stack: err?.stack?.split("\n").slice(0, 5) });
  }
  return { sessionId, q };
}

// --- phase 1: main prompt -------------------------------------------------------------------
phase = "main";
let models;
const main = await run(PROMPT, {
  ...base,
  onMsg: async (msg, q) => {
    if (msg.type === "system" && msg.subtype === "init" && !models) {
      models = "pending";
      try {
        models = await q.supportedModels();
        rec("spike", { note: "supportedModels()", models });
      } catch (e) {
        rec("spike", { note: "supportedModels() failed", message: String(e?.message ?? e) });
      }
    }
  },
});
rec("spike", { note: "after main", sessionId: main.sessionId, fileEdited: edited(), gitStatus: git("status", "--short") });

// --- phase 2: resume by session id ----------------------------------------------------------
phase = "resume";
if (main.sessionId) {
  const r = await run("Which value does the status line in notes.txt have now? Answer with one word, no tools.", {
    ...base,
    resume: main.sessionId,
    maxTurns: 1,
  });
  rec("spike", { note: "after resume", sessionId: r.sessionId, sameId: r.sessionId === main.sessionId });
}

// --- phase 3: abort mid-stream --------------------------------------------------------------
phase = "abort";
{
  const ac = new AbortController();
  let aborted = false;
  await run("Count slowly from 1 to 200, one number per line. No tools.", {
    ...base,
    abortController: ac,
    maxTurns: 1,
    onMsg: (msg) => {
      if (!aborted && msg.type === "stream_event" && msg.event?.type === "content_block_delta") {
        aborted = true;
        rec("spike", { note: "calling abortController.abort()" });
        ac.abort();
      }
    },
  });
}

// --- phase 4: interrupt() in streaming-input mode (the "stop button" path) -----------------
phase = "interrupt";
{
  let release;
  const held = new Promise((r) => (release = r));
  async function* input() {
    yield { type: "user", message: { role: "user", content: "Count slowly from 1 to 300, one number per line. No tools." }, parent_tool_use_id: null };
    await held; // keep stdin open until we are done
  }
  let interrupted = false;
  await run(input(), {
    ...base,
    maxTurns: 1,
    onMsg: async (msg, q) => {
      if (!interrupted && msg.type === "stream_event" && msg.event?.delta?.type === "text_delta") {
        interrupted = true;
        rec("spike", { note: "calling q.interrupt()" });
        const receipt = await q.interrupt().catch((e) => ({ error: String(e?.message ?? e) }));
        rec("spike", { note: "interrupt() resolved", receipt });
      }
      if (msg.type === "result") release();
    },
  });
}

// --- phase 5: error (unknown model) ----------------------------------------------------------
phase = "error";
await run("Say hi.", { ...base, model: "claude-does-not-exist-1", maxTurns: 1 });

phase = "done";
rec("spike", { note: "finished" });
log.end();
console.log("wrote", join(outDir, "claude.jsonl"), "scratch repo:", repo);
