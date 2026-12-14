// Coordinates Codex storage discovery, JSONL reading, record deduplication, and normalization.

import crypto from "node:crypto";

import { findCodexSessions } from "./findCodexSessions.js";
import { identifyCodexThread, normalizeCodexData } from "./normalizeCodexData.js";
import { readJsonl } from "./readJsonl.js";

/**
 * Remove records repeated across active/archive copies of one thread.
 * Ordinal is authoritative when present; exact hashes are a conservative fallback when absent.
 */
function deduplicateThreadRecords(records) {
  const seenOrdinals = new Set();
  const seenFallbackHashes = new Set();
  const deduplicated = [];
  let duplicateRecords = 0;
  let recordsWithoutOrdinal = 0;

  for (const record of records) {
    if (Number.isFinite(record?.ordinal)) {
      const ordinalKey = String(record.ordinal);
      if (seenOrdinals.has(ordinalKey)) {
        duplicateRecords += 1;
        continue;
      }
      seenOrdinals.add(ordinalKey);
    } else {
      recordsWithoutOrdinal += 1;
      const fallbackHash = crypto
        .createHash("sha256")
        .update(JSON.stringify(record))
        .digest("hex");

      if (seenFallbackHashes.has(fallbackHash)) {
        duplicateRecords += 1;
        continue;
      }
      seenFallbackHashes.add(fallbackHash);
    }

    deduplicated.push(record);
  }

  deduplicated.sort((left, right) => {
    const leftOrdinal = Number.isFinite(left?.ordinal) ? left.ordinal : Number.MAX_SAFE_INTEGER;
    const rightOrdinal = Number.isFinite(right?.ordinal) ? right.ordinal : Number.MAX_SAFE_INTEGER;
    if (leftOrdinal !== rightOrdinal) return leftOrdinal - rightOrdinal;
    return String(left?.timestamp ?? "").localeCompare(String(right?.timestamp ?? ""));
  });

  return {
    records: deduplicated,
    duplicateRecords,
    recordsWithoutOrdinal,
  };
}

/** Add child IDs after every session has been normalized so relationships work in both directions. */
function attachChildRelationships(sessions) {
  const sessionsById = new Map(sessions.map((session) => [session.externalThreadId, session]));

  for (const session of sessions) {
    session.childThreadIds = [];
  }

  for (const session of sessions) {
    const parent = sessionsById.get(session.parentThreadId);
    if (parent && !parent.childThreadIds.includes(session.externalThreadId)) {
      parent.childThreadIds.push(session.externalThreadId);
    }
  }

  for (const session of sessions) {
    session.childThreadIds.sort();
  }
}

/**
 * Select complete 1-based conversation exchanges without mutating the imported session.
 * This is the shared navigation API for the terminal today and the website later.
 */
export function selectConversationExchanges(session, selection = {}) {
  const exchanges = session?.conversation?.exchanges ?? [];
  const total = exchanges.length;
  let start = 1;
  let end = total;

  if (selection.mode === "first") {
    const count = Math.max(0, Number.parseInt(selection.count, 10) || 0);
    end = Math.min(total, count);
  } else if (selection.mode === "latest") {
    const count = Math.max(0, Number.parseInt(selection.count, 10) || 0);
    start = Math.max(1, total - count + 1);
  } else if (selection.mode === "range") {
    start = Math.max(1, Number.parseInt(selection.start, 10) || 1);
    end = Math.min(total, Number.parseInt(selection.end, 10) || start);
  }

  if (total === 0 || start > end || start > total) {
    return {
      exchanges: [],
      total,
      start: null,
      end: null,
      hasPrevious: total > 0,
      hasNext: false,
    };
  }

  const selected = exchanges.slice(start - 1, end);
  return {
    exchanges: selected,
    total,
    start,
    end: start + selected.length - 1,
    hasPrevious: start > 1,
    hasNext: end < total,
  };
}

/** Return one page of complete exchanges for interfaces that should not load all messages at once. */
export function getConversationPage(session, page = 1, pageSize = 20) {
  const safePage = Math.max(1, Number.parseInt(page, 10) || 1);
  const safePageSize = Math.max(1, Number.parseInt(pageSize, 10) || 20);
  const start = (safePage - 1) * safePageSize + 1;
  const result = selectConversationExchanges(session, {
    mode: "range",
    start,
    end: start + safePageSize - 1,
  });

  return {
    ...result,
    page: safePage,
    pageSize: safePageSize,
    totalPages: Math.ceil(result.total / safePageSize),
  };
}

/**
 * Import all discovered Codex sessions and return data rather than printing it.
 * The terminal script is only one caller; a future extension can call this same function directly.
 */
export async function importCodexSessions(options = {}) {
  const discovery = await findCodexSessions(options);
  const groupedThreads = new Map();
  const fileReadResults = [];
  const fileErrors = [];

  for (const fileMetadata of discovery.files) {
    try {
      const result = await readJsonl(fileMetadata.filePath, {
        maxErrors: options.maxErrorsPerFile ?? 50,
      });
      const threadId = identifyCodexThread(result.records, fileMetadata.filePath);
      const groupKey = threadId ?? `file:${fileMetadata.filePath}`;
      const group = groupedThreads.get(groupKey) ?? {
        threadId,
        records: [],
        files: [],
      };

      group.records.push(...result.records);
      group.files.push(fileMetadata);
      groupedThreads.set(groupKey, group);
      fileReadResults.push({
        filePath: fileMetadata.filePath,
        threadId,
        stats: result.stats,
      });
    } catch (error) {
      fileErrors.push({
        filePath: fileMetadata.filePath,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const normalizedSessions = [];
  let duplicateRecords = 0;
  let deduplicatedRecords = 0;
  let recordsWithoutOrdinal = 0;
  const normalizationErrors = [];

  for (const group of groupedThreads.values()) {
    const deduplicated = deduplicateThreadRecords(group.records);
    duplicateRecords += deduplicated.duplicateRecords;
    recordsWithoutOrdinal += deduplicated.recordsWithoutOrdinal;
    deduplicatedRecords += deduplicated.records.length;

    try {
      const titleMetadata = group.threadId
        ? discovery.titlesByThreadId[group.threadId] ?? null
        : null;
      const session = await normalizeCodexData({
        records: deduplicated.records,
        fileMetadata: group.files,
        titleMetadata,
        codexHome: discovery.codexHome,
      });

      normalizedSessions.push(session);
    } catch (error) {
      normalizationErrors.push({
        threadId: group.threadId,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const experimentalSessions = normalizedSessions.filter((session) => session.isKogknitExperiment);
  const sessions = options.includeExperimental === false
    ? normalizedSessions.filter((session) => !session.isKogknitExperiment)
    : normalizedSessions;
  attachChildRelationships(sessions);
  sessions.sort((left, right) =>
    String(right.latestActivityAt ?? right.createdAt ?? "").localeCompare(
      String(left.latestActivityAt ?? left.createdAt ?? ""),
    ),
  );

  const readStats = fileReadResults.map((result) => result.stats);
  const statistics = {
    codexHome: discovery.codexHome,
    discoveredRolloutFiles: discovery.files.length,
    activeRolloutFiles: discovery.files.filter((file) => !file.archived).length,
    archivedRolloutFiles: discovery.files.filter((file) => file.archived).length,
    discoveredBytes: discovery.files.reduce((sum, file) => sum + file.sizeBytes, 0),
    filesRead: fileReadResults.length,
    fileReadErrors: fileErrors.length,
    importedSessions: sessions.length,
    experimentalSessions: experimentalSessions.length,
    mainConversations: sessions.filter((session) => !session.isSubagent).length,
    subagentSessions: sessions.filter((session) => session.isSubagent).length,
    sessionsWithTitles: sessions.filter((session) => Boolean(session.title)).length,
    totalParsedRecords: readStats.reduce((sum, stats) => sum + stats.parsedRecords, 0),
    deduplicatedRecords,
    duplicateRecords,
    recordsWithoutOrdinal,
    malformedRecords: readStats.reduce((sum, stats) => sum + stats.malformedRecords, 0),
    incompleteFinalRecords: readStats.reduce((sum, stats) => sum + stats.incompleteFinalRecords, 0),
    userMessages: sessions.reduce(
      (sum, session) => sum + session.messages.filter((message) => message.role === "user").length,
      0,
    ),
    assistantMessages: sessions.reduce(
      (sum, session) => sum + session.messages.filter((message) => message.role === "assistant").length,
      0,
    ),
    conversationExchanges: sessions.reduce(
      (sum, session) => sum + session.conversation.exchangeCount,
      0,
    ),
    contextEvents: sessions.reduce((sum, session) => sum + session.contextEvents.length, 0),
    internalInstructions: sessions.reduce(
      (sum, session) => sum + session.internalInstructions.length,
      0,
    ),
    fileChanges: sessions.reduce((sum, session) => sum + session.fileChanges.length, 0),
    completedFileChanges: sessions.reduce(
      (sum, session) =>
        sum + session.fileChanges.filter((change) => change.status === "completed").length,
      0,
    ),
    attemptedFileChanges: sessions.reduce(
      (sum, session) =>
        sum + session.fileChanges.filter((change) => change.status === "attempted").length,
      0,
    ),
    failedFileChanges: sessions.reduce(
      (sum, session) =>
        sum + session.fileChanges.filter((change) => change.status === "failed").length,
      0,
    ),
    distinctModifiedFiles: new Set(sessions.flatMap((session) => session.modifiedFilePaths)).size,
    normalizationErrors: normalizationErrors.length,
  };

  return {
    provider: "codex",
    importedAt: new Date().toISOString(),
    storage: {
      codexHome: discovery.codexHome,
      sessionsDirectory: discovery.sessionsDirectory,
      archivedSessionsDirectory: discovery.archivedSessionsDirectory,
      sessionIndexPath: discovery.sessionIndexPath,
      titleIndex: discovery.titleIndex,
    },
    sessions,
    statistics,
    diagnostics: {
      fileErrors,
      normalizationErrors,
      fileReadResults,
    },
  };
}

export default importCodexSessions;
