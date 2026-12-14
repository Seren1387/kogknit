// Temporary, browser-local draft. It deliberately edits copies, never the
// imported conversation. A future save action can map these records to packages.

import { useMemo, useState } from "react";
import { arrayMove } from "@dnd-kit/helpers";
import { assembleDraftText, estimateTokens } from "./tokenCounter.js";

export function displayContextBlockType(type) {
  return ({ excerpt: "Excerpt", response_excerpt: "Response excerpt", response: "Response", prompt: "Prompt", exchange: "Exchange", diff: "Recorded diff", metadata: "Metadata", code: "Code excerpt", file_activity: "File activity" })[type] ?? "Context item";
}

// Both draft surfaces call this helper. Block IDs, rather than displayed
// positions, are the identity used while dragging so numbering is always a
// result of the current order.
export function reorderDraftBlocks(items, draggedId, targetId) {
  const from = items.findIndex((block) => block.id === draggedId);
  const to = items.findIndex((block) => block.id === targetId);
  return from < 0 || to < 0 ? items : arrayMove(items, from, to);
}

function DraftItem({ block, index, dragging, onDragStart, onDrop, onRemove, onJump }) {
  // Native HTML drag events keep React's list state authoritative: a displayed
  // card always represents the same block that its remove button will delete.
  return <li draggable className={`draft-item ${dragging ? "dragging" : ""}`} title="Drag this card to reorder"
    onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; onDragStart(block.id); }}
    onDragOver={(event) => event.preventDefault()} onDrop={(event) => { event.preventDefault(); onDrop(block.id); }}>
    <span className="draft-order" aria-label={`Item ${index + 1}`}>{index + 1}</span>
    <button className="draft-main" type="button" onClick={() => onJump(block.source)} title="Jump to original exchange"><b>{displayContextBlockType(block.type)}</b><span>Exchange {block.source.exchangeIndex ?? "—"}</span><small>{block.source.provider ?? "Codex"}</small></button>
    <button className="draft-remove" type="button" title="Remove from draft" aria-label="Remove from draft" draggable="false" onDragStart={(event) => event.preventDefault()} onClick={(event) => { event.stopPropagation(); onRemove(block.id); }}>×</button>
  </li>;
}

export default function ContextDraft({ blocks, setBlocks, onClose, onJump, onReview }) {
  const totalTokens = useMemo(() => estimateTokens(assembleDraftText(blocks)), [blocks]);
  const [draggedId, setDraggedId] = useState(null);
  const remove = (id) => setBlocks((items) => items.filter((block) => block.id !== id));
  const reorder = (targetId) => {
    if (!draggedId || draggedId === targetId) return setDraggedId(null);
    setBlocks((items) => reorderDraftBlocks(items, draggedId, targetId));
    setDraggedId(null);
  };

  return <aside className="context-draft" aria-label="Context draft">
    <header><div><span className="eyebrow">Temporary collection</span><h2>Context draft</h2></div><button type="button" onClick={onClose}>Close</button></header>
    <ol className="draft-list">{blocks.map((block, index) => <DraftItem key={block.id} block={block} index={index} dragging={draggedId === block.id} onDragStart={setDraggedId} onDrop={reorder} onRemove={remove} onJump={onJump} />)}</ol>
    {!blocks.length && <div className="draft-empty">Add selected conversation context here.</div>}
    <footer className="draft-footer"><p title="This local estimate counts the assembled labelled draft with o200k_base. System instructions, tools, model encoding, and history can change actual future usage.">{totalTokens.toLocaleString()} estimated context tokens</p><button className="draft-continue" type="button" onClick={onReview}>Edit, review &amp; continue</button></footer>
  </aside>;
}
