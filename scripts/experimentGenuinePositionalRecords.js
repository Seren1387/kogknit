// Compares positional relocation of genuine App Server-injected records. Every
// thread, backup, and mock provider lives in a temporary CODEX_HOME.

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CodexAppServerClient } from "../plugin/codexAppServerClient.js";

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mark = (label) => `KOGKNIT-GENUINE-${label}-${crypto.randomUUID()}`;
const textOf = (record) => record.payload?.content?.map((part) => part.text ?? "").join("") ?? record.payload?.item?.text ?? "";
const hash = (text) => crypto.createHash("sha256").update(text, "utf8").digest("hex");
const sse = (events) => `${events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n`).join("\n")}\n`;

async function mockProvider() {
  const requests = []; const server = http.createServer(async (request, response) => {
    if (request.method === "GET" && request.url?.endsWith("/models")) { const body = JSON.stringify({ object: "list", data: [{ id: "mock-model", object: "model" }] }); response.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) }).end(body); return; }
    if (request.method !== "POST" || !request.url?.endsWith("/responses")) { response.writeHead(404).end(); return; }
    const parts = []; for await (const part of request) parts.push(part); requests.push(JSON.parse(Buffer.concat(parts).toString("utf8")));
    const id = `mock-${requests.length}`; response.writeHead(200, { "content-type": "text/event-stream" }).end(sse([{ type: "response.created", response: { id } }, { type: "response.output_item.done", item: { type: "message", id: `message-${id}`, role: "assistant", content: [{ type: "output_text", text: "MOCK-OK" }] } }, { type: "response.completed", response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }]));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${server.address().port}`, requests, close: () => new Promise((resolve) => server.close(resolve)) };
}
function clientOptions(home) { return { cwd: workspace, experimentalApi: true, env: { CODEX_HOME: home, CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG: "1", OPENAI_API_KEY: "", CODEX_API_KEY: "" } }; }
async function config(home, url) { await fs.writeFile(path.join(home, "config.toml"), `model = "mock-model"\nmodel_provider = "mock_provider"\napproval_policy = "never"\nsandbox_mode = "read-only"\n\n[model_providers.mock_provider]\nname = "Kogknit genuine-record mock"\nbase_url = "${url}/v1"\nwire_api = "responses"\nrequest_max_retries = 0\nstream_max_retries = 0\n`, "utf8"); }
async function rolloutFor(home, threadId) { const found = []; async function walk(directory) { for (const entry of await fs.readdir(directory, { withFileTypes: true })) { const file = path.join(directory, entry.name); if (entry.isDirectory()) await walk(file); else if (entry.name.includes(threadId) && entry.name.endsWith(".jsonl")) found.push(file); } } await walk(path.join(home, "sessions")); if (found.length !== 1) throw new Error(`Expected one rollout for ${threadId}, found ${found.length}.`); return found[0]; }
async function readRecords(file) { return (await fs.readFile(file, "utf8")).trim().split(/\r?\n/).map(JSON.parse); }
function writeable(records) { const text = `${records.map((record) => JSON.stringify(record)).join("\n")}\n`; text.trim().split(/\r?\n/).forEach(JSON.parse); return text; }
function positions(input, values) { return Object.fromEntries(values.map((value) => [value, input.indexOf(value)])); }
function validOrder(input, values) { const p = positions(input, values); return Object.values(p).every((value) => value >= 0) && values.every((value, index) => index === 0 || p[values[index - 1]] < p[value]); }
function summary(record, all) { const id = record.payload?.id ?? null; return { type: record.type, payloadType: record.payload?.type ?? null, payloadItemId: id, ordinal: record.ordinal ?? null, timestamp: record.timestamp ?? null, retainedSource: record.metadata?.retained_source ?? null, recordsReferencingItemId: id ? all.filter((candidate) => JSON.stringify(candidate).includes(id)).length : 0 }; }
async function turn(home, threadId, text) { const client = new CodexAppServerClient(clientOptions(home)); try { await client.start(); await client.resumeThread(threadId); const started = await client.startTurn(threadId, text, { cwd: workspace, approvalPolicy: "never", sandbox: "read-only" }); await client.waitForNotification("turn/completed", (event) => event.params?.turn?.id === started.turn.id); } finally { await client.close(); } }
async function inject(home, threadId, texts) { const client = new CodexAppServerClient(clientOptions(home)); try { await client.start(); await client.resumeThread(threadId); await client.injectItems(threadId, texts.map((text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] }))); await client.materializeThread(threadId); } finally { await client.close(); } }
async function probe(home, threadId, mock, label) { const before = mock.requests.length; await turn(home, threadId, `PROBE-${label}-${crypto.randomUUID()}`); const request = mock.requests.at(before); assert.ok(request); assert.equal(request.headers?.authorization, undefined); return JSON.stringify(request.input ?? []); }
async function createBase(home, labels, ordinaryCount = 2) { const client = new CodexAppServerClient(clientOptions(home)); let threadId; try { await client.start(); threadId = (await client.startPersistentThread({ cwd: workspace, approvalPolicy: "never", sandbox: "read-only", model: "mock-model" })).thread.id; for (const item of labels.original.slice(0, ordinaryCount)) { const started = await client.startTurn(threadId, item, { cwd: workspace, approvalPolicy: "never", sandbox: "read-only" }); await client.waitForNotification("turn/completed", (event) => event.params?.turn?.id === started.turn.id); } await client.injectItems(threadId, [labels.A, labels.B].map((text) => ({ type: "message", role: "assistant", content: [{ type: "output_text", text }] }))); await client.materializeThread(threadId); } finally { await client.close(); } await inject(home, threadId, [labels.C]); return threadId; }
async function backup(file, directory, name) { const target = path.join(directory, `${name}.jsonl`); await fs.copyFile(file, target); return { path: target, sha256: hash(await fs.readFile(target, "utf8")) }; }

function relocate(records, A, B, C, method) {
  const a = records.findIndex((record) => textOf(record).includes(A)); const b = records.findIndex((record) => textOf(record).includes(B)); const c = records.findIndex((record) => textOf(record).includes(C));
  if (a < 0 || b < 0 || c < 0 || !(a < b && b < c)) throw new Error("Expected A, B, C in original native order.");
  const cRecord = records[c]; const bRecord = records[b]; const aRecord = records[a]; records.splice(c, 1); records.splice(b, 0, cRecord);
  if (method === "swap-unique") { const old = cRecord.ordinal; cRecord.ordinal = bRecord.ordinal; bRecord.ordinal = old; }
  if (method === "duplicate-control") cRecord.ordinal = aRecord.ordinal;
  return { aOrdinal: aRecord.ordinal, bOrdinal: bRecord.ordinal, cOrdinal: cRecord.ordinal };
}

async function compareMethod(home, backups, mock, method) {
  const labels = { original: [mark(`${method}-ORIGINAL-1`), mark(`${method}-ORIGINAL-2`)], A: mark(`${method}-A`), B: mark(`${method}-B`), C: mark(`${method}-C`) };
  const threadId = await createBase(home, labels); const rollout = await rolloutFor(home, threadId); const original = await backup(rollout, backups, `${method}-${threadId}`); const initial = await readRecords(rollout);
  const cBefore = initial.find((record) => textOf(record).includes(labels.C)); const report = { threadId, genuineC: summary(cBefore, initial), backupSha256: original.sha256 };
  const before = await probe(home, threadId, mock, `${method}-before`); report.beforeOrder = validOrder(before, [...labels.original, labels.A, labels.B, labels.C]);
  const records = await readRecords(rollout); report.ordinalChange = relocate(records, labels.A, labels.B, labels.C, method); const temp = `${rollout}.${crypto.randomUUID()}.tmp`; await fs.writeFile(temp, writeable(records), "utf8"); await fs.rename(temp, rollout);
  const after = await probe(home, threadId, mock, `${method}-after`); report.afterOrder = validOrder(after, [...labels.original, labels.A, labels.C, labels.B]); report.positions = positions(after, [...labels.original, labels.A, labels.C, labels.B]);
  assert.equal(hash(await fs.readFile(original.path, "utf8")), original.sha256); await fs.copyFile(original.path, rollout); const restored = await probe(home, threadId, mock, `${method}-restored`); report.restoredOrder = validOrder(restored, [...labels.original, labels.A, labels.B, labels.C]);
  return { labels, report };
}

async function continuedThread(home, backups, mock) {
  const labels = { original: [mark("CONT-ORIGINAL-1"), mark("CONT-ORIGINAL-2")], A: mark("CONT-A"), B: mark("CONT-B"), C: mark("CONT-C"), later: [mark("CONT-LATER-1"), mark("CONT-LATER-2")], D: mark("CONT-D") };
  const threadId = await createBase(home, labels); const rollout = await rolloutFor(home, threadId); const original = await backup(rollout, backups, `continued-${threadId}`); const records = await readRecords(rollout); const change = relocate(records, labels.A, labels.B, labels.C, "swap-unique"); const temp = `${rollout}.${crypto.randomUUID()}.tmp`; await fs.writeFile(temp, writeable(records), "utf8"); await fs.rename(temp, rollout);
  for (const item of labels.later) await turn(home, threadId, item); await inject(home, threadId, [labels.D]);
  const input = await probe(home, threadId, mock, "continued-final"); const ordered = [...labels.original, labels.A, labels.C, labels.B, ...labels.later, labels.D];
  const afterRecords = await readRecords(rollout); const result = { threadId, ordinalChange: change, expectedOrder: validOrder(input, ordered), positions: positions(input, ordered), laterTurnMarkersRecorded: labels.later.every((item) => afterRecords.some((record) => textOf(record).includes(item))), DRecord: summary(afterRecords.find((record) => textOf(record).includes(labels.D)), afterRecords) };
  assert.equal(result.expectedOrder, true); assert.equal(result.laterTurnMarkersRecorded, true); assert.equal(hash(await fs.readFile(original.path, "utf8")), original.sha256); await fs.copyFile(original.path, rollout); const restored = await probe(home, threadId, mock, "continued-restored"); result.restoration = { CAfterB: restored.indexOf(labels.B) < restored.indexOf(labels.C), DAbsent: !restored.includes(labels.D) }; return result;
}

async function ordinaryBoundary(home, backups, mock) {
  const labels = { original: [mark("EXCHANGE-1"), mark("EXCHANGE-2"), mark("EXCHANGE-3")], A: mark("UNUSED-A"), B: mark("UNUSED-B"), C: mark("BETWEEN-EXCHANGE-2-AND-3") };
  const client = new CodexAppServerClient(clientOptions(home)); let threadId; try { await client.start(); threadId = (await client.startPersistentThread({ cwd: workspace, approvalPolicy: "never", sandbox: "read-only", model: "mock-model" })).thread.id; for (const item of labels.original) { const started = await client.startTurn(threadId, item, { cwd: workspace, approvalPolicy: "never", sandbox: "read-only" }); await client.waitForNotification("turn/completed", (event) => event.params?.turn?.id === started.turn.id); } await client.injectItems(threadId, [{ type: "message", role: "assistant", content: [{ type: "output_text", text: labels.C }] }]); await client.materializeThread(threadId); } finally { await client.close(); }
  const rollout = await rolloutFor(home, threadId); const original = await backup(rollout, backups, `ordinary-${threadId}`); const records = await readRecords(rollout); const cIndex = records.findIndex((record) => textOf(record).includes(labels.C)); const anchor = records.findIndex((record) => textOf(record).includes(labels.original[2])); if (cIndex < 0 || anchor < 0) throw new Error("Could not find genuine C or the third ordinary exchange."); const cRecord = records[cIndex]; const anchorRecord = records[anchor]; records.splice(cIndex, 1); records.splice(anchor, 0, cRecord); const old = cRecord.ordinal; cRecord.ordinal = anchorRecord.ordinal; anchorRecord.ordinal = old; const temp = `${rollout}.${crypto.randomUUID()}.tmp`; await fs.writeFile(temp, writeable(records), "utf8"); await fs.rename(temp, rollout);
  const input = await probe(home, threadId, mock, "ordinary-boundary"); const result = { threadId, expectedOrder: validOrder(input, [labels.original[0], labels.original[1], labels.C, labels.original[2]]), positions: positions(input, [labels.original[0], labels.original[1], labels.C, labels.original[2]]), genuineC: summary(cRecord, records) }; assert.equal(result.expectedOrder, true); await fs.copyFile(original.path, rollout); const restored = await probe(home, threadId, mock, "ordinary-restored"); result.restoration = { CAfterThirdExchange: restored.indexOf(labels.original[2]) < restored.indexOf(labels.C) }; return result;
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kogknit-genuine-positional-")); const home = path.join(root, "codex-home"); const backups = path.join(root, "verified-backups"); await fs.mkdir(home); await fs.mkdir(backups); const mock = await mockProvider();
  try { await config(home, mock.url); const report = { methods: {} }; for (const method of ["physical-only", "swap-unique", "duplicate-control"]) report.methods[method] = (await compareMethod(home, backups, mock, method)).report; report.continuedConversation = await continuedThread(home, backups, mock); report.ordinaryExchangeBoundary = await ordinaryBoundary(home, backups, mock); console.log(JSON.stringify(report, null, 2)); }
  finally { await mock.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
}
main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
