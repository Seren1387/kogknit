// Locates Codex rollout storage and title metadata without opening credentials or auth files.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonl } from "./readJsonl.js";

/** Kogknit backups live beside rollouts but must never be treated as native conversations. */
function isKogknitBackupFileName(fileName) {
  const name = fileName.toLowerCase();
  return name.includes(".kogknit-") || name.endsWith(".backup.jsonl") || name.endsWith(".bak.jsonl");
}

/**
 * Resolve Codex's home using explicit configuration first, then CODEX_HOME, then ~/.codex.
 */
export function resolveCodexHome(options = {}) {
  const explicitHome = options.codexHome?.trim();
  const environmentHome = options.environment?.CODEX_HOME?.trim() ?? process.env.CODEX_HOME?.trim();
  const userHome = options.userHome ?? os.homedir();

  return path.resolve(explicitHome || environmentHome || path.join(userHome, ".codex"));
}

/**
 * Walk a directory recursively and return JSONL files with basic, non-content metadata.
 * Missing directories are normal on fresh Codex installations and return an empty list.
 */
async function discoverJsonlFiles(directoryPath, archived) {
  const discovered = [];

  async function walk(currentDirectory) {
    let entries;

    try {
      entries = await fs.promises.readdir(currentDirectory, { withFileTypes: true });
    } catch (error) {
      if (error?.code === "ENOENT") {
        return;
      }
      throw error;
    }

    for (const entry of entries) {
      const entryPath = path.join(currentDirectory, entry.name);

      if (entry.isDirectory()) {
        await walk(entryPath);
        continue;
      }

      if (!entry.isFile() || path.extname(entry.name).toLowerCase() !== ".jsonl" || isKogknitBackupFileName(entry.name)) {
        continue;
      }

      const fileStat = await fs.promises.stat(entryPath);
      discovered.push({
        filePath: entryPath,
        archived,
        sizeBytes: fileStat.size,
        modifiedAt: fileStat.mtime.toISOString(),
      });
    }
  }

  await walk(directoryPath);
  return discovered;
}

/**
 * Read the small, optional title index into a serializable thread-id lookup.
 * Invalid index records are reported but never prevent rollout discovery.
 */
async function readSessionTitleIndex(indexPath) {
  try {
    const { records, stats } = await readJsonl(indexPath);
    const titlesByThreadId = {};

    for (const record of records) {
      const threadId = record?.id ?? record?.thread_id ?? record?.session_id;
      const title = record?.thread_name ?? record?.title ?? record?.name;

      if (!threadId || typeof title !== "string" || !title.trim()) {
        continue;
      }

      titlesByThreadId[String(threadId)] = {
        title: title.trim(),
        updatedAt: record.updated_at ?? record.updatedAt ?? null,
      };
    }

    return { titlesByThreadId, stats, exists: true };
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {
        titlesByThreadId: {},
        stats: null,
        exists: false,
      };
    }

    return {
      titlesByThreadId: {},
      stats: null,
      exists: true,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Discover active rollouts, archived rollouts, and optional title metadata.
 */
export async function findCodexSessions(options = {}) {
  const codexHome = resolveCodexHome(options);
  const sessionsDirectory = path.join(codexHome, "sessions");
  const archivedSessionsDirectory = path.join(codexHome, "archived_sessions");
  const sessionIndexPath = path.join(codexHome, "session_index.jsonl");

  const [activeFiles, archivedFiles, titleIndex] = await Promise.all([
    discoverJsonlFiles(sessionsDirectory, false),
    discoverJsonlFiles(archivedSessionsDirectory, true),
    readSessionTitleIndex(sessionIndexPath),
  ]);

  const files = [...activeFiles, ...archivedFiles].sort((left, right) =>
    left.filePath.localeCompare(right.filePath),
  );

  return {
    codexHome,
    sessionsDirectory,
    archivedSessionsDirectory,
    sessionIndexPath,
    files,
    titlesByThreadId: titleIndex.titlesByThreadId,
    titleIndex: {
      exists: titleIndex.exists,
      error: titleIndex.error ?? null,
      stats: titleIndex.stats,
    },
  };
}

export default findCodexSessions;
