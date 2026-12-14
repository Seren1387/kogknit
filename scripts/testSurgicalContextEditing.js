// Disposable, localhost-only experiment for inspecting Codex's reconstructed model input.
// It uses no OpenAI credentials or real provider: every turn is answered by the mock below.

import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { CodexAppServerClient } from "../plugin/codexAppServerClient.js";

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const smallGolden = "GOLDEN-PINEAPPLE-917";
const largeGolden = "LARGE-GOLDEN-PINEAPPLE-7391";

function sse(events) {
  return `${events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n`).join("\n")}\n`;
}

/** A minimal Responses API server which records the exact input Codex prepares. */
async function startMockResponsesServer() {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) {
      const body = JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] });
      response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
      response.end(body);
      return;
    }
    if (request.method !== "POST" || !request.url?.endsWith("/responses")) {
      response.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8");
    requests.push({ headers: request.headers, body: JSON.parse(body) });
    const id = `resp-${requests.length}`;
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(sse([
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", item: { type: "message", id: `msg-${id}`, role: "assistant", content: [{ type: "output_text", text: "MOCK-OK" }] } },
      { type: "response.completed", response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    async close() { await new Promise((resolve) => server.close(resolve)); },
  };
}

function clientOptions(codexHome) {
  return {
    cwd: workspace,
    experimentalApi: true,
    env: {
      CODEX_HOME: codexHome,
      CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG: "1",
      // The mock provider has no authentication. Empty values prevent accidental forwarding.
      OPENAI_API_KEY: "",
      CODEX_API_KEY: "",
    },
  };
}

async function writeMockConfig(codexHome, providerUrl) {
  await fs.writeFile(path.join(codexHome, "config.toml"), [
    'model = "mock-model"',
    'model_provider = "mock_provider"',
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    "",
    "[model_providers.mock_provider]",
    'name = "Kogknit localhost test provider"',
    `base_url = "${providerUrl}/v1"`,
    'wire_api = "responses"',
    "request_max_retries = 0",
    "stream_max_retries = 0",
    "",
  ].join("\n"));
}

function archive(label, entries) {
  return [`BEGIN_${label}`, ...entries, `END_${label}`].join("\n");
}

function contentText(record) {
  return record.payload?.content?.map((part) => part.text ?? "").join("") ?? "";
}

async function rolloutFor(home, threadId) {
  const sessions = path.join(home, "sessions");
  const files = [];
  async function visit(directory) {
    for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(candidate);
      else if (entry.name.includes(threadId) && entry.name.endsWith(".jsonl")) files.push(candidate);
    }
  }
  await visit(sessions);
  if (files.length !== 1) throw new Error(`Expected one rollout for ${threadId}; found ${files.length}.`);
  return files[0];
}

async function injectedRecord(rolloutPath, label) {
  const records = (await fs.readFile(rolloutPath, "utf8")).trim().split(/\r?\n/).map(JSON.parse);
  const record = records.find((candidate) => contentText(candidate).includes(`BEGIN_${label}`));
  if (!record) throw new Error(`Injected ${label} message was not found.`);
  return { record, records };
}

async function cropInjectedMessage(rolloutPath, label, keptEntry) {
  const backupPath = `${rolloutPath}.kogknit-before-crop.bak`;
  await fs.copyFile(rolloutPath, backupPath);
  const { record, records } = await injectedRecord(rolloutPath, label);
  record.payload.content[0].text = archive(label, [keptEntry]);
  await fs.writeFile(rolloutPath, `${records.map((item) => JSON.stringify(item)).join("\n")}\n`);
  return backupPath;
}

function requestText(request) { return JSON.stringify(request.body.input ?? []); }

async function createInjectedThread(home, entries, label, splitInto = 0) {
  const client = new CodexAppServerClient(clientOptions(home));
  try {
    await client.start();
    const created = await client.startPersistentThread({ cwd: workspace, approvalPolicy: "never", sandbox: "read-only", model: "mock-model" });
    const groups = splitInto
      ? Array.from({ length: splitInto }, (_, index) => entries.slice(index * Math.ceil(entries.length / splitInto), (index + 1) * Math.ceil(entries.length / splitInto))).filter((group) => group.length)
      : [entries];
    const blocks = groups.map((group, index) => splitInto ? archive(`${label}_BLOCK_${index + 1}`, group) : archive(label, group));
    await client.injectItems(created.thread.id, blocks.map((text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] })));
    await client.materializeThread(created.thread.id);
    return { threadId: created.thread.id, blocks };
  } finally { await client.close(); }
}

async function captureResumedPrompt(home, threadId, mock) {
  const client = new CodexAppServerClient(clientOptions(home));
  const before = mock.requests.length;
  try {
    await client.start();
    await client.resumeThread(threadId);
    const turn = await client.startTurn(threadId, "MOCK PROBE: reply only with MOCK-OK.", { cwd: workspace, approvalPolicy: "never", sandbox: "read-only" });
    await client.waitForNotification("turn/completed", (event) => event.params?.turn?.id === turn.turn.id);
  } finally { await client.close(); }
  const request = mock.requests.at(before);
  if (!request) throw new Error("Mock provider did not receive the probe request.");
  if (request.headers.authorization) throw new Error("Unexpected authorization header reached the mock provider.");
  return requestText(request);
}

function presence(text, expected, removed = []) {
  return {
    keptPresent: expected.every((marker) => text.includes(marker)),
    removedAbsent: removed.every((marker) => !text.includes(marker)),
  };
}

/** Read only metadata and targeted matches; never changes SQLite or its WAL file. */
function inspectThreadHistoryDatabase(codexHome, markers) {
  const database = new DatabaseSync(path.join(codexHome, "thread_history_1.sqlite"), { readOnly: true });
  try {
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all();
    const matches = [];
    for (const { name } of tables) {
      const quotedTable = `"${name.replaceAll('"', '""')}"`;
      const columns = database.prepare(`PRAGMA table_info(${quotedTable})`).all();
      for (const column of columns) {
        // Searching each text/blob projection establishes whether this database duplicates
        // rollout material, without printing private payloads or relying on table names.
        const quotedColumn = `"${column.name.replaceAll('"', '""')}"`;
        for (const marker of markers) {
          const count = database.prepare(`SELECT COUNT(*) AS count FROM ${quotedTable} WHERE instr(CAST(${quotedColumn} AS TEXT), ?) > 0`).get(marker).count;
          if (count) matches.push({ table: name, column: column.name, marker: marker.startsWith("01") ? "thread-id" : "synthetic-fact", count });
        }
      }
    }
    return { tables: tables.map(({ name }) => name), matches };
  } finally { database.close(); }
}

function inspectThreadHistoryWithPython(codexHome, markers) {
  // Python's standard sqlite3 URI mode is an independent read-only check of the same DB.
  const code = [
    "import json, pathlib, sqlite3, sys",
    "p = pathlib.Path(sys.argv[1])",
    "markers = json.loads(sys.argv[2])",
    "db = sqlite3.connect(p.as_uri() + '?mode=ro', uri=True)",
    "tables = [r[0] for r in db.execute(\"SELECT name FROM sqlite_master WHERE type='table' ORDER BY name\")]",
    "matches = []",
    "for table in tables:",
    "  quoted_table = '\"' + table.replace('\"', '\"\"') + '\"'",
    "  for column in db.execute('PRAGMA table_info(' + quoted_table + ')'):",
    "    quoted_column = '\"' + column[1].replace('\"', '\"\"') + '\"'",
    "    for marker in markers:",
    "      count = db.execute('SELECT COUNT(*) FROM ' + quoted_table + ' WHERE instr(CAST(' + quoted_column + ' AS TEXT), ?) > 0', (marker,)).fetchone()[0]",
    "      if count: matches.append({'table': table, 'column': column[1], 'marker': marker, 'count': count})",
    "print(json.dumps({'tables': tables, 'matches': matches}))",
    "db.close()",
  ].join("\n");
  const databasePath = path.join(codexHome, "thread_history_1.sqlite");
  const result = spawnSync("python", ["-c", code, databasePath, JSON.stringify(markers)], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`Python sqlite3 inspection failed: ${result.stderr || result.error?.message}`);
  return JSON.parse(result.stdout);
}

async function run() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kogknit-surgical-context-"));
  const codexHome = path.join(root, "codex-home");
  await fs.mkdir(codexHome);
  const mock = await startMockResponsesServer();
  const report = { mockUrl: mock.url, tests: {} };
  try {
    await writeMockConfig(codexHome, mock.url);

    const smallEntries = Array.from({ length: 9 }, (_, index) => `BLUE-BANANA-${index + 1}: code-${100 + index}`).concat(`${smallGolden}: code-917`);
    const small = await createInjectedThread(codexHome, smallEntries, "SMALL_CONTEXT");
    const smallRollout = await rolloutFor(codexHome, small.threadId);
    const smallMeta = await injectedRecord(smallRollout, "SMALL_CONTEXT");
    const smallPrompt = await captureResumedPrompt(codexHome, small.threadId, mock);
    report.tests.A_small_persistence = { threadId: small.threadId, injectedCharacters: small.blocks[0].length, complete: smallMeta.record.metadata?.retained_source?.complete, prompt: presence(smallPrompt, smallEntries) };

    const smallBackup = await cropInjectedMessage(smallRollout, "SMALL_CONTEXT", `${smallGolden}: code-917`);
    const smallCroppedPrompt = await captureResumedPrompt(codexHome, small.threadId, mock);
    report.tests.B_small_crop = { backupPath: smallBackup, editedCharacters: archive("SMALL_CONTEXT", [`${smallGolden}: code-917`]).length, prompt: presence(smallCroppedPrompt, [`${smallGolden}: code-917`], smallEntries.slice(0, 9)) };

    const filler = Array.from({ length: 100 }, (_, index) => `LARGE-BLUE-BANANA-${String(index + 1).padStart(3, "0")}: obsolete-code-${crypto.randomUUID()} ${"x".repeat(55)}`);
    const largeEntries = filler.concat(`${largeGolden}: retained-code-7391`);
    const large = await createInjectedThread(codexHome, largeEntries, "LARGE_CONTEXT");
    const largeRollout = await rolloutFor(codexHome, large.threadId);
    const largeMeta = await injectedRecord(largeRollout, "LARGE_CONTEXT");
    const largePrompt = await captureResumedPrompt(codexHome, large.threadId, mock);
    report.tests.C_large_persistence = { threadId: large.threadId, injectedCharacters: large.blocks[0].length, complete: largeMeta.record.metadata?.retained_source?.complete, prompt: presence(largePrompt, [largeGolden, filler[49]]) };

    const largeBackup = await cropInjectedMessage(largeRollout, "LARGE_CONTEXT", `${largeGolden}: retained-code-7391`);
    const largeCroppedPrompt = await captureResumedPrompt(codexHome, large.threadId, mock);
    report.tests.D_large_crop = { backupPath: largeBackup, editedCharacters: archive("LARGE_CONTEXT", [`${largeGolden}: retained-code-7391`]).length, prompt: presence(largeCroppedPrompt, [largeGolden], [filler[49]]) };

    const chunks = await createInjectedThread(codexHome, largeEntries, "CHUNKED_CONTEXT", 10);
    const chunkRollout = await rolloutFor(codexHome, chunks.threadId);
    const chunkRecords = [];
    for (let index = 0; index < chunks.blocks.length; index += 1) chunkRecords.push(await injectedRecord(chunkRollout, `CHUNKED_CONTEXT_BLOCK_${index + 1}`));
    const chunkedPrompt = await captureResumedPrompt(codexHome, chunks.threadId, mock);
    report.tests.E_chunked = { threadId: chunks.threadId, blocks: chunks.blocks.length, maxBlockCharacters: Math.max(...chunks.blocks.map((block) => block.length)), completeCount: chunkRecords.filter(({ record }) => record.metadata?.retained_source?.complete === true).length, prompt: presence(chunkedPrompt, [largeGolden, filler[49]]) };

    // Normal history uses a real synthetic user turn and a mock assistant response, then a fresh-process probe.
    const normal = new CodexAppServerClient(clientOptions(codexHome));
    const normalText = archive("NORMAL_HISTORY", largeEntries);
    let normalThreadId;
    try {
      await normal.start();
      const created = await normal.startPersistentThread({ cwd: workspace, approvalPolicy: "never", sandbox: "read-only", model: "mock-model" });
      normalThreadId = created.thread.id;
      const turn = await normal.startTurn(normalThreadId, normalText, { cwd: workspace, approvalPolicy: "never", sandbox: "read-only" });
      await normal.waitForNotification("turn/completed", (event) => event.params?.turn?.id === turn.turn.id);
    } finally { await normal.close(); }
    const normalRollout = await rolloutFor(codexHome, normalThreadId);
    const normalMeta = await injectedRecord(normalRollout, "NORMAL_HISTORY");
    const normalPrompt = await captureResumedPrompt(codexHome, normalThreadId, mock);
    report.tests.F_normal_history = { threadId: normalThreadId, characters: normalText.length, complete: normalMeta.record.metadata?.retained_source?.complete, prompt: presence(normalPrompt, [largeGolden, filler[49]]) };

    const databaseMarkers = [large.threadId, largeGolden, filler[49]];
    report.threadHistoryDatabase = inspectThreadHistoryDatabase(codexHome, databaseMarkers);
    report.threadHistoryDatabasePython = inspectThreadHistoryWithPython(codexHome, databaseMarkers);

    console.log(JSON.stringify(report, null, 2));
  } finally {
    await mock.close();
    // This removes only the directory created by this run, never the user's Codex home.
    await fs.rm(root, { recursive: true, force: true });
  }
}

run().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
