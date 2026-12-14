// Runs the local Codex importer, prints safe summaries, and hosts dependency-free synthetic tests.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  getConversationPage,
  importCodexSessions,
  selectConversationExchanges,
} from "../plugin/importers/codex/importCodexSessions.js";
import { readJsonl } from "../plugin/importers/codex/readJsonl.js";

/** Read a named command-line option while allowing flags with no following value. */
function getOption(argumentsList, optionName) {
  const index = argumentsList.indexOf(optionName);
  if (index === -1) return null;
  const value = argumentsList[index + 1];
  return value && !value.startsWith("--") ? value : "";
}

/** Format byte counts without introducing another package dependency. */
function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "unknown";
  const units = ["B", "KiB", "MiB", "GiB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(unitIndex === 0 ? 0 : 2)} ${units[unitIndex]}`;
}

/** Keep explicit conversation previews readable and bounded. */
function makePreview(text, maximumLength = 180) {
  const singleLine = String(text ?? "").replace(/\s+/g, " ").trim();
  return singleLine.length <= maximumLength
    ? singleLine
    : `${singleLine.slice(0, maximumLength - 3)}...`;
}

/** Return the latest cumulative total without adding cumulative records together. */
function formatTokenTotal(session) {
  const total = session.tokenUsage?.threadCumulative?.total_tokens;
  return Number.isFinite(total) ? total.toLocaleString() : "unavailable";
}

/** Print aggregate results and one compact block per imported session. */
function printOverview(importResult) {
  const { statistics } = importResult;
  console.log("\nKogknit Codex importer\n");
  console.log(`Codex home:               ${importResult.storage.codexHome}`);
  console.log(`Discovered rollouts:      ${statistics.discoveredRolloutFiles}`);
  console.log(`Stored rollout size:      ${formatBytes(statistics.discoveredBytes)}`);
  console.log(`Imported sessions:        ${statistics.importedSessions}`);
  console.log(`Main conversations:       ${statistics.mainConversations}`);
  console.log(`Subagent sessions:        ${statistics.subagentSessions}`);
  console.log(`Parsed records:           ${statistics.totalParsedRecords.toLocaleString()}`);
  console.log(`Duplicate records skipped:${statistics.duplicateRecords.toLocaleString().padStart(8)}`);
  console.log(`Malformed records:        ${statistics.malformedRecords}`);
  console.log(`Incomplete final records: ${statistics.incompleteFinalRecords}`);
  console.log(`Sessions with titles:     ${statistics.sessionsWithTitles}`);
  console.log(`User messages:            ${statistics.userMessages}`);
  console.log(`Assistant messages:       ${statistics.assistantMessages}`);
  console.log(`Conversation exchanges:   ${statistics.conversationExchanges}`);
  console.log(`Separated context events: ${statistics.contextEvents}`);
  console.log(`Completed file changes:   ${statistics.completedFileChanges}`);
  console.log(`Unmatched edit attempts:  ${statistics.attemptedFileChanges}`);
  console.log(`Explicitly failed edits:  ${statistics.failedFileChanges}`);
  console.log(`Distinct modified files:  ${statistics.distinctModifiedFiles}`);

  for (const session of importResult.sessions) {
    const userMessages = session.messages.filter((message) => message.role === "user").length;
    const assistantMessages = session.messages.filter((message) => message.role === "assistant").length;
    const models = session.models.map((model) => model.name).join(", ") || "unknown";
    const roots = session.candidateProjects.map((candidate) => candidate.path).join("; ") || "none";

    console.log("\n---");
    console.log(`Title:        ${session.title ?? "(title unavailable)"}`);
    console.log(`Thread ID:    ${session.externalThreadId ?? "unknown"}`);
    console.log(`Relationship: ${session.isSubagent ? `subagent of ${session.parentThreadId ?? session.owningSessionId}` : "main conversation"}`);
    console.log(`Created:      ${session.createdAt ?? "unknown"}`);
    console.log(`Last active:  ${session.latestActivityAt ?? "unknown"}`);
    console.log(`Started in:   ${session.cwd ?? "unknown"}`);
    console.log(`Projects:     ${roots}`);
    console.log(`Models:       ${models}`);
    console.log(`Messages:     ${userMessages} user, ${assistantMessages} assistant, ${session.conversation.exchangeCount} exchanges`);
    const completedChanges = session.fileChanges.filter((change) => change.status === "completed").length;
    const attemptedChanges = session.fileChanges.filter((change) => change.status === "attempted").length;
    console.log(`File changes: ${completedChanges} completed, ${attemptedChanges} unmatched attempts`);
    console.log(`Token usage:  ${formatTokenTotal(session)} cumulative tokens`);
  }

  console.log("\nInspect one session with:");
  console.log("  npm run inspect:codex -- <thread-id>\n");
}

/** Find an exact or unambiguous prefix match for a requested thread ID. */
function findRequestedSession(sessions, requestedId) {
  const exact = sessions.find((session) => session.externalThreadId === requestedId);
  if (exact) return exact;
  const prefixMatches = sessions.filter((session) => session.externalThreadId?.startsWith(requestedId));
  return prefixMatches.length === 1 ? prefixMatches[0] : null;
}

/** Render full text only after an explicit local --full-text request. */
function displayText(text, fullText) {
  return fullText ? String(text ?? "") : makePreview(text);
}

/** Print one complete exchange while keeping commentary distinct from final responses. */
function printExchange(exchange, options) {
  console.log(`\nExchange ${exchange.index} | turn ${exchange.turnId ?? "unknown"} | ${exchange.startedAt ?? "unknown"}`);

  if (!options.finalOnly) {
    console.log(`  USER: ${displayText(exchange.userRequest.text, options.fullText)}`);
  }

  if (options.userOnly) return;

  if (!options.finalOnly) {
    for (const commentary of exchange.commentary) {
      console.log(`  COMMENTARY: ${displayText(commentary.text, options.fullText)}`);
    }
  }

  const responses = options.finalOnly ? exchange.finalResponses : exchange.assistantResponses;
  for (const response of responses) {
    const label = response.category === "assistant_final" ? "FINAL" : "ASSISTANT";
    console.log(`  ${label}: ${displayText(response.text, options.fullText)}`);
  }

  if (responses.length === 0) {
    console.log(options.finalOnly ? "  (no final response recorded)" : "  (no assistant response recorded)");
  }
}

/** Print explicitly selected conversation exchanges and optional recent edit evidence. */
function printSessionInspection(session, options) {
  console.log("\nCodex session inspection\n");
  console.log(`Title:              ${session.title ?? "(title unavailable)"}`);
  console.log(`Thread ID:          ${session.externalThreadId ?? "unknown"}`);
  console.log(`Owning session ID:  ${session.owningSessionId ?? "unknown"}`);
  console.log(`Parent thread ID:   ${session.parentThreadId ?? "none"}`);
  console.log(`Child thread IDs:   ${session.childThreadIds.join(", ") || "none"}`);
  console.log(`Source:             ${session.source.kind}${session.source.detail ? ` (${session.source.detail})` : ""}`);
  console.log(`CLI version:        ${session.cliVersion ?? "unknown"}`);
  console.log(`Created:            ${session.createdAt ?? "unknown"}`);
  console.log(`Latest activity:    ${session.latestActivityAt ?? "unknown"}`);
  console.log(`Starting directory: ${session.cwd ?? "unknown"}`);
  console.log(`Workspace roots:    ${session.workspaceRoots.join("; ") || "none recorded"}`);
  console.log(`Models:             ${session.models.map((model) => model.name).join(", ") || "unknown"}`);
  console.log(`Cumulative tokens:  ${formatTokenTotal(session)}`);
  console.log(`Compactions:        ${session.compactionCount}`);
  console.log(`Exchanges:          ${session.conversation.exchangeCount}`);
  console.log(`Context events:     ${session.contextEvents.length}`);
  console.log(`Internal prompts:   ${session.internalInstructions.length}`);

  console.log("\nCandidate project roots:");
  if (session.candidateProjects.length === 0) {
    console.log("  (none detected)");
  } else {
    for (const candidate of session.candidateProjects) {
      console.log(`  - ${candidate.path} [${candidate.confidence}; ${candidate.evidenceTypes.join(", ")}]`);
    }
  }

  console.log("\nConversation selection:");
  if (options.selection.exchanges.length === 0) {
    console.log("  (no exchanges in the selected range)");
  } else {
    console.log(`  Showing exchanges ${options.selection.start}-${options.selection.end} of ${options.selection.total}`);
    for (const exchange of options.selection.exchanges) {
      printExchange(exchange, options);
    }
  }

  if (options.recentChanges > 0) {
    console.log(`\nMost recent ${options.recentChanges} file-change records:`);
    const changes = [...session.fileChanges]
      .sort((left, right) => String(right.completedAt ?? right.timestamp ?? "").localeCompare(String(left.completedAt ?? left.timestamp ?? "")))
      .slice(0, options.recentChanges);
    if (changes.length === 0) console.log("  (none recorded)");
    for (const change of changes) {
      console.log(`  - [${change.status}; ${change.evidence}] ${change.path}`);
    }
  } else {
    console.log("\nRecorded modified file paths:");
    if (session.modifiedFilePaths.length === 0) {
      console.log("  (none recorded)");
    } else {
      for (const filePath of session.modifiedFilePaths) console.log(`  - ${filePath}`);
    }
  }

  if (!options.fullText) {
    console.log("\nText is shortened. Add --full-text to display complete selected local messages.");
  }
  console.log("Diffs, source bodies, raw commands, and tool output are intentionally not printed.\n");
}

/** Write a JSONL fixture, optionally adding malformed and incomplete trailing records. */
async function writeJsonlFixture(filePath, records, options = {}) {
  const lines = records.map((record) => JSON.stringify(record));
  if (options.malformedLine) lines.push(options.malformedLine);
  let content = `${lines.join("\r\n")}\r\n`;
  if (options.incompleteTail) content += options.incompleteTail;
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  await fs.promises.writeFile(filePath, content, "utf8");
}

/**
 * Exercise reader and importer edge cases without touching the real Codex home.
 * The temporary fixture is always removed, including when an assertion fails.
 */
async function runSyntheticTests() {
  const temporaryRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), "kogknit-codex-importer-test-"));

  try {
    const genericReaderFile = path.join(temporaryRoot, "reader-test.jsonl");
    await fs.promises.writeFile(
      genericReaderFile,
      `${JSON.stringify({ ordinal: 1, text: "Unicode: こんにちは 🧶" })}\r\n{bad json}\r\n{"unfinished":`,
      "utf8",
    );
    const readerResult = await readJsonl(genericReaderFile);
    assert.equal(readerResult.stats.parsedRecords, 1);
    assert.equal(readerResult.stats.malformedRecords, 1);
    assert.equal(readerResult.stats.incompleteFinalRecords, 1);
    assert.match(readerResult.records[0].text, /こんにちは/);

    const codexHome = path.join(temporaryRoot, ".codex");
    const sessionsDirectory = path.join(codexHome, "sessions", "2026", "12", "06");
    const projectRoot = path.join(temporaryRoot, "starting-project");
    const outsideProject = path.join(temporaryRoot, "outside-project");
    const changedFile = path.join(outsideProject, "src", "unicode.js");
    const historicalFile = path.join(outsideProject, "src", "historical.js");
    const failedFile = path.join(outsideProject, "src", "failed.js");
    const ambiguousFile = path.join(outsideProject, "src", "ambiguous.js");
    const attachmentPath = path.join(codexHome, "attachments", "fixture", "Pasted text.txt");
    await fs.promises.mkdir(path.dirname(changedFile), { recursive: true });
    await fs.promises.mkdir(projectRoot, { recursive: true });
    await fs.promises.writeFile(path.join(outsideProject, "package.json"), "{}", "utf8");
    await fs.promises.mkdir(path.dirname(attachmentPath), { recursive: true });
    await fs.promises.writeFile(
      attachmentPath,
      "Preserve this complete pasted request, including its final sentence.",
      "utf8",
    );

    const mainId = "11111111-1111-4111-8111-111111111111";
    const childId = "22222222-2222-4222-8222-222222222222";
    const archivedId = "44444444-4444-4444-8444-444444444444";
    const turnId = "33333333-3333-4333-8333-333333333333";
    const secondTurnId = "55555555-5555-4555-8555-555555555555";
    const thirdTurnId = "66666666-6666-4666-8666-666666666666";
    const mainRecords = [
      {
        timestamp: "2026-12-06T00:00:00.000Z",
        ordinal: 1,
        type: "session_meta",
        payload: {
          id: mainId,
          session_id: mainId,
          cwd: projectRoot,
          source: "vscode",
          originator: "codex_vscode",
          cli_version: "test-version",
          model_provider: "openai",
        },
      },
      {
        timestamp: "2026-12-06T00:00:01.000Z",
        ordinal: 2,
        type: "event_msg",
        payload: { type: "task_started", turn_id: turnId },
      },
      {
        timestamp: "2026-12-06T00:00:02.000Z",
        ordinal: 3,
        type: "turn_context",
        payload: { turn_id: turnId, model: "codex-test", cwd: projectRoot, workspace_roots: [projectRoot] },
      },
      {
        timestamp: "2026-12-06T00:00:03.000Z",
        ordinal: 4,
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Fix the Unicode 🧶 file" }] },
      },
      {
        timestamp: "2026-12-06T00:00:03.500Z",
        ordinal: 5,
        type: "event_msg",
        payload: { type: "item_completed", turn_id: turnId, item: { type: "UserMessage", id: "user-1", content: [{ type: "text", text: "Fix the Unicode 🧶 file" }] } },
      },
      {
        timestamp: "2026-12-06T00:00:04.000Z",
        ordinal: 6,
        type: "response_item",
        payload: { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "Updated safely." }] },
      },
      {
        timestamp: "2026-12-06T00:00:04.500Z",
        ordinal: 7,
        type: "event_msg",
        payload: { type: "item_completed", turn_id: turnId, item: { type: "AgentMessage", id: "assistant-1", phase: "final_answer", text: "Updated safely." } },
      },
      {
        timestamp: "2026-12-06T00:00:05.000Z",
        ordinal: 8,
        type: "response_item",
        payload: { type: "custom_tool_call", name: "apply_patch", call_id: "patch-1", input: `*** Begin Patch\n*** Update File: ${changedFile}\n*** End Patch` },
      },
      {
        timestamp: "2026-12-06T00:00:05.500Z",
        ordinal: 9,
        type: "response_item",
        payload: { type: "custom_tool_call_output", call_id: "patch-1", output: "success" },
      },
      {
        timestamp: "2026-12-06T00:00:06.000Z",
        ordinal: 10,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: turnId,
          item: {
            type: "FileChange",
            id: "change-1",
            changes: {
              [changedFile]: { type: "update", unified_diff: "@@ sanitized synthetic diff @@" },
            },
          },
        },
      },
      {
        timestamp: "2026-12-06T00:00:07.000Z",
        ordinal: 11,
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage: { total_tokens: 100 } } },
      },
      {
        timestamp: "2026-12-06T00:00:08.000Z",
        ordinal: 12,
        type: "event_msg",
        payload: { type: "token_count", info: { total_token_usage: { total_tokens: 200 } } },
      },
      {
        timestamp: "2026-12-06T00:00:09.000Z",
        ordinal: 13,
        type: "token_usage_record",
        payload: {
          response_id: "response-1",
          turn_id: turnId,
          usage: { total_tokens: 50 },
          turn_token_usage: { total_tokens: 250 },
          thread_token_usage: { total_tokens: 250 },
        },
      },
      {
        timestamp: "2026-12-06T00:00:09.000Z",
        ordinal: 13,
        type: "token_usage_record",
        payload: {
          response_id: "response-1",
          turn_id: turnId,
          usage: { total_tokens: 50 },
          turn_token_usage: { total_tokens: 250 },
          thread_token_usage: { total_tokens: 250 },
        },
      },
      {
        timestamp: "2026-12-06T00:00:10.000Z",
        type: "future_record_type",
        payload: { type: "future_payload_type" },
      },
      {
        timestamp: "2026-12-06T00:00:11.000Z",
        ordinal: 14,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: turnId },
      },
      {
        timestamp: "2026-12-06T00:00:12.000Z",
        ordinal: 15,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<environment_context><cwd>C:\\\\injected-only</cwd></environment_context>" }],
        },
      },
      {
        timestamp: "2026-12-06T00:00:12.100Z",
        ordinal: 15.1,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: `<external_ide_context>Open tab: ${attachmentPath}</external_ide_context>` }],
        },
      },
      {
        timestamp: "2026-12-06T00:00:12.200Z",
        ordinal: 15.2,
        type: "response_item",
        payload: {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "<recommended_plugins>Example</recommended_plugins>\n<environment_context><cwd>C:\\\\injected-only</cwd></environment_context>" }],
        },
      },
      {
        timestamp: "2026-12-06T00:00:13.000Z",
        ordinal: 16,
        type: "event_msg",
        payload: { type: "task_started", turn_id: secondTurnId },
      },
      {
        timestamp: "2026-12-06T00:00:14.000Z",
        ordinal: 17,
        type: "turn_context",
        payload: { turn_id: secondTurnId, model: "codex-test", cwd: projectRoot },
      },
      {
        timestamp: "2026-12-06T00:00:15.000Z",
        ordinal: 18,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: secondTurnId,
          item: {
            type: "UserMessage",
            id: "user-2",
            content: [{
              type: "text",
              text: "# Context from my IDE setup:\n\n## Active file: src/app.js\n\n## My request for Codex:\nKeep this entire real request.\nDo not lose this second line.",
            }],
          },
        },
      },
      {
        timestamp: "2026-12-06T00:00:16.000Z",
        ordinal: 19,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: secondTurnId,
          item: { type: "AgentMessage", id: "assistant-commentary-2", phase: "commentary", text: "Inspecting the relevant files." },
        },
      },
      {
        timestamp: "2026-12-06T00:00:17.000Z",
        ordinal: 20,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: secondTurnId,
          item: { type: "AgentMessage", id: "assistant-final-2", phase: "final_answer", text: "The second request is complete." },
        },
      },
      {
        timestamp: "2026-12-06T00:00:18.000Z",
        ordinal: 21,
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "apply_patch",
          call_id: "patch-historical-success",
          input: `*** Begin Patch\n*** Update File: ${historicalFile}\n*** End Patch`,
        },
      },
      {
        timestamp: "2026-12-06T00:00:18.500Z",
        ordinal: 22,
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "patch-historical-success",
          output: JSON.stringify({ output: `Success. Updated the following files:\nM ${historicalFile}\n` }),
        },
      },
      {
        timestamp: "2026-12-06T00:00:19.000Z",
        ordinal: 23,
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "apply_patch",
          call_id: "patch-explicit-failure",
          input: `*** Begin Patch\n*** Update File: ${failedFile}\n*** End Patch`,
        },
      },
      {
        timestamp: "2026-12-06T00:00:19.500Z",
        ordinal: 24,
        type: "response_item",
        payload: {
          type: "custom_tool_call_output",
          call_id: "patch-explicit-failure",
          output: "apply_patch verification failed: failed to find expected lines",
        },
      },
      {
        timestamp: "2026-12-06T00:00:20.000Z",
        ordinal: 25,
        type: "response_item",
        payload: {
          type: "custom_tool_call",
          name: "apply_patch",
          call_id: "patch-ambiguous",
          input: `*** Begin Patch\n*** Update File: ${ambiguousFile}\n*** End Patch`,
        },
      },
      {
        timestamp: "2026-12-06T00:00:20.500Z",
        ordinal: 26,
        type: "response_item",
        payload: { type: "custom_tool_call_output", call_id: "patch-ambiguous", output: "tool returned" },
      },
      {
        timestamp: "2026-12-06T00:00:21.000Z",
        ordinal: 27,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: secondTurnId },
      },
      {
        timestamp: "2026-12-06T00:00:22.000Z",
        ordinal: 28,
        type: "event_msg",
        payload: { type: "task_started", turn_id: thirdTurnId },
      },
      {
        timestamp: "2026-12-06T00:00:23.000Z",
        ordinal: 29,
        type: "event_msg",
        payload: {
          type: "item_completed",
          turn_id: thirdTurnId,
          item: {
            type: "UserMessage",
            id: "user-3",
            content: [{
              type: "text",
              text: `# Files pasted by the user:\n\n## Pasted request: ${attachmentPath}\n\nPasted text contains the user's request.`,
            }],
          },
        },
      },
      {
        timestamp: "2026-12-06T00:00:24.000Z",
        ordinal: 30,
        type: "event_msg",
        payload: { type: "task_complete", turn_id: thirdTurnId },
      },
    ];

    const childRecords = [
      {
        timestamp: "2026-12-06T00:01:00.000Z",
        ordinal: 1,
        type: "session_meta",
        payload: {
          id: childId,
          session_id: mainId,
          parent_thread_id: mainId,
          cwd: projectRoot,
          source: { subAgent: { other: "test-agent" } },
          cli_version: "test-version",
        },
      },
      {
        timestamp: "2026-12-06T00:01:01.000Z",
        ordinal: 2,
        type: "event_msg",
        payload: {
          type: "item_completed",
          item: { type: "UserMessage", id: "guardian-instruction", content: [{ type: "text", text: "Review the parent task internally." }] },
        },
      },
      {
        timestamp: "2026-12-06T00:01:02.000Z",
        ordinal: 3,
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Subagent result" }] },
      },
    ];
    const archivedRecords = [
      {
        timestamp: "2026-11-01T00:00:00.000Z",
        ordinal: 1,
        type: "session_meta",
        payload: {
          id: archivedId,
          session_id: archivedId,
          cwd: projectRoot,
          source: "vscode",
          cli_version: "older-test-version",
        },
      },
    ];

    await writeJsonlFixture(
      path.join(sessionsDirectory, `rollout-test-${mainId}.jsonl`),
      mainRecords,
    );
    await writeJsonlFixture(
      path.join(sessionsDirectory, `rollout-test-${childId}.jsonl`),
      childRecords,
      { malformedLine: "{malformed child line}", incompleteTail: "{\"unfinished\":" },
    );
    await writeJsonlFixture(
      path.join(codexHome, "archived_sessions", `rollout-test-${archivedId}.jsonl`),
      archivedRecords,
    );
    await fs.promises.writeFile(
      path.join(codexHome, "session_index.jsonl"),
      `${JSON.stringify({ id: mainId, thread_name: "Synthetic main session", updated_at: "2026-12-06T00:00:00.000Z" })}\n`,
      "utf8",
    );

    const imported = await importCodexSessions({ codexHome });
    assert.equal(imported.statistics.discoveredRolloutFiles, 3);
    assert.equal(imported.statistics.archivedRolloutFiles, 1);
    assert.equal(imported.statistics.importedSessions, 3);
    assert.equal(imported.statistics.mainConversations, 2);
    assert.equal(imported.statistics.subagentSessions, 1);
    assert.equal(imported.statistics.duplicateRecords, 1);
    assert.equal(imported.statistics.malformedRecords, 1);
    assert.equal(imported.statistics.incompleteFinalRecords, 1);
    assert.ok(imported.statistics.recordsWithoutOrdinal >= 1);

    const main = imported.sessions.find((session) => session.externalThreadId === mainId);
    const child = imported.sessions.find((session) => session.externalThreadId === childId);
    const archived = imported.sessions.find((session) => session.externalThreadId === archivedId);
    assert.ok(main);
    assert.ok(child);
    assert.ok(archived);
    assert.equal(archived.archived, true);
    assert.equal(main.title, "Synthetic main session");
    assert.equal(child.title, null);
    assert.equal(child.parentThreadId, mainId);
    assert.deepEqual(main.childThreadIds, [childId]);
    const mainUserMessages = main.messages.filter((message) => message.role === "user");
    assert.equal(mainUserMessages.length, 3);
    assert.equal(main.messages.filter((message) => message.role === "assistant").length, 3);
    assert.match(main.messages[0].text, /🧶/);
    assert.equal(main.contextEvents.length, 4);
    assert.ok(main.contextEvents.some((event) => event.type === "environment_context"));
    assert.ok(main.contextEvents.some((event) => event.type === "ide_context"));
    assert.match(mainUserMessages[1].text, /Do not lose this second line\./);
    assert.equal(mainUserMessages[2].text, "Preserve this complete pasted request, including its final sentence.");
    assert.equal(mainUserMessages[2].resolvedFromAttachment, true);
    assert.equal(mainUserMessages[2].attachments.length, 1);
    assert.ok(mainUserMessages[2].attachments[0].filePath.startsWith(path.join(codexHome, "attachments")));
    assert.equal(main.models[0].name, "codex-test");
    assert.equal(main.fileChanges.length, 4);
    assert.equal(main.fileChanges.filter((change) => change.status === "completed").length, 2);
    assert.equal(main.fileChanges.filter((change) => change.status === "failed").length, 1);
    assert.equal(main.fileChanges.filter((change) => change.status === "attempted").length, 1);
    assert.ok(main.fileChanges.some((change) => change.path === path.normalize(changedFile) && change.evidence === "file_change_event"));
    assert.ok(main.fileChanges.some((change) => change.path === path.normalize(historicalFile) && change.evidence === "apply_patch_success_result"));
    assert.ok(main.failedFilePaths.includes(path.normalize(failedFile)));
    assert.ok(main.attemptedFilePaths.includes(path.normalize(ambiguousFile)));
    assert.equal(main.tokenUsage.threadCumulative.total_tokens, 250);
    assert.equal(main.tokenUsage.requestCount, 1);
    assert.ok(main.unknownRecords.some((record) => record.type === "future_record_type"));
    assert.ok(main.candidateProjects.some((candidate) => candidate.path === path.normalize(outsideProject)));
    assert.equal(main.conversation.exchangeCount, 3);
    assert.equal(main.conversation.exchanges[0].finalResponses.length, 1);
    assert.equal(main.conversation.exchanges[1].commentary.length, 1);
    assert.equal(main.conversation.exchanges[1].finalResponses.length, 1);
    assert.equal(main.conversation.exchanges[2].incomplete, true);

    const firstExchange = selectConversationExchanges(main, { mode: "first", count: 1 });
    const latestExchanges = selectConversationExchanges(main, { mode: "latest", count: 2 });
    const middleRange = selectConversationExchanges(main, { mode: "range", start: 2, end: 2 });
    const completeConversation = selectConversationExchanges(main, { mode: "all" });
    assert.deepEqual(firstExchange.exchanges.map((exchange) => exchange.index), [1]);
    assert.deepEqual(latestExchanges.exchanges.map((exchange) => exchange.index), [2, 3]);
    assert.deepEqual(middleRange.exchanges.map((exchange) => exchange.index), [2]);
    assert.equal(completeConversation.exchanges.length, 3);
    assert.equal(completeConversation.hasPrevious, false);
    assert.equal(completeConversation.hasNext, false);

    const firstPage = getConversationPage(main, 1, 2);
    const secondPage = getConversationPage(main, 2, 2);
    assert.deepEqual(firstPage.exchanges.map((exchange) => exchange.index), [1, 2]);
    assert.deepEqual(secondPage.exchanges.map((exchange) => exchange.index), [3]);
    assert.equal(firstPage.hasNext, true);
    assert.equal(secondPage.hasPrevious, true);

    assert.equal(child.messages.filter((message) => message.role === "user").length, 0);
    assert.equal(child.conversation.exchangeCount, 0);
    assert.equal(child.internalInstructions.length, 1);
    assert.equal(child.internalInstructions[0].category, "subagent_instruction");

    console.log("Synthetic importer tests passed:");
    console.log("  - valid, malformed, incomplete, Unicode, and Windows-line-ending JSONL");
    console.log("  - missing titles, ordinals, unknown records, and duplicate records");
    console.log("  - active and archived rollout discovery");
    console.log("  - duplicate message representations and cumulative token accounting");
    console.log("  - context/request separation, safe attachment resolution, and incomplete exchanges");
    console.log("  - exchange first/latest/range/all selection and pagination");
    console.log("  - evidence-based historical patch success, failure, and ambiguous attempts");
    console.log("  - parent/subagent relationships and changes outside cwd");
  } finally {
    await fs.promises.rm(temporaryRoot, { recursive: true, force: true });
  }
}

/** Parse a required positive integer option and report mistakes before importing many files. */
function parsePositiveOption(argumentsList, optionName) {
  const rawValue = getOption(argumentsList, optionName);
  if (rawValue === null) return null;
  const value = Number.parseInt(rawValue, 10);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`${optionName} requires a positive integer.`);
  }
  return value;
}

/** Convert terminal navigation flags into the same exchange selection used by future UI callers. */
function parseExchangeSelection(argumentsList) {
  const first = parsePositiveOption(argumentsList, "--first");
  const latest = parsePositiveOption(argumentsList, "--latest");
  const rangeValue = getOption(argumentsList, "--range");
  const all = argumentsList.includes("--all");
  const selectedModes = [first !== null, latest !== null, rangeValue !== null, all].filter(Boolean).length;

  if (selectedModes > 1) {
    throw new Error("Use only one of --first, --latest, --range, or --all.");
  }
  if (rangeValue !== null) {
    const rangeMatch = /^(\d+)-(\d+)$/.exec(rangeValue);
    if (!rangeMatch || Number(rangeMatch[1]) < 1 || Number(rangeMatch[2]) < Number(rangeMatch[1])) {
      throw new Error("--range must use an ascending 1-based range such as 20-40.");
    }
    return { mode: "range", start: Number(rangeMatch[1]), end: Number(rangeMatch[2]) };
  }
  if (first !== null) return { mode: "first", count: first };
  if (latest !== null) return { mode: "latest", count: latest };
  if (all) return { mode: "all" };

  // Preserve the old bounded inspection behavior when no explicit exchange navigation is supplied.
  return { mode: "first", count: parsePositiveOption(argumentsList, "--preview-messages") ?? 6 };
}

/** Main CLI entry point. */
async function main() {
  const argumentsList = process.argv.slice(2);

  if (argumentsList.includes("--help")) {
    console.log("Usage:");
    console.log("  npm run import:codex");
    console.log("  npm run inspect:codex -- <thread-id>");
    console.log("  npm run test:codex-importer");
    console.log("  node scripts/testCodexImporter.js --session ID [--first N | --latest N | --range A-B | --all]");
    console.log("    [--user-only | --final-only] [--recent-changes N] [--full-text]");
    console.log("    [--codex-home PATH] [--preview-messages N]");
    return;
  }

  if (argumentsList.includes("--self-test")) {
    await runSyntheticTests();
    return;
  }

  const codexHome = getOption(argumentsList, "--codex-home") || undefined;
  const requestedSession = getOption(argumentsList, "--session");
  const userOnly = argumentsList.includes("--user-only");
  const finalOnly = argumentsList.includes("--final-only");
  const fullText = argumentsList.includes("--full-text");
  const recentChanges = parsePositiveOption(argumentsList, "--recent-changes") ?? 0;

  if (userOnly && finalOnly) {
    throw new Error("--user-only and --final-only cannot be used together.");
  }

  if (requestedSession === "") {
    console.error("Missing thread ID. Example: npm run inspect:codex -- 01234567-abcd-...");
    process.exitCode = 1;
    return;
  }

  const imported = await importCodexSessions({ codexHome });

  if (requestedSession) {
    const session = findRequestedSession(imported.sessions, requestedSession);
    if (!session) {
      console.error(`No unique imported session matched: ${requestedSession}`);
      process.exitCode = 1;
      return;
    }
    const selection = selectConversationExchanges(session, parseExchangeSelection(argumentsList));
    printSessionInspection(session, {
      selection,
      userOnly,
      finalOnly,
      fullText,
      recentChanges,
    });
    return;
  }

  printOverview(imported);
}

main().catch((error) => {
  console.error("Codex importer failed:", error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
