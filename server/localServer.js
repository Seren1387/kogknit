// Localhost-only API joining the authorized project reader with the existing Codex importer.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import express from "express";
import { injectCodexPackage } from "../plugin/codex/contextInjection.js";
import { createContextPackage } from "../plugin/context/contextPackages.js";
import { getConversationPage, importCodexSessions, selectConversationExchanges } from "../plugin/importers/codex/importCodexSessions.js";
import { readProjectStructure } from "./readProjectStructure.js";

const SERVER_DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PROJECT_ROOT = path.resolve(SERVER_DIRECTORY, "..");
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 4174;
const MAX_TRANSFER_BLOCKS = 100;
const MAX_TRANSFER_BLOCK_CHARACTERS = 100_000;
const MAX_TRANSFER_CHARACTERS = 750_000;
const SAVED_BLOCK_TYPES = new Set(["exchange", "prompt", "response", "excerpt", "response_excerpt", "diff", "metadata", "code", "file_activity", "all_diffs", "intermediate", "manual_text"]);

function parseBoundedInteger(value, fallback, minimum, maximum) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) ? Math.min(maximum, Math.max(minimum, parsed)) : fallback;
}

function clientIsLocal(request) {
  return ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress);
}

function httpError(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function conflictError(message) { return httpError(message, 409); }

function plainString(value, maximum, field) {
  if (typeof value !== "string") throw httpError(`${field} must be text.`);
  const text = value.trim();
  if (!text) throw httpError(`${field} is required.`);
  if (text.length > maximum) throw httpError(`${field} is too long.`);
  return text;
}

/** Accept only browser-local saved-block data, never a file path, executable, or native thread ID. */
function packageFromSavedContext(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw httpError("A saved context is required.");
  const savedTitle = plainString(input.title, 160, "Context title");
  if (!Array.isArray(input.blocks) || !input.blocks.length) throw httpError("At least one context block is required.");
  if (input.blocks.length > MAX_TRANSFER_BLOCKS) throw httpError(`A saved context may contain at most ${MAX_TRANSFER_BLOCKS} blocks.`);
  let totalCharacters = 0;
  const blocks = input.blocks.map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw httpError(`Block ${index + 1} is invalid.`);
    if (!SAVED_BLOCK_TYPES.has(raw.type)) throw httpError(`Block ${index + 1} has an unsupported type.`);
    const originalContent = typeof raw.originalContent === "string" ? raw.originalContent : "";
    const workingContent = raw.workingContent === null || raw.workingContent === undefined ? null : raw.workingContent;
    if (workingContent !== null && typeof workingContent !== "string") throw httpError(`Block ${index + 1} working content must be text.`);
    const effectiveContent = workingContent ?? originalContent;
    if (!effectiveContent.trim()) throw httpError(`Block ${index + 1} is empty.`);
    if (effectiveContent.length > MAX_TRANSFER_BLOCK_CHARACTERS) throw httpError(`Block ${index + 1} is too large.`);
    totalCharacters += effectiveContent.length;
    const source = raw.source && typeof raw.source === "object" && !Array.isArray(raw.source) ? raw.source : {};
    // Presentation fields are for the React preview only. The injected content is
    // exactly the selected/editable text plus small, non-sensitive provenance.
    const compactSource = {};
    for (const key of ["provider", "conversationId", "messageId", "filePath", "activityId", "exchangeIndex"]) {
      if (typeof source[key] === "string" || typeof source[key] === "number") compactSource[key] = source[key];
    }
    return {
      id: typeof raw.id === "string" && raw.id.length <= 180 ? raw.id : `saved-block-${index + 1}`,
      type: raw.type,
      originalContent,
      workingContent,
      source: compactSource,
    };
  });
  if (totalCharacters > MAX_TRANSFER_CHARACTERS) throw httpError("The saved context is too large to transfer in one request.");
  const nativeTitle = `Kogknit — ${savedTitle}`;
  return { savedTitle, nativeTitle, contextPackage: createContextPackage({ title: nativeTitle, blocks }) };
}

/**
 * Existing-thread support is deliberately narrow. App Server injection is a
 * durable append operation; arbitrary insertion/removal needs native-record
 * mapping that this importer/UI does not yet expose safely.
 */
function appendOnlyPlanFromRequest(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw httpError("A modification plan is required.");
  const prepared = packageFromSavedContext(input);
  const plan = input.modificationPlan;
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) throw httpError("An existing-conversation modification plan is required.");
  const threadId = plainString(plan.destinationConversationId, 200, "Destination conversation ID");
  if (!Array.isArray(plan.originalExchangeIds) || !plan.originalExchangeIds.every((id) => typeof id === "string" || typeof id === "number")) throw httpError("The plan must include the previewed exchange IDs.");
  if (!Number.isInteger(plan.insertionPosition)) throw httpError("The plan must include an insertion position.");
  const exclusions = plan.excluded && typeof plan.excluded === "object" && !Array.isArray(plan.excluded) ? plan.excluded : {};
  const excludedCount = Object.values(exclusions).filter(Boolean).length;
  if (excludedCount) throw httpError("Selective native history removal is not supported yet. Nothing was changed.", 422);
  if (plan.insertionPosition !== plan.originalExchangeIds.length) {
    throw httpError("Positional native insertion is not supported yet. Move incoming context to the end or make no changes. Nothing was changed.", 422);
  }
  return { ...prepared, threadId, originalExchangeIds: plan.originalExchangeIds.map(String), previewLatestActivityAt: plan.previewLatestActivityAt ?? null, excludedCount };
}

/**
 * The direct menu action intentionally has no preview fingerprint, trimming,
 * or insertion plan. It validates that the chosen imported thread still exists
 * immediately before appending only the selected saved package.
 */
function directExistingAppendFromRequest(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw httpError("A saved context is required.");
  const threadId = plainString(input.destinationConversationId, 200, "Destination conversation ID");
  return { ...packageFromSavedContext(input), threadId };
}

/** Keep imported text as plain JSON data; React renders it as text rather than executable HTML. */
function sanitizeMessage(message) {
  return { id: message.id ?? null, text: String(message.text ?? ""), timestamp: message.timestamp ?? null,
    turnId: message.turnId ?? null, category: message.category ?? null };
}

/** Send conversation fields only, never raw tool output, commands, diffs, or environment context. */
function sanitizeFileChange(change) {
  return { id: change.id ?? null, path: change.path ?? null, changeType: change.changeType ?? null,
    status: change.status ?? null, evidence: change.evidence ?? null, timestamp: change.completedAt ?? change.timestamp ?? null,
    diff: typeof change.diff === "string" ? change.diff : null };
}

/** Include only importer-normalized, exchange-owned evidence; unavailable diffs stay unavailable. */
function sanitizeExchange(exchange, session) {
  const changesById = new Map((session.fileChanges ?? []).map((change) => [change.id, change]));
  const turn = exchange.turnId ? (session.turns ?? []).find((candidate) => candidate.id === exchange.turnId) : null;
  const tokenUsage = exchange.turnId
    ? (session.tokenUsage?.perTurnCumulative ?? []).find((usage) => usage.turnId === exchange.turnId || usage.turn_id === exchange.turnId) ?? null
    : null;
  return {
    id: exchange.id ?? null,
    index: exchange.index,
    turnId: exchange.turnId,
    startedAt: exchange.startedAt,
    latestActivityAt: exchange.latestActivityAt,
    incomplete: exchange.incomplete,
    userRequest: sanitizeMessage(exchange.userRequest),
    commentary: exchange.commentary.map(sanitizeMessage),
    finalResponses: exchange.finalResponses.map(sanitizeMessage),
    assistantResponses: exchange.assistantResponses.map(sanitizeMessage),
    fileChangeIds: exchange.fileChangeIds,
    toolActivityIds: exchange.toolActivityIds ?? [],
    fileChanges: (exchange.fileChangeIds ?? []).map((id) => changesById.get(id)).filter(Boolean).map(sanitizeFileChange),
    metadata: {
      model: turn?.model ?? null,
      workingDirectory: turn?.cwd ?? session.cwd ?? null,
      startedAt: turn?.startedAt ?? exchange.startedAt ?? null,
      completedAt: turn?.completedAt ?? exchange.latestActivityAt ?? null,
      tokenUsage,
    },
  };
}

function conversationSummary(session, sessionsById) {
  return {
    id: session.externalThreadId,
    title: session.title,
    createdAt: session.createdAt,
    latestActivityAt: session.latestActivityAt,
    exchangeCount: session.conversation.exchangeCount,
    source: session.source,
    subagents: session.childThreadIds.map((childId) => sessionsById.get(childId)).filter(Boolean).map((child) => ({
      id: child.externalThreadId,
      title: child.title,
      source: child.source,
      createdAt: child.createdAt,
      latestActivityAt: child.latestActivityAt,
    })),
  };
}

/** A single in-memory snapshot avoids reparsing every JSONL file for each navigation click. */
function createCodexCache(importSessions) {
  let snapshot = null;
  let loadingPromise = null;
  async function refresh() {
    if (loadingPromise) return loadingPromise;
    loadingPromise = importSessions().then((result) => {
      snapshot = result;
      return result;
    }).finally(() => { loadingPromise = null; });
    return loadingPromise;
  }
  return { get: async () => snapshot ?? refresh(), refresh,
    status: () => ({ loaded: Boolean(snapshot), importedAt: snapshot?.importedAt ?? null }) };
}

function selectExchanges(session, query) {
  const mode = String(query.mode ?? "page");
  if (mode === "first") return selectConversationExchanges(session, { mode: "first", count: parseBoundedInteger(query.count, 1, 1, 100) });
  if (mode === "latest") return selectConversationExchanges(session, { mode: "latest", count: parseBoundedInteger(query.count, 1, 1, 100) });
  if (mode === "range") return selectConversationExchanges(session, { mode: "range",
    start: parseBoundedInteger(query.start, 1, 1, Number.MAX_SAFE_INTEGER),
    end: parseBoundedInteger(query.end, 20, 1, Number.MAX_SAFE_INTEGER) });
  if (mode === "all") return selectConversationExchanges(session, { mode: "all" });
  return getConversationPage(session, parseBoundedInteger(query.page, 1, 1, Number.MAX_SAFE_INTEGER),
    parseBoundedInteger(query.pageSize, 10, 1, 50));
}

/** Build the app with injectable readers for tests; no endpoint accepts an arbitrary filesystem path. */
export function createLocalApp(options = {}) {
  const configuredProjectRoot = path.resolve(options.projectRoot ?? DEFAULT_PROJECT_ROOT);
  const projectReader = options.projectReader ?? readProjectStructure;
  const codexCache = createCodexCache(options.importSessions ?? importCodexSessions);
  const injectPackage = options.injectCodexPackage ?? injectCodexPackage;
  // Tests may supply an isolated CODEX_HOME and localhost mock provider. This
  // is server construction only; browser requests can never override it.
  const nativeClientOptions = { ...(options.codexClientOptions ?? {}), cwd: configuredProjectRoot };
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));

  app.get("/api/status", (_request, response) => {
    response.json({ ok: true, projectRoot: configuredProjectRoot, codex: codexCache.status() });
  });
  app.get("/api/project", async (_request, response, next) => {
    try { response.json(await projectReader(configuredProjectRoot)); } catch (error) { next(error); }
  });
  app.get("/api/codex/conversations", async (_request, response, next) => {
    try {
      const imported = await codexCache.get();
      const sessionsById = new Map(imported.sessions.map((session) => [session.externalThreadId, session]));
      const conversations = imported.sessions.filter((session) => !session.isSubagent)
        .map((session) => conversationSummary(session, sessionsById));
      response.json({ importedAt: imported.importedAt, count: conversations.length, conversations });
    } catch (error) { next(error); }
  });
  app.post("/api/codex/refresh", async (_request, response, next) => {
    try {
      const imported = await codexCache.refresh();
      response.json({ importedAt: imported.importedAt,
        count: imported.sessions.filter((session) => !session.isSubagent).length });
    } catch (error) { next(error); }
  });
  app.post("/api/codex/transfers/new", async (request, response, next) => {
    try {
      if (!clientIsLocal(request)) throw httpError("Native Codex transfer is available only from this local Kogknit application.", 403);
      const prepared = packageFromSavedContext(request.body);
      // The working directory is fixed by the local server configuration. The
      // browser cannot choose an executable, filesystem path, or existing thread.
      const result = await injectPackage({ contextPackage: prepared.contextPackage, threadName: prepared.nativeTitle,
        clientOptions: nativeClientOptions });
      if (!result.persistence?.readFound || !result.persistence?.resumed) {
        const error = httpError("Codex created a thread but fresh-process persistence could not be verified.", 502);
        error.threadId = result.threadId;
        throw error;
      }
      response.status(201).json({
        transferred: true,
        destination: "Codex",
        title: prepared.nativeTitle,
        threadId: result.threadId,
        transferredBlockCount: prepared.contextPackage.blocks.length,
        transferredItemCount: result.itemCount,
        persistence: {
          readFound: result.persistence.readFound,
          resumed: result.persistence.resumed,
          appearsInAppServerList: result.persistence.appearsInList,
          nativeVsCodeVisibility: "not automatically verified",
        },
        instructions: "Open the Codex extension and look for the named thread. If it is not listed yet, use the exact thread ID with Kogknit's context:resume command. No model turn was started.",
      });
    } catch (error) { next(error); }
  });
  app.post("/api/codex/transfers/existing", async (request, response, next) => {
    try {
      if (!clientIsLocal(request)) throw httpError("Native Codex transfer is available only from this local Kogknit application.", 403);
      const prepared = appendOnlyPlanFromRequest(request.body);
      // Refresh immediately before mutation. This prevents a preview from
      // appending after conversation history changed underneath it.
      const imported = await codexCache.refresh();
      const session = imported.sessions.find((candidate) => !candidate.isSubagent && candidate.externalThreadId === prepared.threadId);
      if (!session) throw conflictError("The selected Codex conversation is no longer available in local history.");
      const currentIds = (session.conversation.exchanges ?? []).map((exchange) => String(exchange.id ?? exchange.index));
      if (currentIds.length !== prepared.originalExchangeIds.length || currentIds.some((id, index) => id !== prepared.originalExchangeIds[index]) || (prepared.previewLatestActivityAt && session.latestActivityAt !== prepared.previewLatestActivityAt)) {
        throw conflictError("The destination conversation changed after this preview. Reload it before applying context.");
      }
      const result = await injectPackage({ contextPackage: prepared.contextPackage, threadId: prepared.threadId, clientOptions: nativeClientOptions });
      if (!result.persistence?.readFound || !result.persistence?.resumed) {
        const error = httpError("Codex accepted the append but fresh-process persistence could not be verified.", 502);
        error.threadId = prepared.threadId;
        throw error;
      }
      response.status(201).json({ applied: true, operation: "append", destination: "Codex", destinationTitle: session.title ?? prepared.threadId,
        threadId: prepared.threadId, incomingBlockCount: prepared.contextPackage.blocks.length, excludedComponentCount: 0,
        backup: null, persistence: { readFound: result.persistence.readFound, resumed: result.persistence.resumed, appearsInAppServerList: result.persistence.appearsInList },
        instructions: "Context was appended to the same native thread. Close and reopen the conversation in VS Code before manually checking it. No model turn was started." });
    } catch (error) { next(error); }
  });
  app.post("/api/codex/transfers/existing/append", async (request, response, next) => {
    try {
      if (!clientIsLocal(request)) throw httpError("Native Codex transfer is available only from this local Kogknit application.", 403);
      const prepared = directExistingAppendFromRequest(request.body);
      // Fresh import validates identity without treating harmless metadata or a
      // browser preview as a history fingerprint. The App Server itself still
      // rejects a genuinely active writer/locked thread.
      const imported = await codexCache.refresh();
      const session = imported.sessions.find((candidate) => !candidate.isSubagent && candidate.externalThreadId === prepared.threadId);
      if (!session) throw conflictError("The selected Codex conversation is no longer available in local history.");
      const result = await injectPackage({ contextPackage: prepared.contextPackage, threadId: prepared.threadId, clientOptions: nativeClientOptions });
      if (!result.persistence?.readFound || !result.persistence?.resumed) {
        const error = httpError("Codex accepted the append but fresh-process persistence could not be verified.", 502);
        error.threadId = prepared.threadId;
        throw error;
      }
      response.status(201).json({ applied: true, operation: "append", destination: "Codex", destinationTitle: session.title ?? prepared.threadId,
        threadId: prepared.threadId, incomingBlockCount: prepared.contextPackage.blocks.length, created: result.created,
        persistence: { readFound: result.persistence.readFound, resumed: result.persistence.resumed, appearsInAppServerList: result.persistence.appearsInList },
        instructions: "Context was appended to the same native thread. Close and reopen the conversation in VS Code before checking it. No model turn was started." });
    } catch (error) { next(error); }
  });
  app.get("/api/codex/conversations/:conversationId", async (request, response, next) => {
    try {
      const imported = await codexCache.get();
      const session = imported.sessions.find((candidate) => !candidate.isSubagent &&
        candidate.externalThreadId === request.params.conversationId);
      if (!session) {
        response.status(404).json({ error: "Conversation was not found in the imported Codex history." });
        return;
      }
      const selection = selectExchanges(session, request.query);
      const recentChangeCount = parseBoundedInteger(request.query.recentChanges, 20, 0, 100);
      const recentFileChanges = [...session.fileChanges]
        .sort((left, right) => String(right.completedAt ?? right.timestamp ?? "").localeCompare(String(left.completedAt ?? left.timestamp ?? "")))
        .slice(0, recentChangeCount).map((change) => ({ id: change.id, path: change.path,
          changeType: change.changeType, status: change.status, evidence: change.evidence,
          timestamp: change.completedAt ?? change.timestamp ?? null }));
      response.json({
        conversation: { id: session.externalThreadId, title: session.title, createdAt: session.createdAt,
          latestActivityAt: session.latestActivityAt, exchangeCount: session.conversation.exchangeCount,
          models: session.models, tokenUsage: session.tokenUsage, fileChangeCount: session.fileChanges.length,
          recentFileChanges },
        selection: { ...selection, exchanges: selection.exchanges.map((exchange) => sanitizeExchange(exchange, session)) },
      });
    } catch (error) { next(error); }
  });

  const websiteDirectory = path.resolve(DEFAULT_PROJECT_ROOT, "website", "dist");
  if (fs.existsSync(websiteDirectory)) {
    app.use(express.static(websiteDirectory, { dotfiles: "deny", index: "index.html" }));
    app.use((request, response, next) => {
      if (request.method !== "GET" || request.path.startsWith("/api/")) return next();
      response.sendFile(path.join(websiteDirectory, "index.html"));
    });
  }
  app.use((request, response) => response.status(404)
    .json({ error: `No local endpoint exists for ${request.method} ${request.path}.` }));
  app.use((error, _request, response, _next) => {
    console.error("LOCAL SERVER ERROR:", error instanceof Error ? error.message : String(error));
    response.status(error?.status ?? (error?.name === "CodexThreadBusyError" ? 409 : 500)).json({ error: error instanceof Error ? error.message : "Unexpected local server error.",
      ...(error?.threadId ? { threadId: error.threadId } : {}) });
  });
  return app;
}

export function startLocalServer(options = {}) {
  const host = options.host ?? process.env.KOGKNIT_HOST ?? DEFAULT_HOST;
  const port = parseBoundedInteger(options.port ?? process.env.KOGKNIT_PORT, DEFAULT_PORT, 1, 65535);
  const projectRoot = options.projectRoot ?? process.env.KOGKNIT_PROJECT_ROOT ?? DEFAULT_PROJECT_ROOT;
  const server = createLocalApp({ ...options, projectRoot }).listen(port, host, () => {
    console.log(`Kogknit local API: http://${host}:${port}`);
    console.log(`Authorized project root: ${path.resolve(projectRoot)}`);
  });
  return server;
}

const isDirectRun = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirectRun) startLocalServer();
