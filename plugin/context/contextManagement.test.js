import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { importCodexSessions } from "../importers/codex/importCodexSessions.js";
import { createContextBlock, createFileContextBlock } from "./contextBlocks.js";
import { selectContextBlocks } from "./contextSelection.js";
import { createContextPackage, listContextPackages, loadContextPackage, saveContextPackage } from "./contextPackages.js";
import { cropContextBlock, editContextBlock, mergeContextPackages } from "./contextEdits.js";

function block(text, type = "manual_text") { return createContextBlock({ type, originalContent: text, source: { provider: "test" } }); }

test("selects arbitrary exchanges, messages and file diffs into independent blocks", () => {
  const user = { id: "u1", role: "user", text: "original prompt", timestamp: "2026-01-01" };
  const final = { id: "a1", role: "assistant", category: "assistant_final", text: "original answer", timestamp: "2026-01-01" };
  const report = { id: "a2", role: "assistant", category: "assistant_report", text: "useful report", timestamp: "2026-01-01" };
  const session = { provider: "codex", externalThreadId: "thread", messages: [user, final, report], fileChanges: [{ id: "f1", path: "src/app.js", changeType: "update", status: "completed", evidence: "tool", diff: "- old\n+ new" }], conversation: { exchanges: [{ userRequest: user, finalResponses: [final], fileChangeIds: ["f1"] }] } };
  const range = selectContextBlocks(session, { selection: { mode: "range", start: 1, end: 1 } });
  assert.deepEqual(range.map((item) => item.type), ["user_prompt", "agent_response", "file_activity", "diff"]);
  const individual = selectContextBlocks(session, { includeExchanges: false, messageIds: ["a2"] });
  assert.equal(individual[0].originalContent, "useful report");
});

test("package edits and file snapshots do not alter their sources", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "kogknit-context-test-"));
  try {
    const sourcePath = path.join(root, "source.txt"); await fs.writeFile(sourcePath, "alpha red banana omega");
    const hashBefore = crypto.createHash("sha256").update(await fs.readFile(sourcePath)).digest("hex");
    const fileBlock = await createFileContextBlock(sourcePath);
    let pkg = createContextPackage({ title: "Editable", blocks: [fileBlock, block("manual evidence")] });
    pkg = cropContextBlock(pkg, fileBlock.id, 6, 16);
    pkg = editContextBlock(pkg, fileBlock.id, "blue banana");
    assert.equal(pkg.blocks[0].originalContent, "alpha red banana omega");
    assert.equal(pkg.blocks[0].workingContent, "blue banana");
    const hashAfter = crypto.createHash("sha256").update(await fs.readFile(sourcePath)).digest("hex"); assert.equal(hashAfter, hashBefore);
    const saved = await saveContextPackage(path.join(root, "packages"), pkg);
    const loaded = await loadContextPackage(path.join(root, "packages"), saved.contextPackage.id);
    assert.equal(loaded.blocks[0].workingContent, "blue banana");
    assert.equal((await listContextPackages(path.join(root, "packages"))).length, 1);
    const merged = mergeContextPackages({ title: "Merged", packages: [loaded, createContextPackage({ title: "Other", blocks: [block("second conversation", "agent_response")] })] });
    assert.equal(merged.blocks.length, 3); assert.notEqual(merged.id, loaded.id);
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test("Kogknit backups are excluded while native rollouts remain importable", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "kogknit-discovery-test-"));
  try {
    const sessions = path.join(home, "sessions", "2026", "01", "01"); await fs.mkdir(sessions, { recursive: true });
    const native = JSON.stringify({ type: "session_meta", payload: { id: "native-thread", timestamp: "2026-01-01T00:00:00Z" } }) + "\n";
    await fs.writeFile(path.join(sessions, "rollout-native.jsonl"), native);
    await fs.writeFile(path.join(sessions, "rollout-experiment.jsonl"), native.replace('"native-thread"', '"experiment-thread", "originator":"kogknit"'));
    await fs.writeFile(path.join(sessions, "rollout-native.jsonl.kogknit-before-crop.bak.jsonl"), native.replace("native-thread", "backup-thread"));
    await fs.writeFile(path.join(sessions, "rollout-other.backup.jsonl"), native.replace("native-thread", "backup-two"));
    const imported = await importCodexSessions({ codexHome: home });
    assert.equal(imported.statistics.discoveredRolloutFiles, 2);
    assert.equal(imported.statistics.experimentalSessions, 1);
    assert.equal(imported.sessions.length, 2);
    const filtered = await importCodexSessions({ codexHome: home, includeExperimental: false });
    assert.deepEqual(filtered.sessions.map((session) => session.externalThreadId), ["native-thread"]);
  } finally { await fs.rm(home, { recursive: true, force: true }); }
});
