// The workspace keeps each user request, Codex answer, and recorded evidence
// in one exchange container. Collapsed previews are deterministic display-only
// text; the original imported message is used unchanged when expanded or saved.

import { useEffect, useState } from "react";
import ContextDraft from "./ContextDraft.jsx";
import ContextEditor from "./ContextEditor.jsx";
import MessageRenderer from "./MessageRenderer.jsx";
import { getCodexConversation } from "./websiteApi.js";

const formatDate = (value) => value && !Number.isNaN(new Date(value).getTime()) ? new Date(value).toLocaleString() : "Unavailable";
const finalText = (exchange) => (exchange.finalResponses.length ? exchange.finalResponses : exchange.assistantResponses).map((message) => message.text).join("\n\n");
const changeLines = (diff) => String(diff ?? "").split("\n").map((line, index) => ({ line, index }));

/** Convert only Markdown decoration into readable preview prose; source text is untouched. */
function previewText(text, maximum = 220) {
  const plain = String(text ?? "")
    .replace(/```[\s\S]*?```/g, " code block ")
    .replace(/!?(?:\[([^\]]*)\])\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}(?:#{1,6}|[-*+] |\d+\. |> )/gm, "")
    .replace(/(\*{1,3}|_{1,3}|~~)/g, "")
    .replace(/\\(?=[*_#[\]()`>+-])/g, "")
    .replace(/\\\r?\n/g, " ")
    .replace(/\s+/g, " ").trim();
  return `${plain.slice(0, maximum).replace(/\s+$/, "")}${plain.length > maximum ? "…" : ""}` || "No recorded content.";
}

function SidebarTabs({ conversations, selectedId, onSelect }) {
  const [tab, setTab] = useState("conversations");
  const [search, setSearch] = useState("");
  const [provider, setProvider] = useState("all");
  const unsupported = provider === "claude" || provider === "gemini";
  const visible = unsupported ? [] : conversations.filter((item) => `${item.title} ${item.source?.kind ?? ""}`.toLowerCase().includes(search.toLowerCase()));

  return <aside className="conversation-sidebar">
    <div className="sidebar-tabs" role="tablist" aria-label="Sidebar views">
      <button role="tab" type="button" aria-selected={tab === "conversations"} className={tab === "conversations" ? "active" : ""} onClick={() => setTab("conversations")}>Conversations</button>
      <button role="tab" type="button" aria-selected={tab === "ai"} className={tab === "ai" ? "active" : ""} onClick={() => setTab("ai")}>AI</button>
    </div>
    {tab === "conversations" ? <div className="sidebar-conversations">
      <div className="conversation-sidebar-heading"><strong>Conversations</strong><span>{visible.length}</span></div>
      <label className="provider-filter">Provider<select value={provider} onChange={(event) => setProvider(event.target.value)}><option value="all">All providers</option><option value="codex">Codex</option><option value="claude">Claude — not connected</option><option value="gemini">Gemini — not connected</option></select></label>
      <input className="conversation-search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search conversations" aria-label="Search conversations" />
      {unsupported && <p className="provider-empty">{provider === "claude" ? "Claude" : "Gemini"} is not connected yet. No conversations are shown.</p>}
      <ul>{visible.map((item) => <li key={item.id}><button className={`conversation-list-item ${item.id === selectedId ? "active" : ""}`} type="button" onClick={() => onSelect(item.id)}><strong>{item.title || "Untitled Codex conversation"}</strong><span>{item.exchangeCount} exchanges · {item.source?.kind ?? "Codex"}</span><small>Updated {formatDate(item.latestActivityAt)}</small></button>{item.subagents.length > 0 && <details className="subagents-list"><summary>{item.subagents.length} associated subagent{item.subagents.length === 1 ? "" : "s"}</summary>{item.subagents.map((child) => <span key={child.id}>{child.source?.detail || child.title || "Internal subagent"}</span>)}</details>}</li>)}</ul>
    </div> : <div className="sidebar-ai">
      <header><span className="eyebrow">Future workspace tool</span><h3>Context assistant</h3><p>AI model not configured.</p></header>
      <div className="ai-empty">Connect a model later to ask questions about the conversation and collected context.</div>
      <div className="ai-composer"><textarea aria-label="Context assistant message" disabled placeholder="AI model not configured" rows="3" /><button type="button" disabled>Send</button></div>
    </div>}
  </aside>;
}

function DiffView({ change, addBlock, selected }) {
  const [open, setOpen] = useState(false);
  const activity = `${change.changeType ?? "changed"}: ${change.path} [${change.status ?? "recorded"}; ${change.evidence ?? "history"}]`;
  return <li className="change-row"><button type="button" onClick={() => setOpen(!open)}><b>{change.path}</b><span>{change.changeType} - {change.status}</span></button><span className="change-actions">{addBlock && <button className="mini-add" type="button" title="Add file activity" aria-label={`Add activity for ${change.path}`} onClick={() => addBlock("file_activity", activity, { filePath: change.path, changeId: change.id })}>+</button>}{change.diff && <button className={`mini-add ${selected ? "selected" : ""}`} type="button" title="Add recorded diff" aria-label={`Add diff for ${change.path}`} onClick={() => addBlock("diff", change.diff, { filePath: change.path, changeId: change.id })}>Diff</button>}</span>{open && <div>{change.diff ? <pre className="diff-view">{changeLines(change.diff).map(({ line, index }) => <code className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : ""} key={index}><i>{index + 1}</i>{line}</code>)}</pre> : <p className="no-diff">No recorded diff is available for this file activity.</p>}</div>}</li>;
}

function ExchangeCard({ exchange, expanded, onToggle, contextMode, addBlock, isSelected, onTextSelection }) {
  const [userPreviewOpen, setUserPreviewOpen] = useState(false);
  const [assistantPreviewOpen, setAssistantPreviewOpen] = useState(false);
  const answers = exchange.finalResponses.length ? exchange.finalResponses : exchange.assistantResponses;
  const responseText = finalText(exchange);
  const fileChanges = exchange.fileChanges ?? [];
  const commentary = exchange.commentary ?? [];
  const toolActivities = exchange.toolActivityIds ?? [];
  const metadataEntries = Object.entries(exchange.metadata ?? {}).filter(([, value]) => value !== null && value !== undefined);
  const metadataText = metadataEntries.map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`).join("\n");
  const exchangeText = `${exchange.userRequest.text}\n\n${responseText}`;
  const add = (type, text, extra = {}) => addBlock(type, text, { exchangeIndex: exchange.index, exchangeId: exchange.id, ...extra });
  const userFull = expanded || userPreviewOpen;
  const assistantFull = expanded || assistantPreviewOpen;

  return <article className={`exchange-card timeline-exchange ${expanded ? "expanded" : ""}`}>
    <header className="exchange-summary">
      <button className="exchange-toggle" type="button" aria-expanded={expanded} onClick={onToggle}><span className="chevron">›</span><b>Exchange #{exchange.index}</b></button>
      <time>{formatDate(exchange.startedAt)}</time>
      {contextMode && <button className={`mini-add ${isSelected("exchange", exchangeText) ? "selected" : ""}`} type="button" aria-label={`Add entire exchange ${exchange.index}`} title="Add prompt and final response" onClick={() => add("exchange", exchangeText, { presentation: { kind: "exchange", userText: exchange.userRequest.text, assistantTexts: answers.map((message) => message.text) } })}>+</button>}
    </header>
    <div className="exchange-content">
      <section className="exchange-message-preview user-preview" data-source="user" onMouseUp={(event) => userFull && onTextSelection(event, "excerpt", exchange.userRequest.text, { messageId: exchange.userRequest.id, role: "user", exchangeIndex: exchange.index })}>
        <div className="preview-label"><span>You {contextMode && <button className={`mini-add ${isSelected("prompt", exchange.userRequest.text) ? "selected" : ""}`} type="button" title="Add prompt" onClick={() => add("prompt", exchange.userRequest.text, { messageId: exchange.userRequest.id })}>+</button>}</span><button className={`preview-expand ${userFull ? "open" : ""}`} type="button" aria-label={userFull ? "Collapse user prompt" : "Expand user prompt"} aria-expanded={userFull} onClick={() => setUserPreviewOpen((current) => !current)}>›</button></div>
        {userFull ? <div className="preview-full"><MessageRenderer text={exchange.userRequest.text} /></div> : <p>{previewText(exchange.userRequest.text)}</p>}
      </section>
      <section className="exchange-message-preview assistant-preview" data-source="response" onMouseUp={(event) => assistantFull && onTextSelection(event, "response_excerpt", responseText, { messageId: answers[0]?.id, role: "assistant", exchangeIndex: exchange.index })}>
        <div className="preview-label"><span>Codex {contextMode && <button className={`mini-add ${isSelected("response", responseText) ? "selected" : ""}`} type="button" title="Add response" onClick={() => add("response", responseText, { messageId: answers[0]?.id })}>+</button>}</span><button className={`preview-expand ${assistantFull ? "open" : ""}`} type="button" aria-label={assistantFull ? "Collapse Codex response" : "Expand Codex response"} aria-expanded={assistantFull} onClick={() => setAssistantPreviewOpen((current) => !current)}>›</button></div>
        {assistantFull ? <div className="preview-full">{answers.map((message, index) => <MessageRenderer key={message.id ?? index} text={message.text} onAddCode={contextMode ? (code, language) => add("code", code, { messageId: message.id, language }) : null} />)}</div> : <p>{previewText(responseText)}</p>}
      </section>
      <details className="exchange-details"><summary>› {fileChanges.length} files changed {fileChanges.some((change) => change.diff) && <small>recorded diffs available</small>}</summary>{fileChanges.length ? <ul>{fileChanges.map((change) => <DiffView key={change.id ?? change.path} change={change} selected={isSelected("diff", change.diff)} addBlock={(type, text, extra) => add(type, text, extra)} />)}</ul> : <p>No file activity was associated with this exchange.</p>}{contextMode && fileChanges.length > 0 && <button className="compact-action" type="button" onClick={() => add("all_diffs", fileChanges.filter((change) => change.diff).map((change) => `${change.path}\n${change.diff}`).join("\n\n"))}>Add all recorded diffs</button>}</details>
      <details className="exchange-details"><summary>› Metadata</summary>{metadataEntries.length ? <dl>{metadataEntries.map(([key, value]) => <div key={key}><dt>{key}</dt><dd>{typeof value === "object" ? JSON.stringify(value) : String(value)}</dd></div>)}</dl> : <p>No recorded metadata is available for this exchange.</p>}{contextMode && metadataText && <button className={`mini-add ${isSelected("metadata", metadataText) ? "selected" : ""}`} type="button" title="Add metadata" onClick={() => add("metadata", metadataText)}>+</button>}</details>
      {(commentary.length > 0 || toolActivities.length > 0) && <details className="exchange-details"><summary>› Tool activity and intermediate updates {commentary.length + toolActivities.length ? `(${commentary.length + toolActivities.length})` : ""}</summary>{commentary.map((message, index) => <div className="intermediate-message" key={message.id ?? index}>{expanded ? <MessageRenderer text={message.text} /> : <p>{previewText(message.text, 130)}</p>}{contextMode && <button className="mini-add" type="button" title="Add intermediate update" onClick={() => add("intermediate", message.text, { messageId: message.id })}>+</button>}</div>)}{toolActivities.length > 0 && <p>{toolActivities.length} recorded tool activit{toolActivities.length === 1 ? "y" : "ies"}; detailed tool payload is not exposed in this workspace.</p>}</details>}
    </div>
  </article>;
}

export default function ConversationViewer({ conversations, importedAt, onClose, onSaveContext }) {
  const [selectedId, setSelectedId] = useState(conversations[0]?.id ?? null);
  const [selection, setSelection] = useState({ mode: "latest", count: 10 });
  const [range, setRange] = useState({ start: 1, end: 10 });
  const [data, setData] = useState(null);
  const [expanded, setExpanded] = useState(new Set());
  const [contextMode, setContextMode] = useState(false);
  const [draft, setDraft] = useState([]);
  const [notice, setNotice] = useState("");
  const [selectedText, setSelectedText] = useState(null);
  const [editingContext, setEditingContext] = useState(false);

  useEffect(() => { if (!selectedId) return; let cancelled = false; getCodexConversation(selectedId, { ...selection, recentChanges: 20 }).then((result) => { if (!cancelled) setData(result); }).catch((error) => { if (!cancelled) setNotice(error.message); }); return () => { cancelled = true; }; }, [selectedId, selection]);
  const detail = data?.conversation; const exchanges = data?.selection?.exchanges ?? []; const selectedSummary = conversations.find((item) => item.id === selectedId);
  const isSelected = (type, text) => draft.some((block) => block.type === type && (block.workingContent ?? block.originalContent) === text);
  function addBlock(type, text, source = {}) { if (!text?.trim()) return; const common = { conversationId: selectedId, title: selectedSummary?.title ?? null, provider: "Codex", ...source }; const fullAlready = draft.some((block) => block.type === "exchange" && block.source.conversationId === selectedId && block.source.exchangeIndex === source.exchangeIndex); if (type !== "exchange" && fullAlready) return setNotice("That item is already represented by the selected full exchange."); if (type === "exchange" && draft.some((block) => block.source.conversationId === selectedId && block.source.exchangeIndex === source.exchangeIndex)) return setNotice("This exchange already has selected parts. Remove them first to add the grouped exchange without duplication."); if (!isSelected(type, text)) setDraft((items) => [...items, { id: crypto.randomUUID(), type, originalContent: text, workingContent: null, source: common }]); }
  function captureSelection(event, type, sourceText, source) { const selectionText = window.getSelection()?.toString(); if (!selectionText?.trim() || !event.currentTarget.contains(window.getSelection()?.anchorNode)) return; const rect = window.getSelection().getRangeAt(0).getBoundingClientRect(); setSelectedText({ text: selectionText, type, source, left: rect.left, top: rect.bottom + 8, sourceText }); }
  function jumpTo(source) { if (!source?.conversationId) return; setSelectedId(source.conversationId); setSelection({ mode: "all" }); if (source.exchangeIndex) setExpanded((current) => new Set(current).add(source.exchangeIndex)); }
  const toggle = (index) => setExpanded((current) => { const next = new Set(current); next.has(index) ? next.delete(index) : next.add(index); return next; });

  if (editingContext) return <ContextEditor blocks={draft} setBlocks={setDraft} onBack={() => setEditingContext(false)} onSaveContext={onSaveContext} />;

  return <section className={`conversation-workspace ${contextMode ? "context-mode" : ""}`}><SidebarTabs conversations={conversations} selectedId={selectedId} onSelect={(id) => { setSelectedId(id); setSelection({ mode: "latest", count: 10 }); }} />
    <main className="conversation-center"><header className="conversation-toolbar"><div><span className="eyebrow">Local Codex history</span><h2>{selectedSummary?.title || "Conversation"}</h2><small>{selectedSummary?.exchangeCount ?? 0} exchanges · Imported {formatDate(importedAt)}</small></div><div><button type="button" onClick={() => setContextMode(!contextMode)}>{contextMode ? "Hide draft" : "Create context"}</button><button type="button" onClick={onClose}>Close</button></div></header><div className="viewer-controls"><button type="button" onClick={() => setSelection({ mode: "first", count: 1 })}>First</button><button type="button" onClick={() => setSelection({ mode: "latest", count: 1 })}>Latest</button><button type="button" onClick={() => setSelection({ mode: "latest", count: 10 })}>Latest 10</button><button type="button" onClick={() => setSelection({ mode: "all" })}>Browse all</button><form onSubmit={(event) => { event.preventDefault(); setSelection({ mode: "range", ...range }); }}><input type="number" min="1" aria-label="Range start" value={range.start} onChange={(event) => setRange({ ...range, start: event.target.value })}/><span>to</span><input type="number" min="1" aria-label="Range end" value={range.end} onChange={(event) => setRange({ ...range, end: event.target.value })}/><button type="submit">Go</button></form></div>{detail && <div className="conversation-metadata"><span><b>Models</b>{detail.models.map((model) => model.name).join(", ") || "Unavailable"}</span><span><b>Cumulative tokens</b>{detail.tokenUsage?.threadCumulative?.total_tokens?.toLocaleString?.() ?? "Unavailable"}</span><span><b>Recorded changes</b>{detail.fileChangeCount}</span></div>}{notice && <div className="workspace-notice">{notice}<button type="button" onClick={() => setNotice("")}>×</button></div>}<div className="exchange-list">{exchanges.map((exchange) => <ExchangeCard key={exchange.id ?? exchange.index} exchange={exchange} expanded={expanded.has(exchange.index)} onToggle={() => toggle(exchange.index)} contextMode={contextMode} addBlock={addBlock} isSelected={isSelected} onTextSelection={captureSelection} />)}</div></main>
    {contextMode && <ContextDraft blocks={draft} setBlocks={setDraft} onClose={() => setContextMode(false)} onJump={jumpTo} onReview={() => setEditingContext(true)} />}
    {selectedText && <div className="selection-toolbar" style={{ left: selectedText.left, top: selectedText.top }}><button type="button" onClick={() => navigator.clipboard?.writeText(selectedText.text)}>Copy</button><button type="button" onClick={() => { addBlock(selectedText.type, selectedText.text, selectedText.source); setSelectedText(null); }}>Add to context</button></div>}
  </section>;
}
