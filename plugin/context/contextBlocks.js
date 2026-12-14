// Provider-independent context blocks. A null workingContent means “use originalContent”,
// which avoids duplicating large unedited source text in saved packages.

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export const CONTEXT_BLOCK_TYPES = new Set([
  "user_prompt", "agent_response", "agent_report", "file_content", "file_activity", "diff", "manual_text",
]);

export function estimateContextTokens(text) {
  return Math.ceil(Buffer.byteLength(String(text ?? ""), "utf8") / 3.5);
}

export function blockContent(block) {
  return block.workingContent ?? block.originalContent;
}

export function createContextBlock(options = {}) {
  const type = options.type ?? "manual_text";
  if (!CONTEXT_BLOCK_TYPES.has(type)) throw new Error(`Unsupported context block type: ${type}`);
  const originalContent = String(options.originalContent ?? "");
  if (!originalContent.trim()) throw new Error("A context block cannot be empty.");
  const workingContent = options.workingContent === undefined || options.workingContent === null
    ? null : String(options.workingContent);
  return {
    id: options.id ?? crypto.randomUUID(),
    type,
    source: {
      provider: options.source?.provider ?? "manual",
      conversationId: options.source?.conversationId ?? null,
      messageId: options.source?.messageId ?? null,
      filePath: options.source?.filePath ?? null,
      activityId: options.source?.activityId ?? null,
      ...(options.source?.extra ? { extra: options.source.extra } : {}),
    },
    originalContent,
    workingContent,
    createdAt: options.createdAt ?? new Date().toISOString(),
    sourceTimestamp: options.sourceTimestamp ?? null,
    provenance: options.provenance ?? null,
    estimatedTokens: estimateContextTokens(workingContent ?? originalContent),
  };
}

export function withWorkingContent(block, workingContent) {
  const content = String(workingContent ?? "");
  if (!content.trim()) throw new Error("Edited block content cannot be empty; remove the block instead.");
  return { ...block, workingContent: content === block.originalContent ? null : content, estimatedTokens: estimateContextTokens(content) };
}

export async function createFileContextBlock(filePath, options = {}) {
  const absolutePath = path.resolve(filePath);
  const stat = await fs.stat(absolutePath);
  if (!stat.isFile()) throw new Error(`Context source is not a regular file: ${absolutePath}`);
  const content = await fs.readFile(absolutePath, "utf8");
  return createContextBlock({
    type: "file_content",
    originalContent: content,
    source: { provider: options.provider ?? "file", filePath: absolutePath },
    sourceTimestamp: stat.mtime.toISOString(),
    provenance: { kind: "ordinary_file", sizeBytes: stat.size },
  });
}
