// General is an overview plus focused project/model workspaces. The graph and
// conversation browser stay in their existing reusable components.

import { useEffect, useState } from "react";
import CodexContextWidget from "./CodexContextWidget.jsx";
import ContextEditor from "./ContextEditor.jsx";
import ExistingConversationEditor from "./ExistingConversationEditor.jsx";
import ProjectGraph from "./ProjectGraph.jsx";
import { getCodexConversations, getProjectStructure, sendSavedContextToExistingCodex, transferSavedContextToNewCodex } from "./websiteApi.js";
import { getCodexConversation } from "./websiteApi.js";

const savedContextsKey = "kogknit.saved-contexts.v1";

function loadSavedContexts() {
  try { return JSON.parse(window.localStorage.getItem(savedContextsKey) ?? "[]"); } catch { return []; }
}

function formatConversationDate(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toLocaleDateString() : "No activity date";
}

export default function GeneralPage() {
  const [projectData, setProjectData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [view, setView] = useState("overview");
  const [savedContexts, setSavedContexts] = useState(loadSavedContexts);
  const [openedSavedContextId, setOpenedSavedContextId] = useState(null);
  const [savedMenu, setSavedMenu] = useState(null);
  const [codexConversations, setCodexConversations] = useState([]);
  const [conversationLoading, setConversationLoading] = useState(false);
  const [conversationError, setConversationError] = useState("");
  const [conversationSearch, setConversationSearch] = useState("");
  const [transfer, setTransfer] = useState(null);
  const [existingDestination, setExistingDestination] = useState(null);
  const [existingDestinationData, setExistingDestinationData] = useState(null);
  const [existingLoading, setExistingLoading] = useState(false);
  const [selectedExistingConversation, setSelectedExistingConversation] = useState(null);
  const [existingTransfer, setExistingTransfer] = useState(null);

  function saveContext(snapshot) {
    const saved = { id: crypto.randomUUID(), title: snapshot.title, blocks: snapshot.blocks, createdAt: new Date().toISOString(), ...(snapshot.modificationPlan ? { modificationPlan: snapshot.modificationPlan } : {}) };
    setSavedContexts((items) => {
      const next = [saved, ...items];
      window.localStorage.setItem(savedContextsKey, JSON.stringify(next));
      return next;
    });
  }

  useEffect(() => {
    let cancelled = false;
    getProjectStructure().then((result) => { if (!cancelled) setProjectData(result); })
      .catch((requestError) => { if (!cancelled) setError(requestError.message); })
      .finally(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!savedMenu) return undefined;
    const closeOnOutsideClick = (event) => { if (!event.target.closest(".saved-context-menu")) setSavedMenu(null); };
    const closeOnEscape = (event) => { if (event.key === "Escape") setSavedMenu(null); };
    document.addEventListener("mousedown", closeOnOutsideClick);
    document.addEventListener("keydown", closeOnEscape);
    return () => { document.removeEventListener("mousedown", closeOnOutsideClick); document.removeEventListener("keydown", closeOnEscape); };
  }, [savedMenu]);

  function openSavedMenu(context, event) {
    event.preventDefault();
    setConversationSearch("");
    setSelectedExistingConversation(null);
    setSavedMenu({ contextId: context.id, left: Math.max(8, Math.min(event.clientX, window.innerWidth - 360)), top: Math.max(8, Math.min(event.clientY, window.innerHeight - 430)), stage: "actions" });
  }

  async function openCodexDestinationSelector() {
    setSavedMenu((menu) => menu ? { ...menu, stage: "codex" } : menu);
    setSelectedExistingConversation(null);
    setConversationLoading(true); setConversationError("");
    try { setCodexConversations((await getCodexConversations()).conversations ?? []); }
    catch (requestError) { setConversationError(requestError.message); }
    finally { setConversationLoading(false); }
  }

  async function transferToNewCodex(context) {
    if (transfer?.pending) return;
    setSavedMenu(null);
    setTransfer({ pending: true, contextId: context.id, phase: "Preparing context and creating a persistent Codex conversation…" });
    try { setTransfer({ pending: false, contextId: context.id, result: await transferSavedContextToNewCodex(context) }); }
    catch (requestError) { setTransfer({ pending: false, contextId: context.id, error: requestError.message, threadId: requestError.details?.threadId ?? null }); }
  }

  async function previewExistingConversation(context, conversation) {
    setExistingLoading(true); setConversationError("");
    try {
      // Import only: no native Codex thread is opened, changed, or injected.
      const result = await getCodexConversation(conversation.id, { mode: "all", recentChanges: 100 });
      setExistingDestinationData({ ...result.conversation, exchanges: result.selection.exchanges });
      setExistingDestination({ context, conversation });
      setSavedMenu(null); setView("existing-context");
    } catch (requestError) { setConversationError(requestError.message); }
    finally { setExistingLoading(false); }
  }

  async function sendDirectlyToExistingConversation(context, conversation) {
    if (existingTransfer?.pending) return;
    setExistingTransfer({ pending: true, contextId: context.id, destinationId: conversation.id, destinationTitle: conversation.title, phase: "Appending selected context to the existing Codex conversation…" });
    try {
      const result = await sendSavedContextToExistingCodex(context, conversation.id);
      setExistingTransfer({ pending: false, contextId: context.id, result });
      setSavedMenu(null);
    } catch (requestError) {
      setExistingTransfer({ pending: false, contextId: context.id, error: requestError.message, threadId: requestError.details?.threadId ?? conversation.id });
    }
  }

  async function copyThreadId(threadId) {
    try { await navigator.clipboard?.writeText(threadId); setTransfer((current) => current?.result ? { ...current, copied: true } : current); }
    catch { setTransfer((current) => current?.result ? { ...current, copyError: true } : current); }
  }

  const projectState = <>
    {loading && <div className="large-state">Reading the authorized project…</div>}
    {error && <div className="large-state error-state"><strong>Project unavailable</strong><span>{error}</span></div>}
  </>;

  if (view === "project") return <div className="general-page"><section className="workspace-section project-section">
    <div className="section-heading"><div><button className="back-link" type="button" onClick={() => setView("overview")}>← Projects</button><h2>{projectData?.project.name ?? "Project"}</h2><p>Folder hierarchy only. Counts exclude generated, sensitive, and linked locations.</p></div>{projectData && <code className="root-path">{projectData.project.rootPath}</code>}</div>
    {projectState}{projectData && <ProjectGraph projectData={projectData} />}
  </section></div>;

  if (view === "codex") return <div className="codex-page"><CodexContextWidget workspace onClose={() => setView("overview")} onSaveContext={saveContext} /></div>;

  const openedSavedContext = savedContexts.find((context) => context.id === openedSavedContextId);
  if (view === "saved-context" && openedSavedContext) return <div className="codex-page"><ContextEditor title={openedSavedContext.title} blocks={openedSavedContext.blocks} setBlocks={() => {}} readOnly onBack={() => setView("overview")} /></div>;
  if (view === "existing-context" && existingDestination && existingDestinationData) return <div className="codex-page"><ExistingConversationEditor destination={existingDestinationData} incoming={existingDestination.context} onBack={() => setView("overview")} onSave={saveContext} /></div>;

  return <div className="general-page">
    <header className="page-header"><div><span className="eyebrow">Developer workspace</span><h1>General</h1><p>Choose a connected project or an external coding model.</p></div></header>
    <section className="overview-section">
      <div className="section-heading compact-heading"><div><h2>Projects</h2><p>Projects currently connected to this local Kogknit workspace.</p></div></div>
      {projectState}
      {projectData && <div className="project-table-frame"><table className="project-table"><thead><tr><th>Project</th><th>Path</th><th>Folders</th><th>Files</th></tr></thead><tbody><tr>
        <td><button className="project-link" type="button" onClick={() => setView("project")}>{projectData.project.name}</button></td><td><code>{projectData.project.rootPath}</code></td><td>{projectData.project.counts.totalSubfolders}</td><td>{projectData.project.counts.totalFiles}</td>
      </tr></tbody></table></div>}
    </section>
    <section className="overview-section models-section">
      <div className="section-heading compact-heading"><div><h2>External models connected</h2><p>Open a model to browse its available local context.</p></div></div>
      <div className="connected-models-grid"><button className="model-card" type="button" onClick={() => setView("codex")}><span className="codex-source-icon" aria-hidden="true"><span>C</span></span><span><strong>Codex</strong><small>Local conversation history and context</small></span><span className="model-card-action">Open →</span></button>
      <div className="saved-contexts-panel"><div><strong>Saved contexts</strong><small>Browser-local testing snapshots</small></div>{savedContexts.length ? <div className="saved-context-list">{savedContexts.map((context) => <button className="saved-context-card" key={context.id} type="button" onClick={() => { setOpenedSavedContextId(context.id); setView("saved-context"); }} onContextMenu={(event) => openSavedMenu(context, event)} onKeyDown={(event) => { if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { const rect = event.currentTarget.getBoundingClientRect(); openSavedMenu(context, { clientX: rect.right, clientY: rect.bottom, preventDefault: () => event.preventDefault() }); } }}><b>{context.title}</b><span>{context.blocks.length} context block{context.blocks.length === 1 ? "" : "s"}</span></button>)}</div> : <p>Saved context snapshots will appear here.</p>}
      {transfer && <section className={`saved-transfer-status ${transfer.pending ? "pending" : transfer.error ? "error" : "success"}`} aria-live="polite">{transfer.pending ? <><b>Transferring to Codex</b><span>{transfer.phase}</span></> : transfer.error ? <><b>Transfer could not be verified</b><span>{transfer.error}</span>{transfer.threadId && <code>Created thread: {transfer.threadId}</code>}</> : <><b>Context transferred successfully</b><span>Destination: Codex · {transfer.result.title}</span><span>{transfer.result.transferredBlockCount} selected context block{transfer.result.transferredBlockCount === 1 ? "" : "s"} transferred</span><code>Thread ID: {transfer.result.threadId}</code><div><button type="button" onClick={() => copyThreadId(transfer.result.threadId)}>{transfer.copied ? "Copied" : "Copy thread ID"}</button></div><small>{transfer.result.instructions}</small><small>Persistence: {transfer.result.persistence.appearsInAppServerList ? "visible in App Server history list" : "not listed by App Server yet"}. VS Code history visibility is not automatically verified.</small></>}</section>}</div></div>
    </section>
    {existingTransfer && <section className={`saved-transfer-status ${existingTransfer.pending ? "pending" : existingTransfer.error ? "error" : "success"}`} aria-live="polite">{existingTransfer.pending ? <><b>Sending context to existing Codex conversation</b><span>{existingTransfer.phase}</span></> : existingTransfer.error ? <><b>Context was not sent</b><span>{existingTransfer.error}</span><code>Destination thread: {existingTransfer.threadId}</code><small>If Codex reports an active writer, close or release that conversation in VS Code and retry. No automatic retry was performed.</small></> : <><b>Context successfully sent to existing conversation.</b><span>Destination: {existingTransfer.result.destinationTitle}</span><code>Thread ID: {existingTransfer.result.threadId}</code><small>{existingTransfer.result.instructions}</small></>}</section>}
    {savedMenu && (() => {
      const context = savedContexts.find((item) => item.id === savedMenu.contextId);
      if (!context) return null;
      const filtered = codexConversations.filter((conversation) => (conversation.title ?? "").toLowerCase().includes(conversationSearch.toLowerCase()));
      return <div className="saved-context-menu" role="menu" aria-label={`Actions for ${context.title}`} style={{ left: savedMenu.left, top: savedMenu.top }}>
        {savedMenu.stage === "actions" && <button type="button" role="menuitem" onClick={() => setSavedMenu({ ...savedMenu, stage: "providers" })}>Send to <span>›</span></button>}
        {savedMenu.stage === "providers" && <><button type="button" className="menu-back" onClick={() => setSavedMenu({ ...savedMenu, stage: "actions" })}>‹ Back</button><button type="button" role="menuitem" onClick={openCodexDestinationSelector}>Codex <span>›</span></button><button type="button" disabled>Claude — not connected</button><button type="button" disabled>Gemini — not connected</button></>}
        {savedMenu.stage === "codex" && <><button type="button" className="menu-back" onClick={() => setSavedMenu({ ...savedMenu, stage: "providers" })}>‹ Providers</button><button type="button" className="menu-new-conversation" onClick={() => transferToNewCodex(context)} disabled={transfer?.pending}>+ New conversation</button><input autoFocus aria-label="Search Codex conversations" placeholder="Search conversations" value={conversationSearch} onChange={(event) => setConversationSearch(event.target.value)} />{conversationLoading || existingLoading ? <p>Loading actual Codex conversation…</p> : conversationError ? <p className="menu-error">{conversationError}</p> : <div className="menu-conversation-list">{filtered.length ? filtered.map((conversation) => <button key={conversation.id} type="button" className={selectedExistingConversation?.id === conversation.id ? "selected-destination" : ""} onClick={() => setSelectedExistingConversation(conversation)}><b>{conversation.title || "Untitled conversation"}</b><small>{formatConversationDate(conversation.latestActivityAt ?? conversation.createdAt)} · Existing conversation</small></button>) : <p>No imported Codex conversations match.</p>}{selectedExistingConversation && <div className="existing-destination-actions"><button type="button" className="menu-send-existing" disabled={existingTransfer?.pending} onClick={() => sendDirectlyToExistingConversation(context, selectedExistingConversation)}>{existingTransfer?.pending ? "Sending…" : "Send context"}</button><button type="button" className="menu-preview-conversation" onClick={() => previewExistingConversation(context, selectedExistingConversation)}>Preview &amp; edit</button></div>}</div>}</>}
      </div>;
    })()}
  </div>;
}
