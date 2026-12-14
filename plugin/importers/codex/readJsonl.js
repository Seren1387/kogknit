// Streams newline-delimited JSON without interpreting any provider-specific fields.

import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

/**
 * Parse one complete JSONL line and update shared reading statistics.
 * The malformed line itself is deliberately not retained because it may contain private data.
 */
function parseCompleteLine(line, lineNumber, byteOffset, records, stats, options) {
  const normalizedLine = line.endsWith("\r") ? line.slice(0, -1) : line;

  if (!normalizedLine.trim()) {
    stats.blankLines += 1;
    return;
  }

  try {
    const record = JSON.parse(normalizedLine);
    stats.parsedRecords += 1;

    if (Number.isFinite(record?.ordinal)) {
      stats.firstOrdinal ??= record.ordinal;
      stats.lastOrdinal = record.ordinal;
    } else {
      stats.recordsWithoutOrdinal += 1;
    }

    if (options.collectRecords) {
      records.push(record);
    }

    if (typeof options.onRecord === "function") {
      options.onRecord(record, {
        lineNumber,
        byteOffset,
      });
    }
  } catch (error) {
    stats.malformedRecords += 1;

    // Keep diagnostics bounded and never include the source line in an error object.
    if (stats.errors.length < options.maxErrors) {
      stats.errors.push({
        kind: "malformed_json",
        lineNumber,
        byteOffset,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

/**
 * Read a JSONL file incrementally.
 *
 * Receives a file path and optional collection/callback settings. It returns parsed records,
 * bounded diagnostics, and byte-offset information that a future live importer can reuse.
 */
export async function readJsonl(filePath, options = {}) {
  const settings = {
    collectRecords: options.collectRecords !== false,
    maxErrors: Number.isInteger(options.maxErrors) ? options.maxErrors : 50,
    onRecord: options.onRecord,
    startOffset: Number.isInteger(options.startOffset) ? options.startOffset : 0,
  };

  const records = [];
  const stats = {
    filePath,
    startOffset: settings.startOffset,
    fileSize: 0,
    bytesRead: 0,
    lastCompleteByteOffset: settings.startOffset,
    linesSeen: 0,
    blankLines: 0,
    parsedRecords: 0,
    malformedRecords: 0,
    incompleteFinalRecords: 0,
    recordsWithoutOrdinal: 0,
    firstOrdinal: null,
    lastOrdinal: null,
    endedWithNewline: false,
    errors: [],
  };

  const fileStat = await fs.promises.stat(filePath);
  stats.fileSize = fileStat.size;

  if (settings.startOffset >= fileStat.size) {
    return { records, stats, incompleteTail: "" };
  }

  // StringDecoder preserves multi-byte Unicode characters split across stream chunks.
  const decoder = new StringDecoder("utf8");
  const stream = fs.createReadStream(filePath, {
    start: settings.startOffset,
  });

  let pendingText = "";
  let lineNumber = 0;
  let completeBytes = settings.startOffset;

  for await (const chunk of stream) {
    stats.bytesRead += chunk.length;
    pendingText += decoder.write(chunk);

    let newlineIndex = pendingText.indexOf("\n");
    while (newlineIndex !== -1) {
      const lineWithNewline = pendingText.slice(0, newlineIndex + 1);
      const line = lineWithNewline.slice(0, -1);
      pendingText = pendingText.slice(newlineIndex + 1);
      lineNumber += 1;
      stats.linesSeen += 1;

      const lineByteOffset = completeBytes;
      completeBytes += Buffer.byteLength(lineWithNewline, "utf8");
      stats.lastCompleteByteOffset = completeBytes;

      parseCompleteLine(line, lineNumber, lineByteOffset, records, stats, settings);
      newlineIndex = pendingText.indexOf("\n");
    }
  }

  pendingText += decoder.end();
  stats.endedWithNewline = pendingText.length === 0;

  if (pendingText.length > 0) {
    lineNumber += 1;
    stats.linesSeen += 1;
    const finalLine = pendingText.endsWith("\r") ? pendingText.slice(0, -1) : pendingText;

    // A valid final JSON object is accepted even when the writer omitted a trailing newline.
    // Invalid trailing data is classified separately because an active Codex process may still
    // be writing that record; treating it as permanently malformed would create false errors.
    try {
      const record = JSON.parse(finalLine);
      stats.parsedRecords += 1;
      stats.lastCompleteByteOffset = fileStat.size;

      if (Number.isFinite(record?.ordinal)) {
        stats.firstOrdinal ??= record.ordinal;
        stats.lastOrdinal = record.ordinal;
      } else {
        stats.recordsWithoutOrdinal += 1;
      }

      if (settings.collectRecords) {
        records.push(record);
      }

      if (typeof settings.onRecord === "function") {
        settings.onRecord(record, {
          lineNumber,
          byteOffset: completeBytes,
        });
      }

      pendingText = "";
    } catch (error) {
      stats.incompleteFinalRecords += 1;

      if (stats.errors.length < settings.maxErrors) {
        stats.errors.push({
          kind: "incomplete_final_record",
          lineNumber,
          byteOffset: completeBytes,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  return {
    records,
    stats,
    incompleteTail: pendingText,
  };
}

export default readJsonl;
