// Local package persistence. Packages are plain JSON so a future website or another provider can reuse them.

import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { blockContent, estimateContextTokens } from "./contextBlocks.js";

const PACKAGE_VERSION = 1;
const SAFE_ID = /^[a-zA-Z0-9-]+$/;

export function defaultPackageDirectory(projectRoot) {
  return path.join(path.resolve(projectRoot), ".kogknit", "context-packages");
}

export function packageTokenEstimate(blocks) {
  return blocks.reduce((total, block) => total + estimateContextTokens(blockContent(block)), 0);
}

export function createContextPackage({ title, blocks = [], id = crypto.randomUUID(), createdAt = new Date().toISOString(), updatedAt = createdAt }) {
  if (!String(title ?? "").trim()) throw new Error("A context package title is required.");
  return { version: PACKAGE_VERSION, id, title: String(title).trim(), createdAt, updatedAt, blocks: [...blocks], estimatedTokens: packageTokenEstimate(blocks) };
}

export function updateContextPackage(contextPackage, changes = {}) {
  const blocks = changes.blocks ?? contextPackage.blocks;
  return {
    ...contextPackage,
    ...changes,
    title: changes.title === undefined ? contextPackage.title : String(changes.title).trim(),
    blocks: [...blocks], updatedAt: changes.updatedAt ?? new Date().toISOString(), estimatedTokens: packageTokenEstimate(blocks),
  };
}

function packagePath(directory, id) {
  if (!SAFE_ID.test(id)) throw new Error("Invalid context package ID.");
  return path.join(directory, `${id}.json`);
}

export async function saveContextPackage(directory, contextPackage) {
  const normalized = updateContextPackage(contextPackage);
  await fs.mkdir(directory, { recursive: true });
  const target = packagePath(directory, normalized.id);
  const temporary = `${target}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temporary, `${JSON.stringify(normalized, null, 2)}\n`, "utf8");
  await fs.rename(temporary, target);
  return { packagePath: target, contextPackage: normalized };
}

export async function loadContextPackage(directory, id) {
  const parsed = JSON.parse(await fs.readFile(packagePath(directory, id), "utf8"));
  if (parsed.version !== PACKAGE_VERSION || !Array.isArray(parsed.blocks) || !parsed.id || !parsed.title) throw new Error("Invalid or unsupported context package.");
  return { ...parsed, estimatedTokens: packageTokenEstimate(parsed.blocks) };
}

export async function listContextPackages(directory) {
  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const packages = await Promise.all(entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json")).map(async (entry) => {
      try { const contextPackage = await loadContextPackage(directory, path.basename(entry.name, ".json")); return { id: contextPackage.id, title: contextPackage.title, updatedAt: contextPackage.updatedAt, estimatedTokens: contextPackage.estimatedTokens, blockCount: contextPackage.blocks.length }; }
      catch { return null; }
    }));
    return packages.filter(Boolean).sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  } catch (error) { if (error?.code === "ENOENT") return []; throw error; }
}
