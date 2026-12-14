// Exercises API behavior with synthetic normalized sessions, never the user's real Codex history.

import assert from "node:assert/strict";
import test from "node:test";
import { createLocalApp } from "./localServer.js";

function makeExchange(index) {
  return {
    index,
    turnId: `turn-${index}`,
    startedAt: `2026-01-${String(index).padStart(2, "0")}T00:00:00.000Z`,
    latestActivityAt: null,
    incomplete: index === 3,
    userRequest: { id: `user-${index}`, text: `User request ${index}`, category: "user_request" },
    commentary: [{ id: `comment-${index}`, text: `Commentary ${index}`, category: "assistant_commentary" }],
    finalResponses: index === 3 ? [] : [{ id: `final-${index}`, text: `Final ${index}`, category: "assistant_final" }],
    assistantResponses: index === 3 ? [] : [{ id: `final-${index}`, text: `Final ${index}`, category: "assistant_final" }],
    fileChangeIds: [],
  };
}

function makeImportResult() {
  const exchanges = [makeExchange(1), makeExchange(2), makeExchange(3)];
  return {
    importedAt: "2026-01-04T00:00:00.000Z",
    sessions: [
      {
        externalThreadId: "main-thread",
        isSubagent: false,
        title: "Real title",
        createdAt: "2026-01-01T00:00:00.000Z",
        latestActivityAt: "2026-01-03T00:00:00.000Z",
        source: { kind: "vscode" },
        childThreadIds: ["child-thread"],
        conversation: { exchangeCount: exchanges.length, exchanges },
        models: [{ name: "test-model", turnIds: [] }],
        tokenUsage: { threadCumulative: { total_tokens: 42 } },
        fileChanges: [{ id: "change-1", path: "C:\\safe\\file.js", status: "completed",
          evidence: "file_change_event", changeType: "update", timestamp: "2026-01-02T00:00:00.000Z" }],
      },
      {
        externalThreadId: "child-thread",
        isSubagent: true,
        title: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        latestActivityAt: "2026-01-01T00:00:01.000Z",
        source: { kind: "subagent", detail: "guardian" },
        childThreadIds: [],
        conversation: { exchangeCount: 0, exchanges: [] },
        models: [], tokenUsage: {}, fileChanges: [],
      },
    ],
  };
}

async function withServer(app, callback) {
  const server = await new Promise((resolve) => {
    const listeningServer = app.listen(0, "127.0.0.1", () => resolve(listeningServer));
  });
  try {
    const address = server.address();
    await callback(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
}

test("local API fixes the project root, caches Codex, and supports exchange navigation", async () => {
  let importCount = 0;
  let projectReaderRoot = null;
  const app = createLocalApp({
    projectRoot: "C:\\authorized-project",
    projectReader: async (root) => {
      projectReaderRoot = root;
      return { project: { name: "authorized-project", rootPath: root, counts: { totalFiles: 0, totalSubfolders: 0 } },
        rootFolder: { id: ".", files: [], folders: [], counts: {} } };
    },
    importSessions: async () => { importCount += 1; return makeImportResult(); },
  });

  await withServer(app, async (baseUrl) => {
    const projectResponse = await fetch(`${baseUrl}/api/project?path=C:%5CWindows`);
    assert.equal(projectResponse.status, 200);
    assert.equal(projectReaderRoot.endsWith("authorized-project"), true);

    const list = await (await fetch(`${baseUrl}/api/codex/conversations`)).json();
    assert.equal(list.count, 1);
    assert.equal(list.conversations[0].subagents[0].source.detail, "guardian");

    const range = await (await fetch(`${baseUrl}/api/codex/conversations/main-thread?mode=range&start=2&end=3`)).json();
    assert.deepEqual(range.selection.exchanges.map((exchange) => exchange.index), [2, 3]);
    assert.equal(range.selection.exchanges[1].incomplete, true);
    assert.equal("diff" in range.conversation.recentFileChanges[0], false);
    assert.equal(importCount, 1);

    const missing = await fetch(`${baseUrl}/api/codex/conversations/missing-thread`);
    assert.equal(missing.status, 404);
    const unrestricted = await fetch(`${baseUrl}/api/file?path=C:%5CWindows%5CSystem32`);
    assert.equal(unrestricted.status, 404);

    const refreshed = await fetch(`${baseUrl}/api/codex/refresh`, { method: "POST" });
    assert.equal(refreshed.status, 200);
    assert.equal(importCount, 2);
  });
});

test("saved context transfer accepts ordered browser blocks and uses only the fixed local project", async () => {
  let received = null;
  const app = createLocalApp({
    projectRoot: "C:\\authorized-project",
    importSessions: async () => makeImportResult(),
    injectCodexPackage: async (input) => {
      received = input;
      return { threadId: "disposable-native-thread", itemCount: 2,
        persistence: { readFound: true, resumed: true, appearsInList: true } };
    },
  });
  const saved = {
    title: "Release decisions",
    blocks: [
      { id: "first", type: "prompt", originalContent: "First selected prompt", workingContent: null, source: { provider: "Codex", conversationId: "original", presentation: { private: "not transferred" } } },
      { id: "second", type: "response", originalContent: "Old response", workingContent: "Edited selected response", source: { provider: "Codex", exchangeIndex: 2 } },
    ],
  };
  await withServer(app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/codex/transfers/new`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(saved) });
    const body = await response.json();
    assert.equal(response.status, 201);
    assert.equal(body.threadId, "disposable-native-thread");
    assert.equal(body.title, "Kogknit — Release decisions");
    assert.equal(body.transferredBlockCount, 2);
    assert.equal(body.persistence.appearsInAppServerList, true);
  });
  assert.equal(received.threadName, "Kogknit — Release decisions");
  assert.equal(received.clientOptions.cwd.endsWith("authorized-project"), true);
  assert.deepEqual(received.contextPackage.blocks.map((block) => block.id), ["first", "second"]);
  assert.equal(received.contextPackage.blocks[1].workingContent, "Edited selected response");
  assert.equal("presentation" in received.contextPackage.blocks[0].source, false);
  assert.equal(saved.blocks[1].workingContent, "Edited selected response");
});

test("saved context transfer rejects malformed payloads before native injection", async () => {
  let called = false;
  const app = createLocalApp({ importSessions: async () => makeImportResult(), injectCodexPackage: async () => { called = true; } });
  await withServer(app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/codex/transfers/new`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Bad", blocks: [{ type: "unknown", originalContent: "x" }] }) });
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /unsupported type/);
  });
  assert.equal(called, false);
});

test("saved context transfer reports an already-created thread when persistence verification fails", async () => {
  const app = createLocalApp({ importSessions: async () => makeImportResult(), injectCodexPackage: async () => ({
    threadId: "created-before-verification-failed", itemCount: 1, persistence: { readFound: false, resumed: false },
  }) });
  await withServer(app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/codex/transfers/new`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Retry safely", blocks: [{ id: "one", type: "prompt", originalContent: "selected text", workingContent: null }] }) });
    const body = await response.json();
    assert.equal(response.status, 502);
    assert.equal(body.threadId, "created-before-verification-failed");
  });
});

test("existing conversation append preserves the thread and rejects stale, positional, or trimming plans", async () => {
  const calls = [];
  const app = createLocalApp({ importSessions: async () => makeImportResult(), injectCodexPackage: async (input) => {
    calls.push(input); return { threadId: input.threadId, created: false, itemCount: 1, persistence: { readFound: true, resumed: true, appearsInList: false } };
  } });
  const valid = { title: "Append report", blocks: [{ id: "context", type: "manual_text", originalContent: "APPENDED-CONTEXT", workingContent: null }], modificationPlan: {
    destinationConversationId: "main-thread", originalExchangeIds: ["1", "2", "3"], previewLatestActivityAt: "2026-01-03T00:00:00.000Z", insertionPosition: 3, excluded: {},
  } };
  await withServer(app, async (baseUrl) => {
    const appended = await fetch(`${baseUrl}/api/codex/transfers/existing`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(valid) });
    const result = await appended.json();
    assert.equal(appended.status, 201); assert.equal(result.operation, "append"); assert.equal(result.threadId, "main-thread");
    const positional = await fetch(`${baseUrl}/api/codex/transfers/existing`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...valid, modificationPlan: { ...valid.modificationPlan, insertionPosition: 2 } }) });
    assert.equal(positional.status, 422);
    const trimmed = await fetch(`${baseUrl}/api/codex/transfers/existing`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...valid, modificationPlan: { ...valid.modificationPlan, excluded: { "1:prompt:main": true } } }) });
    assert.equal(trimmed.status, 422);
    const stale = await fetch(`${baseUrl}/api/codex/transfers/existing`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...valid, modificationPlan: { ...valid.modificationPlan, originalExchangeIds: ["1"], insertionPosition: 1 } }) });
    assert.equal(stale.status, 409);
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].threadId, "main-thread");
  assert.equal(calls[0].contextPackage.blocks[0].originalContent, "APPENDED-CONTEXT");
});

test("direct existing append injects only the selected saved blocks without a preview plan", async () => {
  const calls = [];
  const app = createLocalApp({ importSessions: async () => makeImportResult(), injectCodexPackage: async (input) => {
    calls.push(input); return { threadId: input.threadId, created: false, itemCount: input.contextPackage.blocks.length,
      persistence: { readFound: true, resumed: true, appearsInList: false } };
  } });
  const selected = { title: "Only selected context", destinationConversationId: "main-thread", blocks: [
    { id: "first", type: "manual_text", originalContent: "DIRECT-ONE", workingContent: null },
    { id: "second", type: "response", originalContent: "DIRECT-TWO", workingContent: null },
  ] };
  await withServer(app, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/codex/transfers/existing/append`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(selected) });
    const body = await response.json();
    assert.equal(response.status, 201); assert.equal(body.operation, "append"); assert.equal(body.threadId, "main-thread");
    assert.equal(body.created, false); assert.equal(body.incomingBlockCount, 2);
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].threadId, "main-thread");
  assert.deepEqual(calls[0].contextPackage.blocks.map((block) => block.originalContent), ["DIRECT-ONE", "DIRECT-TWO"]);
});
