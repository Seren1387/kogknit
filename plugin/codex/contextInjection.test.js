import assert from "node:assert/strict";
import test from "node:test";
import { createContextBlock } from "../context/contextBlocks.js";
import { createContextPackage } from "../context/contextPackages.js";
import { buildHistoricalReferenceItems, injectCodexPackage, isActiveWriterError } from "./contextInjection.js";

function mockFactory(state) {
  return () => ({
    async start() { state.starts += 1; }, async close() { state.closes += 1; },
    async startPersistentThread() { return { thread: { id: "new-thread" } }; },
    async resumeThread(id) { state.resumed.push(id); return { thread: { id } }; },
    async injectItems(id, items) { state.injected.push({ id, items }); return {}; },
    async materializeThread(id) { state.materialized.push(id); return { thread: { id } }; },
    async readThread(id) { state.read.push(id); return { thread: { id } }; },
    async listThreads() { return { data: [{ id: "new-thread" }, { id: "existing-thread" }] }; },
    async setThreadName(id, name) { state.named.push({ id, name }); return {}; },
  });
}

test("injects independently labelled package blocks into new and existing threads, then fresh-verifies", async () => {
  const pkg = createContextPackage({ title: "Reusable", blocks: [createContextBlock({ type: "user_prompt", originalContent: "prompt", source: { provider: "codex", conversationId: "one", messageId: "u" } }), createContextBlock({ type: "file_content", originalContent: "file data", source: { provider: "file", filePath: "C:/example.txt" } })] });
  const state = { starts: 0, closes: 0, resumed: [], injected: [], materialized: [], read: [], named: [] };
  const first = await injectCodexPackage({ contextPackage: pkg, threadName: "Kogknit — Reusable", clientFactory: mockFactory(state) });
  assert.equal(first.threadId, "new-thread"); assert.equal(first.created, true); assert.equal(first.itemCount, 2);
  assert.equal(first.persistence.readFound, true); assert.equal(first.persistence.appearsInList, true);
  assert.deepEqual(state.named[0], { id: "new-thread", name: "Kogknit — Reusable" });
  assert.equal(state.injected[0].items.length, 2); assert.match(state.injected[0].items[0].content[0].text, /HISTORICAL REFERENCE/);
  assert.match(state.injected[0].items[0].content[0].text, /prompt/);
  assert.match(state.injected[0].items[1].content[0].text, /file data/);
  const second = await injectCodexPackage({ contextPackage: pkg, threadId: "existing-thread", clientFactory: mockFactory(state) });
  assert.equal(second.created, false); assert.ok(state.resumed.includes("existing-thread")); assert.ok(state.materialized.filter((id) => id === "existing-thread").length >= 2);
  assert.equal(state.starts, state.closes);
});

test("labels writer conflicts safely and block materialization preserves provenance", () => {
  assert.equal(isActiveWriterError(new Error("thread is locked by an active writer")), true);
  const pkg = createContextPackage({ title: "Provenance", blocks: [createContextBlock({ originalContent: "fact", source: { provider: "codex", conversationId: "t", messageId: "m" } })] });
  const text = buildHistoricalReferenceItems(pkg)[0].content[0].text;
  assert.match(text, /conversation=t; message=m/);
  const split = buildHistoricalReferenceItems(createContextPackage({ title: "Large", blocks: [createContextBlock({ originalContent: "x".repeat(7_100) })] }));
  assert.equal(split.length, 3);
  assert.match(split[2].content[0].text, /chunk 3 of 3/);
});
