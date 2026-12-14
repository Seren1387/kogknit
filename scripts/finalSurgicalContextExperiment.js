// Final two-turn experiment. Mock runs capture prepared inputs locally; only the two
// explicitly marked probes below use the user's configured Codex provider.

import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { CodexAppServerClient } from "../plugin/codexAppServerClient.js";

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const failedThreadId = "01a25893-b56b-71f3-85ad-200f7ac4f7fa";
const failedRollout = path.join(os.homedir(), ".codex", "sessions", "2026", "12", "09", "rollout-2026-12-09T07-13-24-01a25893-b56b-71f3-85ad-200f7ac4f7fa.jsonl");
const facts = {
  code: "8437",
  object: "silver compass",
  project: "Kogknit Surgical Context Demonstration",
  requirement: "retain final facts while removing obsolete decisions",
};

const sha256 = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");
const contentText = (record) => record.payload?.content?.map((part) => part.text ?? "").join("") ?? "";

function makeContext() {
  const obsolete = Array.from({ length: 72 }, (_, index) => {
    const n = String(index + 1).padStart(3, "0");
    return `OBSOLETE-DECISION-${n}: replace subsystem ${n} with temporary plan ${crypto.randomUUID()}; this decision is superseded and must not be retained. ${"legacy-detail ".repeat(11)}`;
  });
  const final = [
    "FINAL_CONFIRMED_FACTS",
    `Verification code: ${facts.code}`,
    `Secret object: ${facts.object}`,
    `Project name: ${facts.project}`,
    `Technical requirement: ${facts.requirement}`,
    "END_FINAL_CONFIRMED_FACTS",
  ].join("\n");
  const source = [...obsolete, final].join("\n\n");
  const chunkSize = Math.ceil(obsolete.length / 18);
  const blocks = Array.from({ length: 18 }, (_, index) => [
    `BEGIN_KOGKNIT_FINAL_BLOCK_${index + 1}`,
    ...obsolete.slice(index * chunkSize, (index + 1) * chunkSize),
    `END_KOGKNIT_FINAL_BLOCK_${index + 1}`,
  ].join("\n"));
  blocks.push(`BEGIN_KOGKNIT_FINAL_FACTS\n${final}\nEND_KOGKNIT_FINAL_FACTS`);
  return { obsolete, final, source, blocks };
}

function sse(events) { return `${events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n`).join("\n")}\n`; }

async function mockServer() {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      const body = JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] });
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body);
      return;
    }
    if (request.method !== "POST" || !request.url?.endsWith("/responses")) return response.writeHead(404).end();
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    requests.push({ headers: request.headers, input: JSON.parse(Buffer.concat(chunks).toString("utf8")).input });
    const id = `mock-${requests.length}`;
    response.writeHead(200, { "content-type": "text/event-stream" }).end(sse([
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", item: { type: "message", id: `message-${id}`, role: "assistant", content: [{ type: "output_text", text: "MOCK-OK" }] } },
      { type: "response.completed", response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}

async function writeMockConfig(home, url) {
  await fs.writeFile(path.join(home, "config.toml"), `model = "mock-model"\nmodel_provider = "mock_provider"\napproval_policy = "never"\nsandbox_mode = "read-only"\n\n[model_providers.mock_provider]\nname = "Kogknit localhost-only mock"\nbase_url = "${url}/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n`);
}

function mockOptions(home) {
  return { cwd: workspace, experimentalApi: true, env: { CODEX_HOME: home, CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG: "1", OPENAI_API_KEY: "", CODEX_API_KEY: "" } };
}

async function findRollout(home, threadId) {
  const root = path.join(home, "sessions"); const found = [];
  async function scan(dir) { for (const entry of await fs.readdir(dir, { withFileTypes: true })) { const item = path.join(dir, entry.name); if (entry.isDirectory()) await scan(item); else if (entry.name.includes(threadId) && entry.name.endsWith(".jsonl")) found.push(item); } }
  await scan(root); if (found.length !== 1) throw new Error(`Expected one rollout for ${threadId}, found ${found.length}.`); return found[0];
}

async function cropRollout(rolloutPath) {
  const backup = `${rolloutPath}.kogknit-final-backup.jsonl`;
  await fs.copyFile(rolloutPath, backup);
  const records = (await fs.readFile(rolloutPath, "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  let cropped = 0;
  for (const record of records) {
    const text = contentText(record);
    if (text.startsWith("BEGIN_KOGKNIT_FINAL_BLOCK_")) {
      const label = text.match(/BEGIN_KOGKNIT_FINAL_BLOCK_(\d+)/)?.[1];
      record.payload.content[0].text = `BEGIN_KOGKNIT_FINAL_BLOCK_${label}\nOBSOLETE CONTEXT REMOVED BY KOGKNIT\nEND_KOGKNIT_FINAL_BLOCK_${label}`;
      cropped += 1;
    }
  }
  if (cropped !== 18) throw new Error(`Expected to crop 18 blocks, cropped ${cropped}.`);
  await fs.writeFile(rolloutPath, `${records.map((record) => JSON.stringify(record)).join("\n")}\n`);
  return { backup, cropped, records: records.length };
}

function promptText(request) { return JSON.stringify(request.input ?? []); }
function factsPresent(text) { return Object.values(facts).every((fact) => text.includes(fact)); }

async function mockProbe(home, threadId, mock) {
  const client = new CodexAppServerClient(mockOptions(home)); const before = mock.requests.length;
  try { await client.start(); await client.resumeThread(threadId); const turn = await client.startTurn(threadId, "MOCK-PROBE: reply only MOCK-OK.", { cwd: workspace, approvalPolicy: "never", sandbox: "read-only" }); await client.waitForNotification("turn/completed", (event) => event.params?.turn?.id === turn.turn.id); }
  finally { await client.close(); }
  const request = mock.requests.at(before); if (!request || request.headers.authorization) throw new Error("Mock probe did not safely capture a request."); return promptText(request);
}

async function validateCropWithMock(context) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kogknit-final-preflight-")); const home = path.join(root, "home"); await fs.mkdir(home);
  const mock = await mockServer();
  try {
    await writeMockConfig(home, mock.url);
    const client = new CodexAppServerClient(mockOptions(home)); let threadId;
    try { await client.start(); const started = await client.startPersistentThread({ cwd: workspace, approvalPolicy: "never", sandbox: "read-only", model: "mock-model" }); threadId = started.thread.id; await client.injectItems(threadId, context.blocks.map((text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] }))); await client.materializeThread(threadId); }
    finally { await client.close(); }
    const rollout = await findRollout(home, threadId); await cropRollout(rollout); const prepared = await mockProbe(home, threadId, mock);
    return { preparedFactsPresent: factsPresent(prepared), obsoleteAbsent: !prepared.includes(context.obsolete[0]), threadId };
  } finally { await mock.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }); }
}

async function inspectFailedThreadReadOnly() {
  // Do not replay this real rollout into the mock: its historical content stays local.
  const records = await readRecords(failedRollout);
  const injected = records.find((record) => contentText(record).includes("FINAL CONFIRMED DECISION"));
  const failures = records.filter((record) => contentText(record).includes("I don’t have current verification code"));
  const usage = records.filter((record) => record.type === "token_usage_record").map((record) => record.payload?.usage?.input_tokens);
  return {
    parsedRecords: records.length,
    finalFactsRemainInRollout: Boolean(injected && ["7391", "golden pineapple"].every((fact) => contentText(injected).includes(fact))),
    injectedComplete: injected?.metadata?.retained_source?.complete ?? null,
    failedRecallResponses: failures.length,
    inputTokenRecords: usage,
  };
}

function latestUsage(records, turnId) {
  const record = records.findLast((item) => item.type === "token_usage_record" && item.payload?.turn_id === turnId);
  if (!record) throw new Error(`No token usage record for turn ${turnId}.`);
  return record.payload.usage;
}

async function readRecords(rolloutPath) { return (await fs.readFile(rolloutPath, "utf8")).trim().split(/\r?\n/).map(JSON.parse); }

async function realTurn(client, threadId, prompt) {
  const turn = await client.startTurn(threadId, prompt, { cwd: workspace, approvalPolicy: "never", sandbox: "read-only" });
  await client.waitForNotification("turn/completed", (event) => event.params?.turn?.id === turn.turn.id, 180_000);
  const answer = client.notifications.filter((event) => event.method === "item/completed").map((event) => event.params?.item).findLast((item) => item?.type === "agentMessage" && item.phase === "final_answer")?.text ?? "";
  return { turnId: turn.turn.id, answer };
}

async function main() {
  const context = makeContext();
  const report = { sourceCharacters: context.source.length, localEstimatedTokens: Math.ceil(context.source.length / 4), blocks: context.blocks.length };
  report.failedThreadReadOnlyInspection = await inspectFailedThreadReadOnly();
  report.mockPreflight = await validateCropWithMock(context);
  if (!report.mockPreflight.preparedFactsPresent || !report.mockPreflight.obsoleteAbsent) throw new Error("Mock preflight did not prove the planned crop.");

  // This is the only real Codex conversation created by this script.
  const sourcePath = path.join(os.tmpdir(), `kogknit-final-source-${Date.now()}.txt`);
  await fs.writeFile(sourcePath, context.source); const sourceBeforeHash = sha256(await fs.readFile(sourcePath, "utf8"));
  // The execution host has a sandbox Codex home, so explicitly target the user's normal
  // VS Code storage only for this newly created disposable thread.
  const realCodexHome = path.join(os.homedir(), ".codex");
  const realOptions = { cwd: workspace, experimentalApi: true, env: { CODEX_HOME: realCodexHome } };
  const first = new CodexAppServerClient(realOptions); let threadId; let rolloutPath;
  try {
    await first.start();
    const started = await first.startPersistentThread({ cwd: workspace, approvalPolicy: "never", sandbox: "read-only" }); threadId = started.thread.id;
    await first.request("thread/name/set", { threadId, name: "Kogknit final surgical token experiment (disposable)" });
    await first.injectItems(threadId, context.blocks.map((text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] })));
    await first.materializeThread(threadId); rolloutPath = await findRollout(realCodexHome, threadId);
    const baseline = await realTurn(first, threadId, "Reply exactly BASELINE-OK. Do not use tools, read files, or discuss the historical context.");
    report.real = { threadId, rolloutPath, baseline: { ...baseline, usage: latestUsage(await readRecords(rolloutPath), baseline.turnId) } };
  } finally { await first.close(); }

  const beforeText = await fs.readFile(rolloutPath, "utf8"); const crop = await cropRollout(rolloutPath); const afterText = await fs.readFile(rolloutPath, "utf8");
  report.crop = { backupPath: crop.backup, sameThreadId: threadId, blocksCropped: crop.cropped, bytesBefore: Buffer.byteLength(beforeText), bytesAfter: Buffer.byteLength(afterText), bytesRemoved: Buffer.byteLength(beforeText) - Buffer.byteLength(afterText) };

  // Fresh process: second and final real turn asks only for the preserved facts.
  const second = new CodexAppServerClient(realOptions);
  try {
    await second.start(); await second.resumeThread(threadId); const read = await second.readThread(threadId); if (read.thread?.id !== threadId) throw new Error("Fresh process did not reopen the same thread.");
    const recall = await realTurn(second, threadId, "From existing conversation context only, state the verification code, secret object, project name, and technical requirement. Do not use tools or read files.");
    report.real.recall = { ...recall, usage: latestUsage(await readRecords(rolloutPath), recall.turnId), factsRecalled: factsPresent(recall.answer) };
  } finally { await second.close(); }
  const sourceAfterHash = sha256(await fs.readFile(sourcePath, "utf8")); report.source = { path: sourcePath, hashBefore: sourceBeforeHash, hashAfter: sourceAfterHash, unchanged: sourceBeforeHash === sourceAfterHash };
  const baselineInput = report.real.baseline.usage.input_tokens; const recallInput = report.real.recall.usage.input_tokens;
  report.comparison = { inputTokenReduction: baselineInput - recallInput, inputTokenReductionPercent: Number((((baselineInput - recallInput) / baselineInput) * 100).toFixed(2)) };
  console.log(JSON.stringify(report, null, 2));
}

main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
