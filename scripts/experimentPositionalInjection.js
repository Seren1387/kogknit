// Isolated positional-insertion experiment. It never reads the user's normal
// CODEX_HOME and every model request is sent only to the localhost mock below.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { CodexAppServerClient } from "../plugin/codexAppServerClient.js";

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const marker = (name) => `KOGKNIT-POSITION-${name}-${crypto.randomUUID()}`;

function sse(events) { return `${events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n`).join("\n")}\n`; }
function recordText(record) { return record.payload?.content?.map((part) => part.text ?? "").join("") ?? record.payload?.item?.text ?? ""; }
function sha256(text) { return crypto.createHash("sha256").update(text, "utf8").digest("hex"); }

async function startMock() {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      const body = JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] });
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body); return;
    }
    if (request.method !== "POST" || !request.url?.endsWith("/responses")) { response.writeHead(404).end(); return; }
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    requests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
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

async function writeConfig(home, url) {
  await fs.writeFile(path.join(home, "config.toml"), `model = "mock-model"\nmodel_provider = "mock_provider"\napproval_policy = "never"\nsandbox_mode = "read-only"\n\n[model_providers.mock_provider]\nname = "Kogknit positional mock"\nbase_url = "${url}/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n`, "utf8");
}
function options(home) { return { cwd: workspace, experimentalApi: true, env: { CODEX_HOME: home, CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG: "1", OPENAI_API_KEY: "", CODEX_API_KEY: "" } }; }

async function findRollout(home, threadId) {
  const found = [];
  async function walk(directory) { for (const entry of await fs.readdir(directory, { withFileTypes: true })) { const candidate = path.join(directory, entry.name); if (entry.isDirectory()) await walk(candidate); else if (entry.name.endsWith(".jsonl") && entry.name.includes(threadId)) found.push(candidate); } }
  await walk(path.join(home, "sessions"));
  if (found.length !== 1) throw new Error(`Expected exactly one rollout for ${threadId}, found ${found.length}.`);
  return found[0];
}
async function recordsFrom(rollout) { return (await fs.readFile(rollout, "utf8")).trim().split(/\r?\n/).map(JSON.parse); }
async function probe(home, threadId, mock, label) {
  const client = new CodexAppServerClient(options(home)); const before = mock.requests.length;
  try { await client.start(); await client.resumeThread(threadId); const turn = await client.startTurn(threadId, `PROBE-${label}: reply only MOCK-OK.`, { cwd: workspace, approvalPolicy: "never", sandbox: "read-only" }); await client.waitForNotification("turn/completed", (event) => event.params?.turn?.id === turn.turn.id); }
  finally { await client.close(); }
  const request = mock.requests.at(before); assert.ok(request, "Mock provider did not receive the probe."); assert.equal(request.headers?.authorization, undefined, "A credential reached the mock provider.");
  return JSON.stringify(request.input ?? []);
}

function ordering(text, values) { return Object.fromEntries(values.map((value) => [value, text.indexOf(value)])); }
function occurrences(text, value) { return text.split(value).length - 1; }

/** Read-only evidence only: SQLite is never changed by this experiment. */
function inspectHistoryDatabase(home, markers) {
  const databasePath = path.join(home, "thread_history_1.sqlite");
  try {
    const database = new DatabaseSync(databasePath, { readOnly: true });
    try {
      const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
      const markerMatches = [];
      for (const table of tables) {
        const quotedTable = `"${table.replaceAll('"', '""')}"`;
        for (const column of database.prepare(`PRAGMA table_info(${quotedTable})`).all()) {
          const quotedColumn = `"${column.name.replaceAll('"', '""')}"`;
          for (const value of markers) {
            const count = database.prepare(`SELECT COUNT(*) AS count FROM ${quotedTable} WHERE instr(CAST(${quotedColumn} AS TEXT), ?) > 0`).get(value).count;
            if (count) markerMatches.push({ table, column: column.name, marker: value, count });
          }
        }
      }
      return { exists: true, tables, markerMatches };
    } finally { database.close(); }
  } catch (error) { return { exists: false, error: error.message }; }
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kogknit-positional-insertion-"));
  const home = path.join(root, "codex-home"); const backups = path.join(root, "verified-backups");
  await fs.mkdir(home); await fs.mkdir(backups);
  const mock = await startMock();
  const originalOne = marker("ORIGINAL-ONE"); const originalTwo = marker("ORIGINAL-TWO");
  const A = marker("A"); const B = marker("B"); const C = marker("C");
  const report = { markers: { originalOne, originalTwo, A, B, C }, modelTurns: 0 };
  try {
    await writeConfig(home, mock.url);
    const initial = new CodexAppServerClient(options(home)); let threadId;
    try {
      await initial.start();
      const started = await initial.startPersistentThread({ cwd: workspace, approvalPolicy: "never", sandbox: "read-only", model: "mock-model" }); threadId = started.thread.id;
      // Two ordinary user/assistant turns establish non-injected native history.
      for (const text of [originalOne, originalTwo]) { const turn = await initial.startTurn(threadId, text, { cwd: workspace, approvalPolicy: "never", sandbox: "read-only" }); await initial.waitForNotification("turn/completed", (event) => event.params?.turn?.id === turn.turn.id); report.modelTurns += 1; }
      await initial.injectItems(threadId, [A, B].map((text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] })));
      await initial.materializeThread(threadId);
    } finally { await initial.close(); }

    const rollout = await findRollout(home, threadId); const beforeText = await fs.readFile(rollout, "utf8");
    const backupPath = path.join(backups, `${threadId}.before-positional-insertion.jsonl`); await fs.copyFile(rollout, backupPath);
    report.threadId = threadId; report.rollout = { recordCount: (await recordsFrom(rollout)).length, backupSha256: sha256(await fs.readFile(backupPath, "utf8")), backupPath };
    const beforeInput = await probe(home, threadId, mock, "BEFORE");
    report.before = { ordering: ordering(beforeInput, [originalOne, originalTwo, A, B]), allPresent: [originalOne, originalTwo, A, B].every((value) => beforeInput.includes(value)) };
    assert.ok(report.before.ordering[A] < report.before.ordering[B], "A was not before B before editing.");

    const records = await recordsFrom(rollout); const aIndex = records.findIndex((record) => recordText(record).includes(A)); const bIndex = records.findIndex((record) => recordText(record).includes(B));
    report.nativeStorageBefore = { compactionRecords: records.filter((record) => record.type === "compacted" || record.payload?.type === "compaction").length, sqlite: inspectHistoryDatabase(home, [threadId, A, B]) };
    if (aIndex < 0 || bIndex < 0 || aIndex >= bIndex) throw new Error("Could not uniquely identify ordered injected records.");
    const aRecord = records[aIndex]; const bRecord = records[bIndex];
    // The App Server stores each injected assistant item as one response_item-like
    // JSON record. Copy that exact schema, assign a new item id, and place it
    // physically between the two existing injected records. We do not change
    // SQLite, compaction, or retained-source metadata.
    const cRecord = structuredClone(aRecord);
    if (!Array.isArray(cRecord.payload?.content) || typeof cRecord.payload.content[0]?.text !== "string") throw new Error("Injected record schema is not the expected content-array form.");
    cRecord.payload.content[0].text = C;
    if (typeof cRecord.payload.id === "string") cRecord.payload.id = crypto.randomUUID();
    if (typeof cRecord.ordinal === "number") {
      if (typeof bRecord.ordinal !== "number") throw new Error("Injected records use incompatible ordinal shapes.");
      // App Server writes consecutive integer ordinals, leaving no legal new
      // integer between A and B. This isolated probe preserves every existing
      // ordinal and gives C A's ordinal; stable physical line order is the only
      // ordering variable under test. A successful result is still not a
      // production-safe invariant until more Codex versions are tested.
      cRecord.ordinal = aRecord.ordinal;
    }
    records.splice(bIndex, 0, cRecord);
    const proposed = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`;
    // Parse every output line before committing a single atomic rename.
    proposed.trim().split(/\r?\n/).forEach(JSON.parse);
    const temporary = `${rollout}.${crypto.randomUUID()}.tmp`; await fs.writeFile(temporary, proposed, "utf8"); await fs.rename(temporary, rollout);
    report.storage = { injectedRecordType: aRecord.type, payloadType: aRecord.payload?.type ?? null, recordKeys: Object.keys(aRecord).sort(), ordinalStrategy: typeof aRecord.ordinal === "number" ? "duplicate-A ordinal plus physical JSONL order (experimental)" : "physical JSONL order", modifiedRecords: 1 };

    const afterInput = await probe(home, threadId, mock, "AFTER");
    const positions = ordering(afterInput, [originalOne, originalTwo, A, C, B]);
    report.after = { positions, occurrences: Object.fromEntries([originalOne, originalTwo, A, C, B].map((value) => [value, occurrences(afterInput, value)])), allPresent: Object.values(positions).every((position) => position >= 0), expectedOrder: positions[originalOne] < positions[originalTwo] && positions[originalTwo] < positions[A] && positions[A] < positions[C] && positions[C] < positions[B] };
    assert.equal(report.after.expectedOrder, true, "Fresh-process model input did not preserve Original → A → C → B.");
    assert.ok(Object.values(report.after.occurrences).every((count) => count === 1), "The reconstructed input contains a duplicate marker.");
    report.nativeStorageAfter = { compactionRecords: (await recordsFrom(rollout)).filter((record) => record.type === "compacted" || record.payload?.type === "compaction").length, sqlite: inspectHistoryDatabase(home, [threadId, A, B, C]) };

    // A second process proves the edited rollout stays readable after another restart.
    const secondRestart = await probe(home, threadId, mock, "SECOND-RESTART");
    report.secondRestart = { sameThreadId: threadId, expectedOrder: (() => { const p = ordering(secondRestart, [originalOne, originalTwo, A, C, B]); return p[originalOne] < p[originalTwo] && p[originalTwo] < p[A] && p[A] < p[C] && p[C] < p[B]; })() };
    assert.equal(report.secondRestart.expectedOrder, true, "Second restart lost the positional ordering.");

    // Restore only from the verified external backup, then prove C disappears.
    assert.equal(sha256(await fs.readFile(backupPath, "utf8")), report.rollout.backupSha256, "Backup integrity changed.");
    await fs.copyFile(backupPath, rollout);
    const restored = await probe(home, threadId, mock, "RESTORED");
    report.restoration = { backupIntegrityVerified: true, CAbsent: !restored.includes(C), ABeforeB: restored.indexOf(A) < restored.indexOf(B) };
    assert.equal(report.restoration.CAbsent, true, "Restoration did not remove C.");
    console.log(JSON.stringify(report, null, 2));
  } finally { await mock.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
}

main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
