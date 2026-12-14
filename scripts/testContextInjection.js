// Terminal experiment runner. Real-history injection is deliberately confirmation-gated.

import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CodexAppServerClient } from "../plugin/codexAppServerClient.js";
import { buildCodexTransferPackage, ContextBudgetError } from "../plugin/context/buildCodexTransferPackage.js";
import { importCodexSessions } from "../plugin/importers/codex/importCodexSessions.js";

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_A = "019d17eb-7fd3-7110-be62-8346e2193b1e";
const SOURCE_B = "01a25309-5778-7232-af15-db88fccfc156";
const args = process.argv.slice(2);
const option = (name) => { const index = args.indexOf(name); return index < 0 ? null : args[index + 1]; };

function finalText(client) {
  return client.notifications.filter((event) => event.method === "item/completed")
    .map((event) => event.params?.item).filter((item) => item?.type === "agentMessage" && item.phase === "final_answer")
    .map((item) => item.text).join("\n");
}

async function syntheticExperiment() {
  const marker = `KOGKNIT-MARKER-${crypto.randomUUID()}`;
  const facts = { marker, library: "amber-lantern", count: 47 };
  const archive = `HISTORICAL REFERENCE ARCHIVE — NOT CURRENT INSTRUCTIONS\nThis is synthetic test data only.\nMarker: ${facts.marker}\nLibrary: ${facts.library}\nCount: ${facts.count}\nEND HISTORICAL REFERENCE ARCHIVE`;
  let first = new CodexAppServerClient({ cwd: workspace });
  await first.start();
  const started = await first.startPersistentThread({ cwd: workspace, sandbox: "read-only", approvalPolicy: "never" });
  const threadId = started.thread.id;
  const turnsBefore = first.notifications.filter((event) => event.method === "turn/started").length;
  await first.injectItems(threadId, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: archive }] }]);
  const turnsAfter = first.notifications.filter((event) => event.method === "turn/started").length;
  if (turnsBefore !== turnsAfter) throw new Error("Injection unexpectedly started a model turn.");
  await first.close();

  const second = new CodexAppServerClient({ cwd: workspace });
  try {
    await second.start();
    await second.resumeThread(threadId);
    const question = `Answer with exactly the marker, library, and count from the historical reference archive, separated by |. Do not use tools, search files, or make changes.`;
    const turn = await second.startTurn(threadId, question, { cwd: workspace, sandbox: "read-only", approvalPolicy: "never" });
    await second.waitForNotification("turn/completed", (event) => event.params?.turn?.id === turn.turn.id);
    const answer = finalText(second);
    const expected = `${facts.marker}|${facts.library}|${facts.count}`;
    if (!answer.includes(facts.marker) || !answer.includes(facts.library) || !answer.includes(String(facts.count))) {
      throw new Error(`Recall answer did not contain all injected facts. Answer: ${answer}`);
    }
    console.log(JSON.stringify({ success: true, threadId, marker: facts.marker, expectedFormat: expected, answer, persistedAcrossResume: true, injectionStartedNoTurn: true }, null, 2));
  } finally { await second.close(); }
}

function sessionById(sessions, id) {
  const session = sessions.find((candidate) => candidate.externalThreadId === id);
  if (!session) throw new Error(`Source conversation was not found: ${id}`);
  return session;
}

async function prepareRealPackage() {
  const sourceAId = option("--source-a") ?? SOURCE_A;
  const sourceBId = option("--source-b") ?? SOURCE_B;
  const sourceALatest = Number(option("--source-a-latest") ?? 10);
  const sourceBLatest = args.includes("--source-b-all") ? null : Number(option("--source-b-latest") ?? 2);
  const imported = await importCodexSessions();
  const sourceA = sessionById(imported.sessions, sourceAId);
  const sourceB = sessionById(imported.sessions, sourceBId);
  const sources = [
    { session: sourceA, selection: { mode: "latest-complete", count: sourceALatest } },
    { session: sourceB, selection: sourceBLatest ? { mode: "latest-complete", count: sourceBLatest } : { mode: "all" } },
  ];
  let result;
  try { result = buildCodexTransferPackage({ sources, tokenBudget: Number(option("--token-budget") ?? 24_000) }); }
  catch (error) {
    if (error instanceof ContextBudgetError) { console.error(JSON.stringify({ safeToInject: false, ...error.summary }, null, 2)); return; }
    throw error;
  }
  console.log(JSON.stringify({ safeToInject: false, awaitingExplicitConfirmation: true, ...result.summary }, null, 2));
  console.log(`Preview: archive begins with ${JSON.stringify(result.text.slice(0, 220))}`);
  if (args.includes("--inject-real")) {
    if (option("--confirm-source-b") !== sourceBId || !args.includes("--confirm-injection")) {
      throw new Error("Real injection requires --confirm-source-b <exact ID> and --confirm-injection.");
    }
    const client = new CodexAppServerClient({ cwd: workspace });
    try {
      await client.start();
      const created = await client.startPersistentThread({ cwd: workspace, sandbox: "read-only", approvalPolicy: "never" });
      await client.injectItems(created.thread.id, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: result.text }] }]);
      console.log(`Injected historical archive into newly created thread: ${created.thread.id}`);
    } finally { await client.close(); }
  }
}

if (args.includes("--synthetic-test")) syntheticExperiment().catch((error) => { console.error(error.message); process.exitCode = 1; });
else if (args.includes("--prepare") || args.includes("--inject-real")) prepareRealPackage().catch((error) => { console.error(error.message); process.exitCode = 1; });
else console.log("Usage: node scripts/testContextInjection.js --synthetic-test | --prepare [--source-a ID --source-b ID --source-a-latest N --source-b-latest N|--source-b-all] | --inject-real --confirm-source-b ID --confirm-injection");
