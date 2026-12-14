// Immutable edits to package copies. Source conversations and ordinary source files are never written here.

import { createContextBlock, createFileContextBlock, withWorkingContent } from "./contextBlocks.js";
import { createContextPackage, updateContextPackage } from "./contextPackages.js";

function indexOfBlock(contextPackage, blockId) {
  const index = contextPackage.blocks.findIndex((block) => block.id === blockId);
  if (index < 0) throw new Error(`Context block was not found: ${blockId}`);
  return index;
}

export function editContextBlock(contextPackage, blockId, text) {
  const index = indexOfBlock(contextPackage, blockId); const blocks = [...contextPackage.blocks];
  blocks[index] = withWorkingContent(blocks[index], text); return updateContextPackage(contextPackage, { blocks });
}

export function cropContextBlock(contextPackage, blockId, start, end) {
  const block = contextPackage.blocks[indexOfBlock(contextPackage, blockId)];
  const text = block.workingContent ?? block.originalContent;
  const safeStart = Math.max(0, Number(start)); const safeEnd = Math.min(text.length, Number(end));
  if (!Number.isInteger(safeStart) || !Number.isInteger(safeEnd) || safeStart >= safeEnd) throw new Error("Crop range must select at least one character.");
  return editContextBlock(contextPackage, blockId, text.slice(safeStart, safeEnd));
}

export function removeContextBlock(contextPackage, blockId) {
  const index = indexOfBlock(contextPackage, blockId); return updateContextPackage(contextPackage, { blocks: contextPackage.blocks.filter((_block, position) => position !== index) });
}

export function moveContextBlock(contextPackage, blockId, destinationIndex) {
  const index = indexOfBlock(contextPackage, blockId); const blocks = [...contextPackage.blocks]; const [block] = blocks.splice(index, 1);
  blocks.splice(Math.max(0, Math.min(blocks.length, Number(destinationIndex))), 0, block); return updateContextPackage(contextPackage, { blocks });
}

export function addManualContext(contextPackage, text) {
  return updateContextPackage(contextPackage, { blocks: [...contextPackage.blocks, createContextBlock({ type: "manual_text", originalContent: text, source: { provider: "manual" } })] });
}

/** Add a snapshot of an ordinary file; the file is read but never changed. */
export async function addFileContext(contextPackage, filePath) {
  const block = await createFileContextBlock(filePath);
  return updateContextPackage(contextPackage, { blocks: [...contextPackage.blocks, block] });
}

export function mergeContextPackages({ title, packages }) {
  if (!Array.isArray(packages) || packages.length === 0) throw new Error("At least one context package is required to merge.");
  const blocks = packages.flatMap((contextPackage) => contextPackage.blocks);
  return createContextPackage({ title, blocks });
}
