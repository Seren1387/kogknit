// Central browser API wrapper keeps components unaware of server URLs and response parsing details.

async function requestJson(url, options) {
  const response = await fetch(url, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options?.headers ?? {}) },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Local request failed with status ${response.status}.`);
    error.details = body;
    throw error;
  }
  return body;
}

export function getProjectStructure() {
  return requestJson("/api/project");
}

export function getCodexConversations() {
  return requestJson("/api/codex/conversations");
}

export function refreshCodexConversations() {
  return requestJson("/api/codex/refresh", { method: "POST" });
}

/** Query exchange navigation without ever requesting raw JSONL or arbitrary files from the browser. */
export function getCodexConversation(conversationId, selection = {}) {
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(selection)) {
    if (value !== undefined && value !== null && value !== "") parameters.set(key, String(value));
  }
  return requestJson(`/api/codex/conversations/${encodeURIComponent(conversationId)}?${parameters}`);
}

/** Sends the browser-local snapshot to the trusted local server, never to a cloud service. */
export function transferSavedContextToNewCodex(context) {
  return requestJson("/api/codex/transfers/new", {
    method: "POST",
    body: JSON.stringify({ title: context.title, blocks: context.blocks }),
  });
}

/** Apply the only currently supported existing-thread operation: verified append. */
export function appendSavedContextToCodexConversation(plan) {
  return requestJson("/api/codex/transfers/existing", { method: "POST", body: JSON.stringify(plan) });
}

/** Direct append is deliberately independent of the advanced preview draft. */
export function sendSavedContextToExistingCodex(context, destinationConversationId) {
  return requestJson("/api/codex/transfers/existing/append", {
    method: "POST",
    body: JSON.stringify({ title: context.title, blocks: context.blocks, destinationConversationId }),
  });
}
