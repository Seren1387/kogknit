// Converts Codex rollout records into a small, provider-independent Kogknit session shape.

import fs from "node:fs";
import path from "node:path";

const PROJECT_MARKERS = [
  ".git",
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "pom.xml",
  "build.gradle",
  "composer.json",
  ".sln",
];

const KNOWN_RECORD_TYPES = new Set([
  "session_meta",
  "turn_context",
  "response_item",
  "event_msg",
  "token_usage_record",
  "compacted",
  "world_state",
]);

const KNOWN_PAYLOAD_TYPES = new Set([
  "message",
  "reasoning",
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
  "compaction",
  "web_search_call",
  "task_started",
  "task_complete",
  "item_started",
  "item_completed",
  "token_count",
  "turn_aborted",
  "thread_settings_applied",
  "settings",
  "additional_tools",
]);

/** Convert supported timestamp forms to ISO strings while preserving missing values as null. */
function toIsoTimestamp(value) {
  if (value === null || value === undefined || value === "") {
    return null;
  }

  let date;
  if (typeof value === "number") {
    date = new Date(value < 10_000_000_000 ? value * 1000 : value);
  } else {
    date = new Date(value);
  }

  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** Return the earliest or latest valid ISO timestamp without manufacturing a zero value. */
function chooseTimestamp(currentValue, nextValue, direction) {
  const normalized = toIsoTimestamp(nextValue);
  if (!normalized) {
    return currentValue;
  }
  if (!currentValue) {
    return normalized;
  }

  if (direction === "earliest") {
    return normalized < currentValue ? normalized : currentValue;
  }
  return normalized > currentValue ? normalized : currentValue;
}

/** Extract text from Codex's several message-content representations. */
function extractMessageText(content) {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }

  return content
    .map((part) => {
      if (typeof part === "string") {
        return part;
      }
      const partType = String(part?.type ?? "").toLowerCase();
      if (["input_text", "output_text", "text"].includes(partType) && typeof part.text === "string") {
        return part.text;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/**
 * Separate user-authored text from context injected by Codex or the IDE.
 * When IDE context and a request share one record, only an explicit request heading is split;
 * otherwise the complete text remains a request so ambiguous genuine input is never discarded.
 */
function classifyUserText(text) {
  const trimmed = String(text ?? "").trim();
  const contextOnlyPatterns = [
    ["environment_context", /^<recommended_plugins>[\s\S]*<\/recommended_plugins>\s*<environment_context>[\s\S]*<\/environment_context>$/i],
    ["environment_context", /^<environment_context>[\s\S]*<\/environment_context>$/i],
    ["ide_context", /^<external_ide_context>[\s\S]*<\/external_ide_context>$/i],
    ["application_context", /^<external_codex_apps_[^>]+>[\s\S]*<\/external_codex_apps_[^>]+>$/i],
  ];

  for (const [contextType, pattern] of contextOnlyPatterns) {
    if (pattern.test(trimmed)) {
      return {
        requestText: "",
        contextType,
        contextText: text,
        contextOnly: true,
        includesIdeContext: contextType === "ide_context",
      };
    }
  }

  if (/^# Context from my IDE setup:/i.test(trimmed)) {
    const requestHeading = /^##\s+My request(?: for Codex)?:\s*$/im;
    const match = requestHeading.exec(text);

    if (match) {
      return {
        requestText: text.slice(match.index + match[0].length).trim(),
        contextType: "ide_context",
        contextText: text.slice(0, match.index).trim(),
        contextOnly: false,
        includesIdeContext: true,
      };
    }

    return {
      requestText: text,
      contextType: "ide_context",
      contextText: text,
      contextOnly: false,
      includesIdeContext: true,
    };
  }

  return {
    requestText: text,
    contextType: null,
    contextText: null,
    contextOnly: false,
    includesIdeContext: false,
  };
}

/** Deduplicate context copies emitted at both transport and normalized event levels. */
function deduplicateContextEvents(events) {
  const seen = new Set();
  return events.filter((event) => {
    const key = `${event.type}|${event.turnId ?? ""}|${event.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Normalize source metadata without retaining unrelated session payload fields. */
function normalizeSource(source, originator) {
  if (typeof source === "string") {
    return { kind: source, detail: null, originator: originator ?? null };
  }

  // Codex has emitted both camel-case API fields and lowercase JSONL fields across versions.
  const subagentSource = source?.subAgent ?? source?.subagent;
  if (subagentSource) {
    const detail =
      typeof subagentSource === "string"
        ? subagentSource
        : subagentSource.other ?? Object.keys(subagentSource)[0] ?? null;
    return { kind: "subagent", detail, originator: originator ?? null };
  }

  return { kind: "unknown", detail: null, originator: originator ?? null };
}

/** Parse a tool's JSON arguments when possible, while leaving opaque text unexpanded. */
function parseToolArguments(value) {
  if (value && typeof value === "object") {
    return value;
  }
  if (typeof value !== "string") {
    return {};
  }

  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Pull only explicitly structured path fields from tool arguments; shell text is not guessed. */
function extractStructuredPaths(argumentsObject) {
  const values = [];
  const pathKeys = new Set([
    "path",
    "filePath",
    "file_path",
    "paths",
    "referenced_image_paths",
  ]);

  for (const [key, value] of Object.entries(argumentsObject ?? {})) {
    if (!pathKeys.has(key)) {
      continue;
    }
    if (typeof value === "string") {
      values.push(value);
    } else if (Array.isArray(value)) {
      values.push(...value.filter((item) => typeof item === "string"));
    }
  }

  return [...new Set(values)];
}

/** Extract attempted file targets from the explicit headers in an apply_patch input. */
function extractPatchTargets(patchText, workingDirectory) {
  if (typeof patchText !== "string") {
    return [];
  }

  const targets = [];
  const headerPattern = /^\*\*\*\s+(Update|Add|Delete)\s+File:\s*(.+?)\s*$/gim;
  let match;

  while ((match = headerPattern.exec(patchText)) !== null) {
    const rawPath = match[2].trim();
    const filePath = path.isAbsolute(rawPath)
      ? path.normalize(rawPath)
      : workingDirectory
        ? path.resolve(workingDirectory, rawPath)
        : path.normalize(rawPath);

    targets.push({
      path: filePath,
      changeType: match[1].toLowerCase(),
    });
  }

  return targets;
}

/** Unwrap the JSON-shaped output used by older apply_patch tool versions. */
function unwrapToolOutput(output) {
  if (output && typeof output === "object") {
    return typeof output.output === "string" ? output.output : JSON.stringify(output);
  }
  if (typeof output !== "string") return "";

  try {
    const parsed = JSON.parse(output);
    if (parsed && typeof parsed.output === "string") return parsed.output;
  } catch {
    // Plain text is a valid historical tool result, so failed JSON parsing is expected here.
  }

  return output;
}

/**
 * Classify only explicit apply_patch outcomes.
 * Ambiguous output returns null and leaves the patch as an unconfirmed attempt.
 */
function classifyApplyPatchResult(output, workingDirectory) {
  const text = unwrapToolOutput(output).trim();
  if (!text) return null;

  if (/apply_patch verification failed|failed to find expected lines|invalid context|patch failed/i.test(text)) {
    return { status: "failed", files: [], evidence: "apply_patch_failure_result" };
  }

  const successHeader = /Success\. Updated the following files:\s*([\s\S]*)/i.exec(text);
  if (successHeader) {
    const files = [];
    for (const line of successHeader[1].split(/\r?\n/)) {
      const match = /^\s*([MAD])\s+(.+?)\s*$/.exec(line);
      if (!match) continue;
      const rawPath = match[2];
      files.push({
        path: path.isAbsolute(rawPath)
          ? path.normalize(rawPath)
          : workingDirectory
            ? path.resolve(workingDirectory, rawPath)
            : path.normalize(rawPath),
        changeType: { M: "update", A: "add", D: "delete" }[match[1]],
      });
    }
    return { status: "completed", files, evidence: "apply_patch_success_result" };
  }

  if (/^(done!?|success\.?|patch applied\.?)$/i.test(text)) {
    return { status: "completed", files: [], evidence: "apply_patch_success_result" };
  }

  return null;
}

/** Find local pasted-text attachments without allowing references outside Codex's attachment root. */
function findPastedTextPaths(text) {
  return [...String(text ?? "").matchAll(/[A-Za-z]:[\\/][^\r\n]*?(?:Pasted text|pasted-text)\.txt/gi)]
    .map((match) => path.normalize(match[0].trim()))
    .filter(Boolean);
}

/** Resolve an explicitly referenced text attachment and retain the original transport stub. */
async function resolveMessageAttachments(message, codexHome) {
  if (!codexHome || message.role !== "user") return;
  const attachmentRoot = path.resolve(codexHome, "attachments");
  const attachmentRootKey = pathKey(`${attachmentRoot}${path.sep}`);
  const attachments = [];

  for (const attachmentPath of findPastedTextPaths(message.text)) {
    const resolvedPath = path.resolve(attachmentPath);
    if (!pathKey(resolvedPath).startsWith(attachmentRootKey)) continue;

    try {
      const fileStat = await fs.promises.stat(resolvedPath);
      if (!fileStat.isFile() || fileStat.size > 2 * 1024 * 1024) continue;
      const content = await fs.promises.readFile(resolvedPath, "utf8");
      attachments.push({
        type: "pasted_text",
        filePath: resolvedPath,
        fileName: path.basename(resolvedPath),
        sizeBytes: fileStat.size,
        content,
      });
    } catch {
      attachments.push({
        type: "pasted_text",
        filePath: resolvedPath,
        fileName: path.basename(resolvedPath),
        sizeBytes: null,
        content: null,
      });
    }
  }

  if (attachments.length === 0) return;
  message.attachments = attachments;

  const resolvedRequest = attachments.find((attachment) => attachment.content?.trim());
  const explicitlyDelegatesToAttachment =
    /Pasted text contains the user's request/i.test(message.text) ||
    /##\s+My request(?: for Codex)?:\s*$/i.test(message.text);
  if (explicitlyDelegatesToAttachment && resolvedRequest) {
    message.transportText = message.text;
    message.text = resolvedRequest.content;
    message.resolvedFromAttachment = true;
  }
}

/** Keep only numeric token fields so missing values never become misleading zeros. */
function normalizeTokenUsage(usage) {
  if (!usage || typeof usage !== "object") {
    return null;
  }

  const normalized = {};
  for (const field of [
    "input_tokens",
    "cached_input_tokens",
    "cache_write_input_tokens",
    "output_tokens",
    "reasoning_output_tokens",
    "total_tokens",
  ]) {
    if (Number.isFinite(usage[field])) {
      normalized[field] = usage[field];
    }
  }

  return Object.keys(normalized).length > 0 ? normalized : null;
}

/** Compare records using ordinal first and timestamp second. */
function recordPosition(record) {
  return {
    ordinal: Number.isFinite(record?.ordinal) ? record.ordinal : Number.MAX_SAFE_INTEGER,
    timestamp: toIsoTimestamp(record?.timestamp),
  };
}

/**
 * Collapse duplicate low-level and normalized message representations.
 * A repeated message in a different known turn is preserved as a real conversation event.
 */
function deduplicateMessages(candidates) {
  const accepted = [];

  for (const candidate of candidates.sort((left, right) => left.order - right.order)) {
    let duplicateIndex = -1;

    for (let index = accepted.length - 1; index >= Math.max(0, accepted.length - 40); index -= 1) {
      const existing = accepted[index];

      if (candidate.id && existing.id && candidate.id === existing.id) {
        duplicateIndex = index;
        break;
      }

      // Current rollouts can emit a detailed transport message and a shorter canonical UserMessage
      // for the same turn. Prefer the canonical event even when image/context decoration differs.
      const isCanonicalUserPair =
        candidate.role === "user" &&
        existing.role === "user" &&
        candidate.turnId &&
        candidate.turnId === existing.turnId &&
        candidate.sourcePriority !== existing.sourcePriority &&
        candidate.provenance.some((source) => source === "event_msg.item_completed") !==
          existing.provenance.some((source) => source === "event_msg.item_completed");
      if (isCanonicalUserPair) {
        duplicateIndex = index;
        break;
      }

      if (
        candidate.role !== existing.role ||
        candidate.phase !== existing.phase ||
        candidate.text !== existing.text
      ) {
        continue;
      }

      if (candidate.turnId && existing.turnId && candidate.turnId !== existing.turnId) {
        continue;
      }

      // Do not collapse two separately emitted canonical events merely because their text repeats.
      // The duplicate transport/event pair has different provenance and is safe to merge.
      const sameRepresentation = candidate.provenance.some((source) => existing.provenance.includes(source));
      if (sameRepresentation) {
        continue;
      }

      const ordinalDistance = Math.abs(candidate.order - existing.order);
      const timeDistance =
        candidate.timestamp && existing.timestamp
          ? Math.abs(new Date(candidate.timestamp) - new Date(existing.timestamp))
          : Number.POSITIVE_INFINITY;

      if (ordinalDistance <= 20 || timeDistance <= 10_000) {
        duplicateIndex = index;
        break;
      }
    }

    if (duplicateIndex === -1) {
      accepted.push(candidate);
      continue;
    }

    const existing = accepted[duplicateIndex];
    const preferred = candidate.sourcePriority > existing.sourcePriority ? candidate : existing;
    accepted[duplicateIndex] = {
      ...preferred,
      id: preferred.id ?? existing.id ?? candidate.id,
      turnId: preferred.turnId ?? existing.turnId ?? candidate.turnId,
      timestamp: existing.timestamp ?? candidate.timestamp,
      order: Math.min(existing.order, candidate.order),
      provenance: [...new Set([...existing.provenance, ...candidate.provenance])],
    };
  }

  return accepted.sort((left, right) => left.order - right.order);
}

/**
 * Group chronological messages into user-request exchanges using real turn IDs whenever present.
 * Assistant messages without a matching user request are preserved separately instead of guessed.
 */
function buildConversationExchanges(messages, fileChanges, toolActivities) {
  const exchanges = [];
  const orphanAssistantMessages = [];

  for (const message of messages) {
    if (message.role === "user" && message.category === "user_request") {
      exchanges.push({
        index: exchanges.length + 1,
        id: message.turnId ? `${message.turnId}:${exchanges.length + 1}` : `exchange:${exchanges.length + 1}`,
        turnId: message.turnId ?? null,
        startedAt: message.timestamp,
        latestActivityAt: message.timestamp,
        userRequest: message,
        commentary: [],
        assistantResponses: [],
        finalResponses: [],
        fileChangeIds: [],
        toolActivityIds: [],
        incomplete: true,
      });
      continue;
    }

    if (message.role !== "assistant") continue;
    const exchange = [...exchanges]
      .reverse()
      .find((candidate) =>
        candidate.userRequest.order <= message.order &&
        (!message.turnId || !candidate.turnId || candidate.turnId === message.turnId),
      );

    if (!exchange) {
      orphanAssistantMessages.push(message);
      continue;
    }

    if (message.category === "assistant_commentary") {
      exchange.commentary.push(message);
    } else {
      exchange.assistantResponses.push(message);
      if (message.category === "assistant_final") exchange.finalResponses.push(message);
    }
    exchange.latestActivityAt = chooseTimestamp(exchange.latestActivityAt, message.timestamp, "latest");
    exchange.incomplete = exchange.assistantResponses.length === 0;
  }

  function attachActivity(activity, targetField) {
    const activityOrdinal = activity.provenance?.ordinal ?? Number.MAX_SAFE_INTEGER;
    const exchange = [...exchanges]
      .reverse()
      .find((candidate) =>
        candidate.userRequest.order <= activityOrdinal &&
        (!activity.turnId || !candidate.turnId || candidate.turnId === activity.turnId),
      );
    if (exchange && activity.id) exchange[targetField].push(activity.id);
  }

  for (const change of fileChanges) attachActivity(change, "fileChangeIds");
  for (const activity of toolActivities) attachActivity(activity, "toolActivityIds");

  return { exchanges, orphanAssistantMessages };
}

/** Normalize completed FileChange objects from both object-map and array representations. */
function normalizeCompletedChanges(item, record, turnId) {
  const changes = [];
  const timestamp =
    toIsoTimestamp(record?.payload?.completed_at_ms) ??
    toIsoTimestamp(item?.completed_at_ms) ??
    toIsoTimestamp(record?.timestamp);

  const entries = Array.isArray(item?.changes)
    ? item.changes.map((change) => [change.path, change])
    : Object.entries(item?.changes ?? {});

  entries.forEach(([filePath, change], index) => {
    if (!filePath) {
      return;
    }

    const kind = change?.kind?.type ?? change?.type ?? "unknown";
    changes.push({
      id: item?.id ? `${item.id}:${index}` : null,
      path: path.normalize(filePath),
      changeType: String(kind).toLowerCase(),
      status: item?.status === "failed" ? "failed" : "completed",
      timestamp,
      turnId: turnId ?? null,
      diff: change?.diff ?? change?.unified_diff ?? null,
      recordedContent: change?.content ?? null,
      movePath: change?.kind?.move_path ?? change?.move_path ?? null,
      evidence: "file_change_event",
      provenance: {
        recordType: record?.type ?? null,
        payloadType: record?.payload?.type ?? null,
        ordinal: Number.isFinite(record?.ordinal) ? record.ordinal : null,
      },
    });
  });

  return changes;
}

/** Return a stable lower-cased key on Windows while preserving original paths in output. */
function pathKey(filePath) {
  const normalized = path.normalize(filePath);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

/** Check whether a filesystem marker exists without failing the whole import on access errors. */
async function pathExists(filePath) {
  try {
    await fs.promises.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/** Walk upward and return the nearest repository or project-manifest boundary. */
async function findNearestProjectMarker(candidatePath, pathRepresentsFile) {
  if (!candidatePath || !path.isAbsolute(candidatePath)) {
    return null;
  }

  let currentDirectory = pathRepresentsFile ? path.dirname(candidatePath) : candidatePath;
  const filesystemRoot = path.parse(currentDirectory).root;

  while (currentDirectory && currentDirectory !== filesystemRoot) {
    for (const marker of PROJECT_MARKERS) {
      if (await pathExists(path.join(currentDirectory, marker))) {
        return { root: currentDirectory, marker };
      }
    }

    const parent = path.dirname(currentDirectory);
    if (parent === currentDirectory) {
      break;
    }
    currentDirectory = parent;
  }

  return null;
}

/**
 * Infer a conservative historical root when the path no longer exists.
 * This stops at one directory below common user project containers rather than inventing a root.
 */
function inferHistoricalRoot(filePath) {
  if (!path.isAbsolute(filePath)) {
    return null;
  }

  const parsed = path.parse(path.normalize(filePath));
  const segments = path.normalize(filePath).slice(parsed.root.length).split(path.sep).filter(Boolean);
  const containerNames = new Set(["desktop", "documents", "projects", "repos", "workspace", "workspaces"]);

  for (let index = 0; index < segments.length - 1; index += 1) {
    if (containerNames.has(segments[index].toLowerCase()) && segments[index + 1]) {
      return path.join(parsed.root, ...segments.slice(0, index + 2));
    }
  }

  return null;
}

/**
 * Build evidence-based candidate project roots. Modified paths are strongest; cwd is weakest.
 * Multiple roots are intentionally retained because one conversation can span projects.
 */
async function buildCandidateProjects({ cwd, workspaceRoots, fileChanges, readFilePaths }) {
  const candidates = new Map();

  function addCandidate(root, evidenceType, confidence, filePath = null, marker = null) {
    if (!root) {
      return;
    }

    const normalizedRoot = path.normalize(root);
    const key = pathKey(normalizedRoot);
    const confidenceRank = { low: 1, medium: 2, high: 3 };
    const current = candidates.get(key) ?? {
      path: normalizedRoot,
      confidence,
      markers: new Set(),
      evidenceTypes: new Set(),
      modifiedFiles: new Set(),
      readFiles: new Set(),
    };

    if (confidenceRank[confidence] > confidenceRank[current.confidence]) {
      current.confidence = confidence;
    }
    current.evidenceTypes.add(evidenceType);
    if (marker) current.markers.add(marker);
    if (evidenceType === "modified_file" && filePath) current.modifiedFiles.add(path.normalize(filePath));
    if (evidenceType === "structured_file_read" && filePath) current.readFiles.add(path.normalize(filePath));
    candidates.set(key, current);
  }

  for (const change of fileChanges) {
    const markerResult = await findNearestProjectMarker(change.path, true);
    const historicalRoot = markerResult ? null : inferHistoricalRoot(change.path);
    addCandidate(
      markerResult?.root ?? historicalRoot,
      "modified_file",
      markerResult ? "high" : "low",
      change.path,
      markerResult?.marker,
    );
  }

  for (const filePath of readFilePaths) {
    const markerResult = await findNearestProjectMarker(filePath, true);
    const historicalRoot = markerResult ? null : inferHistoricalRoot(filePath);
    addCandidate(
      markerResult?.root ?? historicalRoot,
      "structured_file_read",
      markerResult ? "high" : "low",
      filePath,
      markerResult?.marker,
    );
  }

  for (const workspaceRoot of workspaceRoots) {
    const markerResult = await findNearestProjectMarker(workspaceRoot, false);
    addCandidate(markerResult?.root ?? workspaceRoot, "workspace_root", markerResult ? "high" : "medium", null, markerResult?.marker);
  }

  if (cwd) {
    const markerResult = await findNearestProjectMarker(cwd, false);
    addCandidate(markerResult?.root ?? cwd, "starting_cwd", markerResult ? "high" : "low", null, markerResult?.marker);
  }

  return [...candidates.values()]
    .map((candidate) => ({
      path: candidate.path,
      confidence: candidate.confidence,
      markers: [...candidate.markers].sort(),
      evidenceTypes: [...candidate.evidenceTypes].sort(),
      modifiedFileCount: candidate.modifiedFiles.size,
      readFileCount: candidate.readFiles.size,
    }))
    .sort((left, right) =>
      right.modifiedFileCount - left.modifiedFileCount || left.path.localeCompare(right.path),
    );
}

/** Extract a UUID-like rollout identity from current and older rollout filename conventions. */
export function extractThreadIdFromFileName(filePath) {
  const fileName = path.basename(filePath, path.extname(filePath));
  const match = fileName.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i);
  return match?.[1] ?? null;
}

/** Return the best thread identity available before full normalization. */
export function identifyCodexThread(records, filePath) {
  const sessionRecord = records.find((record) => record?.type === "session_meta");
  return (
    sessionRecord?.payload?.id ??
    sessionRecord?.payload?.thread_id ??
    sessionRecord?.payload?.session_id ??
    extractThreadIdFromFileName(filePath)
  );
}

/**
 * Normalize one logical Codex thread.
 * Receives deduplicated rollout records plus title/file metadata and returns local-only data.
 */
export async function normalizeCodexData({ records, fileMetadata = [], titleMetadata = null, codexHome = null }) {
  let sessionMeta = records.find((record) => record?.type === "session_meta")?.payload ?? null;
  const preliminarySource = normalizeSource(sessionMeta?.source, sessionMeta?.originator);
  const preliminaryThreadId = sessionMeta?.id ?? sessionMeta?.thread_id ?? null;
  const sessionIsSubagent = Boolean(
    sessionMeta?.parent_thread_id ||
    preliminarySource.kind === "subagent" ||
    (sessionMeta?.session_id && preliminaryThreadId && sessionMeta.session_id !== preliminaryThreadId),
  );
  let currentTurnId = null;
  let createdAt = null;
  let latestActivityAt = null;
  const turns = new Map();
  const workspaceRoots = new Set();
  const models = new Map();
  const messageCandidates = [];
  const contextEvents = [];
  const internalInstructionCandidates = [];
  const completedFileChanges = [];
  const attemptedFileChanges = [];
  const attemptsByCallId = new Map();
  const toolActivities = [];
  const toolsByCallId = new Map();
  const readFilePaths = new Set();
  const unknownCounts = new Map();
  const tokenRequests = new Map();
  const perTurnTokenUsage = new Map();
  let latestThreadTokenUsage = null;
  let fallbackThreadTokenUsage = null;
  let compactionCount = 0;
  let developerMessageCount = 0;

  function ensureTurn(turnId) {
    if (!turnId) return null;
    if (!turns.has(turnId)) {
      turns.set(turnId, {
        id: turnId,
        model: null,
        cwd: null,
        workspaceRoots: [],
        startedAt: null,
        completedAt: null,
        status: null,
      });
    }
    return turns.get(turnId);
  }

  function countUnknown(scope, type) {
    const key = `${scope}:${type || "<missing>"}`;
    unknownCounts.set(key, (unknownCounts.get(key) ?? 0) + 1);
  }

  records.forEach((record, recordIndex) => {
    const payload = record?.payload ?? {};
    const position = recordPosition(record);
    const order = Number.isFinite(record?.ordinal) ? record.ordinal : recordIndex + 1_000_000_000;
    const recordTimestamp = toIsoTimestamp(record?.timestamp);
    createdAt = chooseTimestamp(createdAt, recordTimestamp, "earliest");
    latestActivityAt = chooseTimestamp(latestActivityAt, recordTimestamp, "latest");

    if (!KNOWN_RECORD_TYPES.has(record?.type)) {
      countUnknown("record", record?.type);
    }
    if (payload?.type && !KNOWN_PAYLOAD_TYPES.has(payload.type)) {
      countUnknown("payload", payload.type);
    }

    if (record?.type === "session_meta") {
      sessionMeta ??= payload;
      for (const root of payload.runtime_workspace_roots ?? []) {
        if (typeof root === "string") workspaceRoots.add(path.normalize(root));
      }
      createdAt = chooseTimestamp(createdAt, payload.timestamp, "earliest");
      return;
    }

    if (record?.type === "turn_context") {
      const turnId = payload.turn_id ?? currentTurnId;
      const turn = ensureTurn(turnId);
      if (turn) {
        turn.model = payload.model ?? turn.model;
        turn.cwd = payload.cwd ?? turn.cwd;
        turn.workspaceRoots = [...new Set([...(turn.workspaceRoots ?? []), ...(payload.workspace_roots ?? [])])];
      }
      if (payload.model) {
        const model = models.get(payload.model) ?? {
          name: payload.model,
          firstSeenAt: recordTimestamp,
          lastSeenAt: recordTimestamp,
          turnIds: new Set(),
        };
        model.firstSeenAt = chooseTimestamp(model.firstSeenAt, recordTimestamp, "earliest");
        model.lastSeenAt = chooseTimestamp(model.lastSeenAt, recordTimestamp, "latest");
        if (turnId) model.turnIds.add(turnId);
        models.set(payload.model, model);
      }
      for (const root of payload.workspace_roots ?? []) {
        if (typeof root === "string") workspaceRoots.add(path.normalize(root));
      }
      return;
    }

    if (record?.type === "compacted" || payload.type === "compaction") {
      compactionCount += 1;
      return;
    }

    if (record?.type === "token_usage_record") {
      const usageKey = payload.response_id ?? `ordinal:${order}`;
      const requestUsage = normalizeTokenUsage(payload.usage);
      if (requestUsage && !tokenRequests.has(usageKey)) {
        tokenRequests.set(usageKey, {
          responseId: payload.response_id ?? null,
          turnId: payload.turn_id ?? currentTurnId ?? null,
          timestamp: recordTimestamp,
          usage: requestUsage,
        });
      }

      const turnUsage = normalizeTokenUsage(payload.turn_token_usage);
      if (turnUsage && payload.turn_id) {
        perTurnTokenUsage.set(payload.turn_id, {
          turnId: payload.turn_id,
          timestamp: recordTimestamp,
          usage: turnUsage,
          ordinal: position.ordinal,
        });
      }

      const threadUsage = normalizeTokenUsage(payload.thread_token_usage);
      if (threadUsage) {
        latestThreadTokenUsage = {
          usage: threadUsage,
          timestamp: recordTimestamp,
          ordinal: position.ordinal,
          source: "token_usage_record.thread_token_usage",
        };
      }
      return;
    }

    if (record?.type === "event_msg" && payload.type === "token_count") {
      const totalUsage = normalizeTokenUsage(payload.info?.total_token_usage);
      if (totalUsage) {
        fallbackThreadTokenUsage = {
          usage: totalUsage,
          timestamp: recordTimestamp,
          ordinal: position.ordinal,
          source: "event_msg.token_count.total_token_usage",
        };
      }
      return;
    }

    if (record?.type === "event_msg" && payload.type === "task_started") {
      currentTurnId = payload.turn_id ?? currentTurnId;
      const turn = ensureTurn(currentTurnId);
      if (turn) {
        turn.startedAt = toIsoTimestamp(payload.started_at) ?? recordTimestamp;
        turn.status = "in_progress";
      }
      return;
    }

    if (record?.type === "event_msg" && ["task_complete", "turn_aborted"].includes(payload.type)) {
      const turnId = payload.turn_id ?? currentTurnId;
      const turn = ensureTurn(turnId);
      if (turn) {
        turn.completedAt = toIsoTimestamp(payload.completed_at) ?? recordTimestamp;
        turn.status = payload.type === "turn_aborted" ? "aborted" : "completed";
      }
      if (turnId === currentTurnId) currentTurnId = null;
      return;
    }

    if (record?.type === "event_msg" && payload.type === "item_completed") {
      const item = payload.item ?? {};
      const itemType = String(item.type ?? "").toLowerCase();
      const turnId = payload.turn_id ?? item.turn_id ?? currentTurnId;
      ensureTurn(turnId);

      if (itemType === "usermessage") {
        const text = extractMessageText(item.content);
        const classification = classifyUserText(text);
        const timestamp = toIsoTimestamp(payload.completed_at_ms) ?? recordTimestamp;

        if (classification.contextType) {
          contextEvents.push({
            id: item.id ?? null,
            type: classification.contextType,
            text: classification.contextText,
            timestamp,
            turnId: turnId ?? null,
            ordinal: Number.isFinite(record.ordinal) ? record.ordinal : null,
            source: "event_msg.item_completed",
          });
        }

        const isAttachmentRequestStub =
          findPastedTextPaths(text).length > 0 &&
          (/Pasted text contains the user's request/i.test(text) || /##\s+My request(?: for Codex)?:\s*$/i.test(text));
        if (classification.requestText.trim() || isAttachmentRequestStub) {
          const candidate = {
            id: item.id ?? null,
            role: sessionIsSubagent ? "internal" : "user",
            category: sessionIsSubagent ? "subagent_instruction" : "user_request",
            phase: null,
            // Keep an attachment-only transport stub long enough for the safe resolver below.
            text: classification.requestText.trim() ? classification.requestText : text,
            includesIdeContext: classification.includesIdeContext,
            timestamp,
            turnId: turnId ?? null,
            order,
            sourcePriority: 2,
            provenance: ["event_msg.item_completed"],
          };
          if (sessionIsSubagent) internalInstructionCandidates.push(candidate);
          else messageCandidates.push(candidate);
        }
      }

      if (itemType === "agentmessage") {
        const text = item.text ?? extractMessageText(item.content);
        if (typeof text === "string" && text.trim()) {
          const phase = item.phase ?? null;
          messageCandidates.push({
            id: item.id ?? null,
            role: "assistant",
            category: phase === "commentary" ? "assistant_commentary" : phase === "final_answer" ? "assistant_final" : "assistant_response",
            phase,
            text,
            timestamp: toIsoTimestamp(payload.completed_at_ms) ?? recordTimestamp,
            turnId: turnId ?? null,
            order,
            sourcePriority: 2,
            provenance: ["event_msg.item_completed"],
          });
        }
      }

      if (itemType === "filechange") {
        completedFileChanges.push(...normalizeCompletedChanges(item, record, turnId));
      }
      return;
    }

    if (record?.type === "response_item" && payload.type === "message") {
      if (payload.role === "developer") {
        developerMessageCount += 1;
        return;
      }
      if (!["user", "assistant"].includes(payload.role)) {
        return;
      }
      const text = extractMessageText(payload.content);
      if (!text.trim()) {
        return;
      }

      const turnId = payload.turn_id ?? currentTurnId ?? null;
      if (payload.role === "user") {
        const classification = classifyUserText(text);
        if (classification.contextType) {
          contextEvents.push({
            id: payload.id ?? null,
            type: classification.contextType,
            text: classification.contextText,
            timestamp: recordTimestamp,
            turnId,
            ordinal: Number.isFinite(record.ordinal) ? record.ordinal : null,
            source: "response_item.message",
          });
        }

        const isAttachmentRequestStub =
          findPastedTextPaths(text).length > 0 &&
          (/Pasted text contains the user's request/i.test(text) || /##\s+My request(?: for Codex)?:\s*$/i.test(text));
        if (!classification.requestText.trim() && !isAttachmentRequestStub) return;
        const candidate = {
          id: payload.id ?? null,
          role: sessionIsSubagent ? "internal" : "user",
          category: sessionIsSubagent ? "subagent_instruction" : "user_request",
          phase: null,
          // Older rollouts may carry the entire request only in the referenced pasted-text file.
          text: classification.requestText.trim() ? classification.requestText : text,
          includesIdeContext: classification.includesIdeContext,
          timestamp: recordTimestamp,
          turnId,
          order,
          sourcePriority: 1,
          provenance: ["response_item.message"],
        };
        if (sessionIsSubagent) internalInstructionCandidates.push(candidate);
        else messageCandidates.push(candidate);
        return;
      }

      const phase = payload.phase ?? null;
      messageCandidates.push({
        id: payload.id ?? null,
        role: "assistant",
        category: phase === "commentary" ? "assistant_commentary" : phase === "final_answer" ? "assistant_final" : "assistant_response",
        phase,
        text,
        timestamp: recordTimestamp,
        turnId,
        order,
        sourcePriority: 1,
        provenance: ["response_item.message"],
      });
      return;
    }

    if (record?.type === "response_item" && ["function_call", "custom_tool_call"].includes(payload.type)) {
      const toolName = payload.name ?? "unknown";
      const rawArguments = payload.arguments ?? payload.input;
      const argumentsObject = parseToolArguments(rawArguments);
      const structuredPaths = extractStructuredPaths(argumentsObject);
      const turnId = payload.turn_id ?? currentTurnId ?? null;
      const callId = payload.call_id ?? payload.id ?? `ordinal:${order}`;
      const command = argumentsObject.cmd ?? argumentsObject.command ?? null;
      const workingDirectory = argumentsObject.workdir ?? argumentsObject.cwd ?? sessionMeta?.cwd ?? null;
      const readOperation = /^(read_file|read_text_file|view_image|read_mcp_resource)$/i.test(toolName);

      if (readOperation) {
        for (const filePath of structuredPaths) {
          readFilePaths.add(path.normalize(filePath));
        }
      }

      const activity = {
        id: callId,
        name: toolName,
        category: command ? "command" : toolName === "apply_patch" ? "file_edit" : "tool",
        status: payload.status ?? "requested",
        timestamp: recordTimestamp,
        completedAt: null,
        turnId,
        command: typeof command === "string" ? command : Array.isArray(command) ? command.join(" ") : null,
        workingDirectory,
        structuredPaths,
        outputAvailable: false,
        outputLength: null,
        exitCode: null,
        provenance: {
          recordType: record.type,
          payloadType: payload.type,
          ordinal: Number.isFinite(record.ordinal) ? record.ordinal : null,
        },
      };
      toolActivities.push(activity);
      toolsByCallId.set(callId, activity);

      if (toolName === "apply_patch") {
        const patchText = typeof rawArguments === "string" ? rawArguments : argumentsObject.patch;
        const callAttempts = [];
        for (const target of extractPatchTargets(patchText, workingDirectory)) {
          const attemptedChange = {
            id: `${callId}:${target.path}`,
            callId,
            path: target.path,
            changeType: target.changeType,
            status: "attempted",
            timestamp: recordTimestamp,
            turnId,
            diff: null,
            recordedContent: null,
            movePath: null,
            evidence: "apply_patch_call",
            provenance: {
              recordType: record.type,
              payloadType: payload.type,
              ordinal: Number.isFinite(record.ordinal) ? record.ordinal : null,
            },
          };
          attemptedFileChanges.push(attemptedChange);
          callAttempts.push(attemptedChange);
        }
        attemptsByCallId.set(callId, callAttempts);
      }
      return;
    }

    if (record?.type === "response_item" && ["function_call_output", "custom_tool_call_output"].includes(payload.type)) {
      const activity = toolsByCallId.get(payload.call_id);
      if (!activity) {
        return;
      }

      activity.status = "completed";
      activity.completedAt = recordTimestamp;
      activity.outputAvailable = payload.output !== null && payload.output !== undefined;
      activity.outputLength =
        typeof payload.output === "string" ? Buffer.byteLength(payload.output, "utf8") : null;

      const parsedOutput = parseToolArguments(payload.output);
      const exitCode = parsedOutput.exit_code ?? parsedOutput.exitCode;
      if (Number.isFinite(exitCode)) {
        activity.exitCode = exitCode;
        if (exitCode !== 0) activity.status = "failed";
      }

      if (activity.name === "apply_patch") {
        const outcome = classifyApplyPatchResult(payload.output, activity.workingDirectory);
        if (outcome) {
          activity.status = outcome.status;
          const callAttempts = attemptsByCallId.get(payload.call_id) ?? [];
          for (const attempt of callAttempts) {
            const listedFile = outcome.files.find((file) => pathKey(file.path) === pathKey(attempt.path));
            if (outcome.status === "failed" || outcome.files.length === 0 || listedFile) {
              attempt.status = outcome.status;
              attempt.changeType = listedFile?.changeType ?? attempt.changeType;
              attempt.evidence = outcome.evidence;
              attempt.completedAt = recordTimestamp;
            }
          }

          // Some old tool calls reported successful files even when the input patch path could
          // not be parsed. Preserve those explicit result paths as completed changes.
          for (const listedFile of outcome.files) {
            if (callAttempts.some((attempt) => pathKey(attempt.path) === pathKey(listedFile.path))) continue;
            attemptedFileChanges.push({
              id: `${payload.call_id}:${listedFile.path}`,
              callId: payload.call_id,
              path: listedFile.path,
              changeType: listedFile.changeType,
              status: "completed",
              timestamp: activity.timestamp,
              completedAt: recordTimestamp,
              turnId: activity.turnId,
              diff: null,
              recordedContent: null,
              movePath: null,
              evidence: outcome.evidence,
              provenance: activity.provenance,
            });
          }
        }
      }
    }
  });

  const externalThreadId =
    sessionMeta?.id ?? sessionMeta?.thread_id ?? identifyCodexThread(records, fileMetadata[0]?.filePath ?? "");
  const owningSessionId = sessionMeta?.session_id ?? externalThreadId ?? null;
  const parentThreadId = sessionMeta?.parent_thread_id ?? null;
  const source = normalizeSource(sessionMeta?.source, sessionMeta?.originator);
  const internalMessages = deduplicateMessages(messageCandidates);
  for (const message of internalMessages) {
    await resolveMessageAttachments(message, codexHome);
  }
  const internalInstructions = deduplicateMessages(internalInstructionCandidates);

  // A completed FileChange supersedes a nearby attempted apply_patch entry for the same path.
  // Failed/unmatched attempts remain visible as attempts rather than being presented as edits.
  const completedChangesByPath = new Map();
  for (const completedChange of completedFileChanges) {
    const key = pathKey(completedChange.path);
    const entries = completedChangesByPath.get(key) ?? [];
    entries.push(completedChange);
    completedChangesByPath.set(key, entries);
  }

  const unmatchedToolChanges = attemptedFileChanges.filter((attempt) => {
    const matchingCompletedChanges = completedChangesByPath.get(pathKey(attempt.path)) ?? [];

    return !matchingCompletedChanges.some((completed) => {
      if (attempt.turnId && completed.turnId && attempt.turnId === completed.turnId) {
        return true;
      }

      const attemptOrdinal = attempt.provenance.ordinal;
      const completedOrdinal = completed.provenance.ordinal;
      if (Number.isFinite(attemptOrdinal) && Number.isFinite(completedOrdinal)) {
        const distance = completedOrdinal - attemptOrdinal;
        return distance >= 0 && distance <= 200;
      }

      if (attempt.timestamp && completed.timestamp) {
        const distance = new Date(completed.timestamp) - new Date(attempt.timestamp);
        return distance >= 0 && distance <= 60_000;
      }

      return false;
    });
  });
  const fileChanges = [...completedFileChanges, ...unmatchedToolChanges].sort((left, right) =>
    (left.timestamp ?? "").localeCompare(right.timestamp ?? ""),
  );
  const actualFileChanges = fileChanges.filter((change) => change.status === "completed");
  const conversationResult = buildConversationExchanges(internalMessages, fileChanges, toolActivities);

  function cleanMessage(message) {
    const { sourcePriority, order, ...cleaned } = message;
    return {
      ...cleaned,
      ordinal: order < 1_000_000_000 ? order : null,
    };
  }

  const messages = internalMessages.map(cleanMessage);
  const exchanges = conversationResult.exchanges.map((exchange) => ({
    ...exchange,
    userRequest: cleanMessage(exchange.userRequest),
    commentary: exchange.commentary.map(cleanMessage),
    assistantResponses: exchange.assistantResponses.map(cleanMessage),
    finalResponses: exchange.finalResponses.map(cleanMessage),
  }));
  const orphanAssistantMessages = conversationResult.orphanAssistantMessages.map(cleanMessage);

  const candidateProjects = await buildCandidateProjects({
    cwd: sessionMeta?.cwd ?? null,
    workspaceRoots: [...workspaceRoots],
    fileChanges: actualFileChanges,
    readFilePaths: [...readFilePaths],
  });

  const threadTokenRecord = latestThreadTokenUsage ?? fallbackThreadTokenUsage;
  const tokenUsage = {
    threadCumulative: threadTokenRecord?.usage ?? null,
    source: threadTokenRecord?.source ?? null,
    latestAt: threadTokenRecord?.timestamp ?? null,
    requestCount: tokenRequests.size,
    requests: [...tokenRequests.values()],
    perTurnCumulative: [...perTurnTokenUsage.values()].map(({ ordinal, ...usage }) => usage),
  };

  const unknownRecords = [...unknownCounts.entries()]
    .map(([key, count]) => {
      const separatorIndex = key.indexOf(":");
      return {
        scope: key.slice(0, separatorIndex),
        type: key.slice(separatorIndex + 1),
        count,
      };
    })
    .sort((left, right) => left.scope.localeCompare(right.scope) || left.type.localeCompare(right.type));

  return {
    provider: "codex",
    externalThreadId: externalThreadId ?? null,
    owningSessionId,
    parentThreadId,
    isSubagent: Boolean(parentThreadId || source.kind === "subagent" || owningSessionId !== externalThreadId),
    title: titleMetadata?.title ?? null,
    titleUpdatedAt: toIsoTimestamp(titleMetadata?.updatedAt),
    source,
    // This is informational only. Callers choose whether to filter experiments; normal imports retain them.
    isKogknitExperiment: sessionMeta?.originator === "kogknit" || records.some((record) => {
      const text = extractMessageText(record?.payload?.content);
      return /BEGIN_KOGKNIT_|KOGKNIT-MARKER-|Kogknit final surgical token experiment/i.test(text);
    }),
    cliVersion: sessionMeta?.cli_version ?? null,
    modelProvider: sessionMeta?.model_provider ?? null,
    createdAt,
    latestActivityAt,
    cwd: sessionMeta?.cwd ? path.normalize(sessionMeta.cwd) : null,
    workspaceRoots: [...workspaceRoots].sort(),
    archived: fileMetadata.every((file) => file.archived),
    rolloutFiles: fileMetadata.map((file) => ({
      filePath: file.filePath,
      archived: file.archived,
      sizeBytes: file.sizeBytes,
      modifiedAt: file.modifiedAt,
    })),
    turns: [...turns.values()],
    models: [...models.values()].map((model) => ({ ...model, turnIds: [...model.turnIds] })),
    messages,
    conversation: {
      exchangeCount: exchanges.length,
      exchanges,
      orphanAssistantMessages,
    },
    contextEvents: deduplicateContextEvents(contextEvents),
    internalInstructions: internalInstructions.map(cleanMessage),
    internalMetadata: {
      developerMessageCount,
    },
    fileChanges,
    modifiedFilePaths: [...new Set(actualFileChanges.map((change) => change.path))].sort(),
    attemptedFilePaths: [
      ...new Set(fileChanges.filter((change) => change.status === "attempted").map((change) => change.path)),
    ].sort(),
    failedFilePaths: [
      ...new Set(fileChanges.filter((change) => change.status === "failed").map((change) => change.path)),
    ].sort(),
    structuredReadFilePaths: [...readFilePaths].sort(),
    toolActivities,
    tokenUsage,
    compactionCount,
    candidateProjects,
    unknownRecords,
  };
}

export default normalizeCodexData;
