// Converts normalized importer data into editable, provider-independent context blocks.

import { createContextBlock } from "./contextBlocks.js";
import { selectConversationExchanges } from "../importers/codex/importCodexSessions.js";

function source(session, message, extra = {}) {
  return { provider: session.provider ?? "codex", conversationId: session.externalThreadId, messageId: message?.id ?? null, ...extra };
}

function messageBlock(session, message) {
  return createContextBlock({
    type: message.role === "user" ? "user_prompt" : message.category === "assistant_final" ? "agent_response" : "agent_report",
    originalContent: message.text,
    source: source(session, message), sourceTimestamp: message.timestamp,
    provenance: { category: message.category, turnId: message.turnId, ordinal: message.ordinal },
  });
}

function fileChangeBlocks(session, changes) {
  return changes.flatMap((change) => {
    const provenance = { changeType: change.changeType, status: change.status, evidence: change.evidence, turnId: change.turnId };
    const activity = createContextBlock({
      type: "file_activity", originalContent: `${change.changeType}: ${change.path} [${change.status}; ${change.evidence}]`,
      source: source(session, null, { activityId: change.id, filePath: change.path }), sourceTimestamp: change.completedAt ?? change.timestamp, provenance,
    });
    if (!change.diff) return [activity];
    return [activity, createContextBlock({
      type: "diff", originalContent: change.diff,
      source: source(session, null, { activityId: change.id, filePath: change.path }), sourceTimestamp: change.completedAt ?? change.timestamp, provenance,
    })];
  });
}

/** Select exchanges, arbitrary normalized message IDs, and recorded file-change IDs without changing the source session. */
export function selectContextBlocks(session, options = {}) {
  const blocks = [];
  const seenMessageIds = new Set();
  const messageIds = new Set(options.messageIds ?? []);
  const changeIds = new Set(options.fileChangeIds ?? []);
  const selection = options.selection ?? { mode: "all" };
  const exchanges = options.includeExchanges === false ? [] : selectConversationExchanges(session, selection).exchanges;

  for (const exchange of exchanges) {
    const messages = [exchange.userRequest, ...exchange.finalResponses];
    for (const message of messages) {
      if (!message?.text || (message.id && seenMessageIds.has(message.id))) continue;
      blocks.push(messageBlock(session, message));
      if (message.id) seenMessageIds.add(message.id);
    }
    const exchangeChangeIds = new Set(exchange.fileChangeIds ?? []);
    blocks.push(...fileChangeBlocks(session, session.fileChanges.filter((change) => exchangeChangeIds.has(change.id))));
  }

  for (const message of session.messages.filter((candidate) => messageIds.has(candidate.id))) {
    if (!seenMessageIds.has(message.id)) blocks.push(messageBlock(session, message));
  }
  blocks.push(...fileChangeBlocks(session, session.fileChanges.filter((change) => changeIds.has(change.id))));
  return blocks;
}
