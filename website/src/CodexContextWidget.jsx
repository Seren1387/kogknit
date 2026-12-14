// Loads the cached main-conversation index and opens the full browser on demand.

import { useEffect, useState } from "react";
import ConversationViewer from "./ConversationViewer.jsx";
import { getCodexConversations, refreshCodexConversations } from "./websiteApi.js";

export default function CodexContextWidget({ workspace = false, onClose, onSaveContext }) {
  const [history, setHistory] = useState(null);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  async function loadHistory(refresh = false) {
    setLoading(true);
    setError("");
    try {
      if (refresh) await refreshCodexConversations();
      setHistory(await getCodexConversations());
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { loadHistory(); }, []);

  if (workspace) {
    if (loading) return <div className="workspace-loading">Importing local Codex conversations…</div>;
    if (error) return <div className="workspace-loading error-state">{error}</div>;
    return history && <ConversationViewer conversations={history.conversations} importedAt={history.importedAt}
      onClose={onClose ?? (() => {})} onSaveContext={onSaveContext} />;
  }

  return (
    <>
      <div className="context-widget">
        <div className="codex-source-icon" aria-hidden="true"><span>C</span></div>
        <div className="context-widget-copy">
          <span className="eyebrow">Available local history</span>
          <h3>Codex</h3>
          {loading && <p>Importing local conversations…</p>}
          {error && <p className="inline-error">{error}</p>}
          {!loading && !error && <p>{history?.count ?? 0} main conversations available</p>}
        </div>
        <div className="context-widget-actions">
          <button className="quiet-button" type="button" disabled={loading} onClick={() => loadHistory(true)}>Refresh</button>
          <button className="primary-button" type="button" disabled={loading || error || !history?.count}
            onClick={() => setDetailsOpen(true)}>See details</button>
        </div>
      </div>
      {detailsOpen && history && (
        <ConversationViewer conversations={history.conversations} importedAt={history.importedAt}
          onClose={() => setDetailsOpen(false)} />
      )}
    </>
  );
}
