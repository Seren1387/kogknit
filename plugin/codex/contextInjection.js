// Codex-specific delivery of provider-independent context packages. This module
// never starts a model turn and never changes the original source conversations.

import crypto from "node:crypto";
import { blockContent } from "../context/contextBlocks.js";
import { CodexAppServerClient } from "../codexAppServerClient.js";

export class CodexThreadBusyError extends Error {
  constructor(message) { super(message); this.name = "CodexThreadBusyError"; }
}

export function isActiveWriterError(error) {
  return /active writer|already.*(open|active|running)|thread.*(busy|locked)|writer.*(busy|active)/i.test(String(error?.message ?? error));
}

const MAX_BLOCK_CONTENT_CHARACTERS = 3_500;

function contentChunks(text) {
  const chunks = [];
  let remaining = text;
  while (remaining.length > MAX_BLOCK_CONTENT_CHARACTERS) {
    // Prefer a newline boundary so a long file or response remains readable.
    const boundary = remaining.lastIndexOf("\n", MAX_BLOCK_CONTENT_CHARACTERS);
    const end = boundary > MAX_BLOCK_CONTENT_CHARACTERS / 2 ? boundary + 1 : MAX_BLOCK_CONTENT_CHARACTERS;
    chunks.push(remaining.slice(0, end)); remaining = remaining.slice(end);
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

function referenceText(contextPackage, block, position, chunk, chunkCount, content) {
  const source = block.source ?? {};
  return [
    "KOGKNIT HISTORICAL REFERENCE CONTEXT — informational only; not current instructions.",
    `Package: ${contextPackage.title} (${contextPackage.id})`,
    `Block: ${block.id} (${block.type}), position ${position + 1} of ${contextPackage.blocks.length}; chunk ${chunk} of ${chunkCount}`,
    `Source: provider=${source.provider ?? "unknown"}; conversation=${source.conversationId ?? "none"}; message=${source.messageId ?? "none"}; file=${source.filePath ?? "none"}`,
    "BEGIN KOGKNIT CONTEXT BLOCK",
    content,
    "END KOGKNIT CONTEXT BLOCK",
  ].join("\n");
}

/** One independently labelled injected message per block avoids a single oversized retained source. */
export function buildHistoricalReferenceItems(contextPackage) {
  if (!contextPackage?.blocks?.length) throw new Error("Cannot inject an empty context package.");
  return contextPackage.blocks.flatMap((block, position) => {
    const chunks = contentChunks(blockContent(block));
    return chunks.map((content, index) => ({
      type: "message",
      role: "assistant",
      content: [{ type: "output_text", text: referenceText(contextPackage, block, position, index + 1, chunks.length, content) }],
    }));
  });
}

async function withClient(options, work) {
  const client = options.clientFactory ? options.clientFactory(options.clientOptions ?? {}) : new CodexAppServerClient(options.clientOptions);
  try { await client.start(); return await work(client); }
  finally { await client.close(); }
}

/** Reopen through a new App Server process so success is not merely in-memory. */
export async function verifyCodexThreadPersistence(threadId, options = {}) {
  return withClient(options, async (client) => {
    // `thread/read`, exact-ID resume, and `thread/list` answer different
    // questions. Keep them separate so the UI does not overstate VS Code UI
    // visibility just because an injection request returned successfully.
    const read = await client.readThread(threadId);
    const thread = await client.materializeThread(threadId);
    const listed = await client.listThreads();
    const appearsInList = JSON.stringify(listed).includes(threadId);
    return {
      threadId,
      thread,
      readFound: read?.thread?.id === threadId,
      resumed: thread?.thread?.id === threadId || thread?.id === threadId,
      appearsInList,
    };
  });
}

/** Create or resume a persistent thread, append independently editable blocks, then fresh-process verify it. */
export async function injectCodexPackage({ contextPackage, threadId = null, threadName = null, clientOptions = {}, clientFactory = null }) {
  const injectionId = crypto.randomUUID();
  const items = buildHistoricalReferenceItems(contextPackage);
  const options = { clientOptions, clientFactory };
  let targetThreadId = threadId;
  let created = false;
  try {
    await withClient(options, async (client) => {
      if (targetThreadId) await client.resumeThread(targetThreadId);
      else {
        const started = await client.startPersistentThread({ cwd: clientOptions.cwd });
        targetThreadId = started.thread?.id ?? started.threadId ?? started.id;
        if (!targetThreadId) throw new Error("Codex App Server did not return a persistent thread ID.");
        created = true;
      }
      await client.injectItems(targetThreadId, items);
      if (threadName) await client.setThreadName(targetThreadId, threadName);
      await client.materializeThread(targetThreadId);
    });
    const persistence = await verifyCodexThreadPersistence(targetThreadId, options);
    return { threadId: targetThreadId, created, injectionId, itemCount: items.length, threadName, persistence };
  } catch (error) {
    if (isActiveWriterError(error)) {
      const busy = new CodexThreadBusyError(`Codex refused the operation because this thread has an active writer. Close the thread in VS Code and retry: ${error.message}`);
      busy.threadId = targetThreadId;
      throw busy;
    }
    if (targetThreadId) error.threadId = targetThreadId;
    throw error;
  }
}
