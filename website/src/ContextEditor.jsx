// Full-screen review is a presentation of the same local draft used by the
// source workspace. It never fetches extra history or changes imported data.

import { useEffect, useMemo, useRef, useState } from "react";
import MessageRenderer from "./MessageRenderer.jsx";
import { displayContextBlockType, reorderDraftBlocks } from "./ContextDraft.jsx";
import { assembleDraftText, estimateTokens } from "./tokenCounter.js";

const overviewText = "This context describes the architecture, implementation and testing of Kogknit's context management system, including conversation extraction, context editing and interoperability.";

function sourceDescription(block) {
  const source = block.source ?? {};
  const exchange = source.exchangeIndex ? `Exchange ${source.exchangeIndex}` : null;
  return [exchange, source.provider ?? "Codex"].filter(Boolean).join(" · ");
}

function DiffPreview({ text, filePath }) {
  return <section className="context-preview-evidence">
    <span>{filePath ?? "Recorded diff"}</span>
    <pre className="diff-view">{String(text ?? "").split("\n").map((line, index) => <code className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : ""} key={index}><i>{index + 1}</i>{line}</code>)}</pre>
  </section>;
}

function MetadataPreview({ text }) {
  return <section className="context-preview-evidence context-preview-metadata"><span>Selected metadata</span><pre>{text}</pre></section>;
}

function ExchangePreview({ block }) {
  const presentation = block.source?.presentation;
  if (!presentation || presentation.kind !== "exchange") return null;
  return <>
    <section className="context-preview-message context-preview-user"><small>You</small><MessageRenderer text={presentation.userText} /></section>
    <section className="context-preview-message context-preview-assistant"><small>{block.source?.provider ?? "Codex"}</small>{presentation.assistantTexts.map((text, index) => <MessageRenderer key={index} text={text} />)}</section>
    {presentation.fileChanges?.map((change, index) => <DiffPreview key={change.id ?? `${change.path}-${index}`} text={change.diff ?? `${change.changeType ?? "changed"}: ${change.path}`} filePath={change.path} />)}
    {presentation.metadataText && <MetadataPreview text={presentation.metadataText} />}
    {presentation.commentary?.map((message, index) => <section className="context-preview-intermediate" key={message.id ?? index}><span>Intermediate update</span><MessageRenderer text={message.text} /></section>)}
  </>;
}

function ContextBlockPreview({ block, index }) {
  const content = block.workingContent ?? block.originalContent ?? "";
  const source = block.source ?? {};
  const isExchange = block.type === "exchange";
  const isUser = source.role === "user" || block.type === "prompt" || block.type === "excerpt";
  // A whole exchange retains its structured prompt/response view until the
  // user edits it. A changed working copy is shown exactly as the user wrote.
  const exchangePresentation = isExchange && block.workingContent === null ? <ExchangePreview block={block} /> : null;

  return <article className="context-preview-block">
    <header><span className="context-preview-number">{index + 1}</span><b>{displayContextBlockType(block.type)}</b><span>{sourceDescription(block)}</span></header>
    {exchangePresentation ?? (block.type === "diff" ? <DiffPreview text={content} filePath={source.filePath} /> : block.type === "metadata" ? <MetadataPreview text={content} /> : <section className={`context-preview-message ${isUser ? "context-preview-user" : "context-preview-assistant"}`}><small>{isUser ? "You" : source.provider ?? "Codex"}</small><MessageRenderer text={content} /></section>)}
  </article>;
}

function ContextTile({ block, index, selected, dragging, onSelect, onDragStart, onDragEnter, onDragEnd, onDrop, onTooltipShow, onTooltipHide, readOnly }) {
  const tooltip = `${displayContextBlockType(block.type)} · ${sourceDescription(block)}`;
  return <li className="context-editor-tile-wrap context-editor-rail-tile" onMouseEnter={(event) => onTooltipShow(event, tooltip)} onMouseLeave={onTooltipHide}>
    {selected && <span className="context-editor-selected-dot" aria-hidden="true" />}
    <button type="button" draggable={!readOnly} aria-label={tooltip} className={`context-editor-tile ${selected ? "selected" : ""} ${dragging ? "dragging" : ""}`} onClick={onSelect} onFocus={(event) => onTooltipShow(event, tooltip)} onBlur={onTooltipHide}
      onDragStart={(event) => { event.dataTransfer.effectAllowed = "move"; onDragStart(block.id); }}
      onDragEnter={(event) => { event.preventDefault(); onDragEnter(block.id); }}
      onDragOver={(event) => event.preventDefault()} onDragEnd={onDragEnd}
      onDrop={(event) => { event.preventDefault(); onDrop(block.id); }}>
      <span className="context-editor-rail-glyph" aria-hidden="true">•</span>
      <span className="context-editor-tile-order" aria-hidden="true">{index + 1}</span>
      <b className="context-editor-tile-label">{displayContextBlockType(block.type)}</b>
      <small className="context-editor-tile-source">{sourceDescription(block)}</small>
    </button>
    <span className="context-editor-rail-number" aria-hidden="true">{index + 1}</span>
  </li>;
}

export default function ContextEditor({ blocks, setBlocks, onBack, onSaveContext, title = "Untitled context", readOnly = false }) {
  const [selectedId, setSelectedId] = useState("all");
  const [draggedId, setDraggedId] = useState(null);
  const hoveredTargetRef = useRef(null);
  const mainScrollRef = useRef(null);
  const [overviewOpen, setOverviewOpen] = useState(true);
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState(false);
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [savedName, setSavedName] = useState(title === "Untitled context" ? "" : title);
  const [tooltip, setTooltip] = useState(null);
  const workspaceRef = useRef(null);
  const totalTokens = useMemo(() => estimateTokens(assembleDraftText(blocks)), [blocks]);
  const selectedBlocks = selectedId === "all" ? blocks : blocks.filter((block) => block.id === selectedId);

  // The editor is a focused workspace, so it temporarily owns the whole app
  // viewport. Cleanup restores the normal General/Codex chrome on Back.
  useEffect(() => {
    document.body.classList.add("context-editor-open");
    return () => document.body.classList.remove("context-editor-open");
  }, []);

  useEffect(() => {
    if (!editing) return undefined;
    const leaveEditMode = (event) => { if (event.key === "Escape") setEditing(false); };
    window.addEventListener("keydown", leaveEditMode);
    // Removing the header changes the canvas height. Resetting here prevents
    // browser scroll anchoring from opening Edit mode halfway through a block.
    requestAnimationFrame(() => mainScrollRef.current?.scrollTo({ top: 0 }));
    return () => window.removeEventListener("keydown", leaveEditMode);
  }, [editing]);

  function moveTo(targetId) {
    if (!draggedId || draggedId === targetId) return;
    setBlocks((items) => reorderDraftBlocks(items, draggedId, targetId));
  }

  function beginDrag(id) {
    if (readOnly) return;
    setDraggedId(id);
    hoveredTargetRef.current = null;
  }

  function hoverTile(targetId) {
    if (readOnly) return;
    if (!draggedId || targetId === hoveredTargetRef.current || targetId === draggedId) return;
    moveTo(targetId);
    hoveredTargetRef.current = targetId;
  }

  function finishDrag(targetId) {
    if (readOnly) return;
    // Hover already performs the visible displacement. A drop on that same
    // tile must only finish the gesture, otherwise it would reverse the move.
    if (targetId !== hoveredTargetRef.current) moveTo(targetId);
    setDraggedId(null);
    hoveredTargetRef.current = null;
  }

  function selectPreview(id) {
    setSelectedId(id);
    // Changing a tile changes the visible document, so begin at its source
    // label rather than leaving the user midway through prior content.
    mainScrollRef.current?.scrollTo({ top: 0 });
  }

  function showTooltip(event, text) {
    const workspaceRect = workspaceRef.current?.getBoundingClientRect();
    const tileRect = event.currentTarget.getBoundingClientRect();
    if (!workspaceRect) return;
    setTooltip({ text, top: tileRect.top - workspaceRect.top + (tileRect.height / 2) });
  }

  function saveContext(event) {
    event.preventDefault();
    const cleanTitle = savedName.trim();
    if (!cleanTitle) return setNotice("Give this context a name before saving.");
    // The JSON copy stores only this browser-local snapshot. It never edits the
    // imported conversation or shares its data with a server.
    onSaveContext?.({ title: cleanTitle, blocks: JSON.parse(JSON.stringify(blocks)) });
    setSaveDialogOpen(false);
    setNotice(`Saved “${cleanTitle}” in this browser.`);
  }

  return <section className={`context-editor ${editing ? "context-editor-editing" : ""}`} aria-label="Context editing workspace">
    <header className="context-editor-header">
      <button className="context-editor-back" type="button" onClick={onBack}>‹ Back to sources</button>
      <div><h2>{title}</h2><span>{readOnly ? "Saved context" : "Working draft"}</span></div>
      <div className="context-editor-actions">{!readOnly && <><button type="button" className={editing ? "active" : ""} onClick={() => setEditing((current) => !current)}>{editing ? "Finish editing" : "Edit"}</button><button type="button" onClick={() => setSaveDialogOpen(true)}>Save</button></>}</div>
    </header>
    <div className="context-editor-workspace" ref={workspaceRef}>
    <nav className="context-editor-navigation" aria-label="Collected context blocks">
      <ol className={`context-editor-tiles ${blocks.length <= 2 ? "context-editor-tiles-centered" : ""}`}>
        <li className="context-editor-tile-wrap context-editor-all-wrap context-editor-rail-tile" onMouseEnter={(event) => showTooltip(event, `All · ${blocks.length} collected block${blocks.length === 1 ? "" : "s"}`)} onMouseLeave={() => setTooltip(null)}>{selectedId === "all" && <span className="context-editor-selected-dot" aria-hidden="true" />}<button aria-label={`All ${blocks.length} collected block${blocks.length === 1 ? "" : "s"}`} className={`context-editor-tile context-editor-all ${selectedId === "all" ? "selected" : ""}`} type="button" onFocus={(event) => showTooltip(event, `All · ${blocks.length} collected block${blocks.length === 1 ? "" : "s"}`)} onBlur={() => setTooltip(null)} onClick={() => selectPreview("all")}><span className="context-editor-rail-glyph" aria-hidden="true">•</span><b className="context-editor-tile-label">All</b><small className="context-editor-tile-source">{blocks.length} blocks</small></button></li>
        {blocks.map((block, index) => <ContextTile key={block.id} block={block} index={index} selected={selectedId === block.id} dragging={draggedId === block.id} onSelect={() => selectPreview(block.id)} onDragStart={beginDrag} onDragEnter={hoverTile} onDragEnd={() => finishDrag(null)} onDrop={finishDrag} onTooltipShow={showTooltip} onTooltipHide={() => setTooltip(null)} readOnly={readOnly} />)}
      </ol>
    </nav>
    {tooltip && <div className="context-editor-rail-tooltip" style={{ top: tooltip.top }}>{tooltip.text}</div>}
    {editing && <aside className="context-edit-tools" aria-label="Context editing tools">
      <button type="button" aria-label="Add text" data-tooltip="Add text">T</button>
      <button type="button" aria-label="AI summarize" data-tooltip="AI summarize">AI</button>
      <button type="button" aria-label="Create a context block" data-tooltip="Create a context block">+</button>
    </aside>}
    <main className="context-main-scroll" ref={mainScrollRef} aria-live="polite">
      <div className="context-reading-column">
        {notice && <p className="context-editor-notice">{notice}<button type="button" onClick={() => setNotice("")} aria-label="Dismiss notice">×</button></p>}
        <section className={`context-overview ${overviewOpen ? "open" : ""}`}>
          <button type="button" onClick={() => setOverviewOpen((open) => !open)} aria-expanded={overviewOpen}><span>✦</span><b>Context overview</b><i>›</i></button>
          {overviewOpen && <div><p>{overviewText}</p><button type="button" disabled title="AI summarization is not configured yet">Refresh</button><small>Placeholder overview — not included in context.</small></div>}
        </section>
        <section className="context-editor-preview">
          <div className="context-editor-preview-inner">{selectedBlocks.map((block) => <ContextBlockPreview key={block.id} block={block} index={blocks.findIndex((item) => item.id === block.id)} />)}{!selectedBlocks.length && <p className="context-editor-empty">Choose collected context from the source workspace to preview it here.</p>}</div>
        </section>
      </div>
    </main>
    </div>
    <footer className="context-editor-footer">
      <div className="context-ai-editor"><span>✦</span><b>AI context editor</b><small>Entire context</small><input disabled aria-label="AI context editor" placeholder="Describe how you want to improve this context..." /><button type="button" disabled title="AI editing is not configured yet">↑</button></div>
      <p title="This local estimate counts the assembled labelled draft with o200k_base. It excludes this placeholder overview and interface controls.">{totalTokens.toLocaleString()} estimated context tokens</p>
    </footer>
    {saveDialogOpen && <div className="context-save-backdrop" role="presentation"><form className="context-save-dialog" onSubmit={saveContext} aria-label="Save context"><h3>Save context</h3><p>Name this browser-local context snapshot.</p><input autoFocus value={savedName} onChange={(event) => setSavedName(event.target.value)} placeholder="Context name" aria-label="Context name" /><div><button type="button" onClick={() => setSaveDialogOpen(false)}>Cancel</button><button type="submit" className="primary">Save</button></div></form></div>}
  </section>;
}
