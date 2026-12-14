// A single local o200k_base encoder is shared by the draft. It makes no network
// requests and counts the exact labelled text that Kogknit would assemble.

import { Tiktoken } from "js-tiktoken/lite";
import o200kBase from "js-tiktoken/ranks/o200k_base";

const encoder = new Tiktoken(o200kBase);

export function estimateTokens(text) {
  return encoder.encode(String(text ?? "")).length;
}

export function assembleDraftText(blocks) {
  return blocks.map((block, index) => [
    `KOGKNIT CONTEXT BLOCK ${index + 1}: ${block.type}`,
    `Source: conversation=${block.source.conversationId ?? "manual"}; exchange=${block.source.exchangeIndex ?? "none"}; message=${block.source.messageId ?? "none"}`,
    "BEGIN CONTENT", block.workingContent ?? block.originalContent, "END CONTENT",
  ].join("\n")).join("\n\n");
}
