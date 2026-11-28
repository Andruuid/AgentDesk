// S-00 spike: run one scripted prompt through @github/copilot-sdk and write every raw
// session event to spikes/out/copilot.jsonl. Throwaway code.
//
// The SDK ships the Copilot CLI runtime in @github/copilot-sdk-<platform>, so no global
// `copilot` install is needed (COPILOT_CLI_PATH overrides). Auth: logged-in user / gh CLI.
// Phases: 0) auth + models, 1) main prompt (read + edit + shell), 2) resume, 3) abort, 4) error.
// Every record is { t, phase, kind, ... }. kind "sdk" = raw session event (in `event`),
// kind "spike" = something this script observed (permission callback, file state, errors).
import { CopilotClient } from "@github/copilot-sdk";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname, sep } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, "out");
mkdirSync(outDir, { recursive: true });
const log = createWriteStream(join(outDir, "copilot.jsonl"), { flags: "w" });
let phase = "setup";
const rec = (kind, data) => log.write(JSON.stringify({ t: new Date().toISOString(), phase, kind, ...data }) + "\n");
const errInfo = (e) => ({ name: e?.name, message: String(e?.message ?? e), code: e?.code, data: e?.data, stack: e?.stack?.split("\n").slice(0, 5) });
const finish = async (client, code = 0) => {
  phase = "done";
  if (client) rec("spike", { note: "client.stop()", errors: (await client.stop().catch((e) => [e])).map(String) });
  rec("spike", { note: "finished", code });
  await new Promise((r) => log.end(r));
  console.log("wrote", join(outDir, "copilot.jsonl"));
  process.exit(code);
};

// --- scratch repo outside the AgentDesk repo -------------------------------------------
const repo = mkdtempSync(join(tmpdir(), "agentdesk-s00-copilot-"));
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

const inside = (p) => typeof p === "string" && resolve(repo, p).toLowerCase().startsWith(repo.toLowerCase() + sep);

// Permission handler: log every request, note whether the edit already hit the disk,
// approve inside the scratch repo (shell commands too), reject anything else.
const onPermissionRequest = (request, invocation) => {
  const path = request.fileName ?? request.path;
  const allow = request.kind === "shell" || path === undefined || inside(path);
  rec("spike", { note: "onPermissionRequest", request, invocation, fileAlreadyEdited: edited(), decision: allow ? "approve-once" : "reject" });
  return allow ? { kind: "approve-once" } : { kind: "reject", feedback: "outside scratch repo" };
};

// --- phase 0: start, auth, models ------------------------------------------------------------
phase = "auth";
let client;
try {
  client = new CopilotClient({ workingDirectory: repo, logLevel: "warning" });
  await client.start();
  rec("spike", { note: "client.start() ok" });
} catch (e) {
  rec("spike", { note: "client.start() failed", ...errInfo(e) });
  console.error("start failed:", e?.message ?? e);
  await finish(undefined, 1);
}
let auth;
try {
  auth = await client.getAuthStatus();
  rec("spike", { note: "getAuthStatus()", auth });
} catch (e) {
  rec("spike", { note: "getAuthStatus() failed", ...errInfo(e) });
}
if (!auth?.isAuthenticated) {
  console.error("not authenticated:", JSON.stringify(auth));
  await finish(client, 2);
}
let models = [];
try {
  models = await client.listModels();
  rec("spike", { note: "listModels()", models });
} catch (e) {
  rec("spike", { note: "listModels() failed", ...errInfo(e) });
}
const ids = models.map((m) => m.id);
const claudeModels = ids.filter((id) => /claude/i.test(id));
rec("spike", { note: "model summary", ids, claudeModels });
// Cheap model where possible.
const model = ["gpt-5-mini", "gpt-4.1", "claude-haiku-4.5"].find((m) => ids.includes(m)) ?? ids[0];
rec("spike", { note: "chosen model", model });

const sessionOpts = { model, streaming: true, workingDirectory: repo, onPermissionRequest };

// Run one prompt; resolve on session.idle (or session.error / timeout).
function runTurn(session, prompt, { onEvent, timeoutMs = 180_000 } = {}) {
  return new Promise((resolveTurn) => {
    const timer = setTimeout(() => {
      rec("spike", { note: "turn timeout" });
      off();
      resolveTurn("timeout");
    }, timeoutMs);
    const off = session.on((event) => {
      rec("sdk", { event, fileEdited: edited() });
      onEvent?.(event);
      if (event.type === "session.idle" || event.type === "session.error") {
        clearTimeout(timer);
        off();
        resolveTurn(event.type);
      }
    });
    session.send({ prompt }).then(
      (messageId) => rec("spike", { note: "send() resolved", messageId }),
      (e) => {
        rec("spike", { note: "send() rejected", ...errInfo(e) });
        clearTimeout(timer);
        off();
        resolveTurn("send-rejected");
      },
    );
  });
}

// --- phase 1: main prompt -------------------------------------------------------------------
phase = "main";
let sessionId;
try {
  const session = await client.createSession(sessionOpts);
  sessionId = session.sessionId;
  rec("spike", { note: "createSession()", sessionId, workspacePath: session.workspacePath, capabilities: session.capabilities });
  const end = await runTurn(session, PROMPT);
  rec("spike", { note: "after main", end, fileEdited: edited(), gitStatus: git("status", "--short") });
  await session.disconnect();
} catch (e) {
  rec("spike", { note: "main failed", ...errInfo(e) });
}

// --- phase 2: resume by session id ----------------------------------------------------------
phase = "resume";
if (sessionId) {
  try {
    const s = await client.resumeSession(sessionId, sessionOpts);
    rec("spike", { note: "resumeSession()", sessionId: s.sessionId, sameId: s.sessionId === sessionId });
    const end = await runTurn(s, "Which value does the status line in notes.txt have now? Answer with one word, no tools.");
    rec("spike", { note: "after resume", end });
    await s.disconnect();
  } catch (e) {
    rec("spike", { note: "resume failed", ...errInfo(e) });
  }
}

// --- phase 3: abort mid-stream --------------------------------------------------------------
phase = "abort";
try {
  const s = await client.createSession(sessionOpts);
  let aborted = false;
  const end = await runTurn(s, "Count slowly from 1 to 300, one number per line. No tools.", {
    onEvent: (event) => {
      if (!aborted && event.type === "assistant.message_delta") {
        aborted = true;
        rec("spike", { note: "calling session.abort()" });
        s.abort().then(
          () => rec("spike", { note: "abort() resolved" }),
          (e) => rec("spike", { note: "abort() rejected", ...errInfo(e) }),
        );
      }
    },
    timeoutMs: 60_000,
  });
  rec("spike", { note: "after abort", end });
  await s.disconnect();
} catch (e) {
  rec("spike", { note: "abort phase failed", ...errInfo(e) });
}

// --- phase 4: error (unknown model) ----------------------------------------------------------
phase = "error";
try {
  const s = await client.createSession({ ...sessionOpts, model: "model-does-not-exist-1" });
  const end = await runTurn(s, "Say hi.", { timeoutMs: 60_000 });
  rec("spike", { note: "after error turn", end });
  await s.disconnect();
} catch (e) {
  rec("spike", { note: "createSession(bad model) threw", ...errInfo(e) });
}

await finish(client, 0);
