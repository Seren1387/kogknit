// End-to-end no-model proof for the saved-context endpoint. It uses an
// isolated CODEX_HOME, so its disposable thread never touches the user's
// normal Codex history, credentials, or configuration.

import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createLocalApp } from "../server/localServer.js";

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function withServer(app, callback) {
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  try { await callback(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
}

async function startLocalMockProvider() {
  // Injection intentionally makes no model request. This server is present so
  // the isolated Codex configuration can never route a future accidental turn
  // to a real provider.
  const server = http.createServer((_request, response) => {
    response.writeHead(500, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { message: "No model turns are allowed in this transfer test." } }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

async function main() {
  const codexHome = await fs.mkdtemp(path.join(os.tmpdir(), "kogknit-transfer-codex-home-"));
  const mock = await startLocalMockProvider();
  try {
    await fs.writeFile(path.join(codexHome, "config.toml"), [
      'model = "mock-model"', 'model_provider = "mock_provider"', 'approval_policy = "never"', 'sandbox_mode = "read-only"', "",
      "[model_providers.mock_provider]", 'name = "Kogknit no-model transfer test"', `base_url = "${mock.url}/v1"`, 'wire_api = "responses"',
    ].join("\n"), "utf8");
    const app = createLocalApp({ projectRoot: workspace, codexClientOptions: {
      experimentalApi: true,
      env: { CODEX_HOME: codexHome, CODEX_APP_SERVER_DISABLE_MANAGED_CONFIG: "1", OPENAI_API_KEY: "", CODEX_API_KEY: "" },
    } });
    await withServer(app, async (baseUrl) => {
      const source = { title: "Disposable transfer proof", blocks: [
        { id: "second-in-source", type: "response", originalContent: "SECOND: assistant response", workingContent: null, source: { provider: "Codex", conversationId: "synthetic" } },
        { id: "first-after-reorder", type: "prompt", originalContent: "FIRST: user prompt after reordering", workingContent: null, source: { provider: "Codex", conversationId: "synthetic" } },
        { id: "edited", type: "manual_text", originalContent: "obsolete", workingContent: "THIRD: edited manual context", source: { provider: "manual" } },
      ] };
      const response = await fetch(`${baseUrl}/api/codex/transfers/new`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(source) });
      const result = await response.json();
      assert.equal(response.status, 201, result.error);
      assert.equal(result.title, "Kogknit — Disposable transfer proof");
      assert.equal(result.transferredBlockCount, source.blocks.length);
      assert.ok(result.threadId);
      assert.equal(result.persistence.readFound, true);
      assert.equal(result.persistence.resumed, true);
      console.log(JSON.stringify({ success: true, modelTurnsStarted: 0, threadId: result.threadId, title: result.title,
        blockOrder: source.blocks.map((block) => block.id), persistence: result.persistence }, null, 2));
    });
  } finally {
    await mock.close();
    // App Server closes before this point, but Windows can hold a SQLite file
    // handle briefly after process exit. Node retries only this known temp dir.
    await fs.rm(codexHome, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
}

main().catch((error) => { console.error(error.stack || error.message); process.exitCode = 1; });
