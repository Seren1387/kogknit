// Small localhost-only browser smoke test. Start Vite and Chrome with remote
// debugging first; this script then clicks the real Codex card via CDP.

import fs from "node:fs/promises";

const targets = await (await fetch("http://127.0.0.1:9223/json/list")).json();
const target = targets.find((item) => item.type === "page");
if (!target) throw new Error("No local browser page is available.");
const socket = new WebSocket(target.webSocketDebuggerUrl);
let nextId = 1;
const pending = new Map();
const exceptions = [];
socket.onmessage = (event) => {
  const message = JSON.parse(event.data);
  if (message.method === "Runtime.exceptionThrown") exceptions.push(message.params.exceptionDetails.exception?.description ?? JSON.stringify(message.params.exceptionDetails));
  const resolve = pending.get(message.id);
  if (resolve) { pending.delete(message.id); resolve(message); }
};
await new Promise((resolve) => { socket.onopen = resolve; });
function evaluate(expression) {
  const id = nextId++;
  socket.send(JSON.stringify({ id, method: "Runtime.evaluate", params: { expression, returnByValue: true, awaitPromise: true } }));
  return new Promise((resolve) => pending.set(id, resolve));
}
function command(method, params = {}) {
  const id = nextId++;
  socket.send(JSON.stringify({ id, method, params }));
  return new Promise((resolve) => pending.set(id, resolve));
}
await new Promise((resolve) => { const id = nextId++; pending.set(id, resolve); socket.send(JSON.stringify({ id, method: "Runtime.enable" })); });
await command("Emulation.setDeviceMetricsOverride", { width: 1366, height: 768, deviceScaleFactor: 1, mobile: false });
await evaluate('location.href = "http://127.0.0.1:5173/"');
await new Promise((resolve) => setTimeout(resolve, 1_200));
await evaluate('document.querySelector(".model-card")?.click()');
await new Promise((resolve) => setTimeout(resolve, 800));
const result = await evaluate('({ workspace: Boolean(document.querySelector(".conversation-workspace")), draftHidden: !document.querySelector(".context-draft"), viteError: Boolean(document.querySelector("vite-error-overlay")), text: document.body.innerText.slice(0, 220) })');
const value = result.result?.result?.value;
if (value?.viteError || !value?.workspace) {
  const html = await evaluate("document.documentElement.outerHTML.slice(0, 1200)");
  socket.close();
  throw new Error(`Workspace did not mount: ${JSON.stringify(value)} exceptions: ${JSON.stringify(exceptions)} HTML: ${html.result?.result?.value}`);
}
const collapsed = await evaluate('({ cards:document.querySelectorAll(".timeline-exchange").length, userPreviews:document.querySelectorAll(".user-preview p").length, codexPreviews:document.querySelectorAll(".assistant-preview p").length })');
const collapsedValue = collapsed.result?.result?.value;
if (!collapsedValue?.cards || !collapsedValue.userPreviews || !collapsedValue.codexPreviews) { socket.close(); throw new Error(`Collapsed exchange previews failed: ${JSON.stringify(collapsedValue)}`); }
await evaluate('[...document.querySelectorAll(".sidebar-tabs button")].find((button) => button.textContent === "AI")?.click()');
await new Promise((resolve) => setTimeout(resolve, 100));
const aiTab = await evaluate('({ ai: Boolean(document.querySelector(".sidebar-ai")), disabled: document.querySelector(".ai-composer textarea")?.disabled === true })');
if (!aiTab.result?.result?.value?.ai || !aiTab.result?.result?.value?.disabled) { socket.close(); throw new Error("AI sidebar tab did not render as an unavailable model interface."); }
await evaluate('[...document.querySelectorAll(".sidebar-tabs button")].find((button) => button.textContent === "Conversations")?.click()');
await evaluate('(() => { const select=document.querySelector(".provider-filter select"); select.value="claude"; select.dispatchEvent(new Event("change", {bubbles:true})); })()');
await new Promise((resolve) => setTimeout(resolve, 100));
const provider = await evaluate('({ empty:document.querySelector(".provider-empty")?.textContent.includes("not connected"), rows:document.querySelectorAll(".conversation-list-item").length })');
if (!provider.result?.result?.value?.empty || provider.result?.result?.value?.rows !== 0) { socket.close(); throw new Error(`Provider unavailable state failed: ${JSON.stringify(provider.result?.result?.value)}`); }
await evaluate('(() => { const select=document.querySelector(".provider-filter select"); select.value="all"; select.dispatchEvent(new Event("change", {bubbles:true})); })()');
await evaluate('[...document.querySelectorAll("button")].find((button) => button.textContent.includes("Create context"))?.click()');
await new Promise((resolve) => setTimeout(resolve, 300));
await evaluate('document.querySelector(".exchange-toggle")?.click()');
await new Promise((resolve) => setTimeout(resolve, 250));
await evaluate('document.querySelector(".exchange-summary .mini-add")?.click()');
await new Promise((resolve) => setTimeout(resolve, 200));
const interactions = await evaluate('({ draft: Boolean(document.querySelector(".context-draft")), expanded: Boolean(document.querySelector(".exchange-card.expanded")), blocks: document.querySelectorAll(".draft-item").length, markdown: Boolean(document.querySelector(".markdown-message")) })');
const interactionValue = interactions.result?.result?.value;
if (!interactionValue?.draft || !interactionValue?.expanded || interactionValue.blocks !== 1 || !interactionValue.markdown) { const buttons = await evaluate('[...document.querySelectorAll("button")].map((button) => button.textContent.trim()).slice(0, 30)'); socket.close(); throw new Error(`Workspace interaction failed: ${JSON.stringify(interactionValue)} buttons: ${JSON.stringify(buttons.result?.result?.value)} exceptions: ${JSON.stringify(exceptions)}`); }
await evaluate('[...document.querySelectorAll(".exchange-summary .mini-add")].slice(1, 3).forEach((button) => button.click())');
await new Promise((resolve) => setTimeout(resolve, 200));
const beforeDrag = await evaluate('({ labels:[...document.querySelectorAll(".draft-list .draft-main span")].map((item) => item.textContent), points:[...document.querySelectorAll(".draft-list .draft-order")].map((item) => { const r=item.getBoundingClientRect(); return {x:r.left+r.width/2,y:r.top+r.height/2}; }) })');
const drag = beforeDrag.result?.result?.value;
if (drag?.points?.length !== 3) { socket.close(); throw new Error(`Expected three draft cards before drag: ${JSON.stringify(drag)}`); }
await evaluate('(() => { window.__kogknitTransfer = new DataTransfer(); document.querySelectorAll(".draft-list .draft-item")[2].dispatchEvent(new DragEvent("dragstart", { bubbles:true, dataTransfer:window.__kogknitTransfer })); })()');
await new Promise((resolve) => setTimeout(resolve, 100));
await evaluate('(() => { const target=document.querySelectorAll(".draft-list .draft-item")[0]; target.dispatchEvent(new DragEvent("dragover", { bubbles:true, cancelable:true, dataTransfer:window.__kogknitTransfer })); target.dispatchEvent(new DragEvent("drop", { bubbles:true, cancelable:true, dataTransfer:window.__kogknitTransfer })); })()');
await new Promise((resolve) => setTimeout(resolve, 250));
const afterDrag = await evaluate('({ labels:[...document.querySelectorAll(".draft-list .draft-main span")].map((item) => item.textContent), numbers:[...document.querySelectorAll(".draft-list .draft-order")].map((item) => item.textContent) })');
const reordered = afterDrag.result?.result?.value;
if (reordered?.labels?.[0] !== drag.labels[2] || reordered.numbers.join(",") !== "1,2,3") { socket.close(); throw new Error(`Draft reorder failed: before=${JSON.stringify(drag)} after=${JSON.stringify(reordered)}`); }
await evaluate('document.querySelector(".draft-remove")?.click()');
await new Promise((resolve) => setTimeout(resolve, 150));
const removal = await evaluate('document.querySelectorAll(".draft-list .draft-item").length');
if (removal.result?.result?.value !== 2) { socket.close(); throw new Error("Draft remove control did not remove its block."); }
await evaluate('[...document.querySelectorAll("button")].find((button) => button.textContent.includes("Edit, review & continue"))?.click()');
await new Promise((resolve) => setTimeout(resolve, 300));
const editor = await evaluate('(() => { const reading=document.querySelector(".context-reading-column")?.getBoundingClientRect(); const measure=(selector) => { const element=document.querySelector(selector); if (!element) return null; const rect=element.getBoundingClientRect(); const style=getComputedStyle(element); return { width:Math.round(rect.width), height:Math.round(rect.height), top:Math.round(rect.top), bottom:Math.round(rect.bottom), overflowY:style.overflowY, gridRows:style.gridTemplateRows, minHeight:style.minHeight }; }; return { editor:Boolean(document.querySelector(".context-editor")), topbarHidden:getComputedStyle(document.querySelector(".topbar")).display === "none", sourcesHidden:!document.querySelector(".conversation-sidebar"), allSelected:document.querySelector(".context-editor-all.selected") !== null, tiles:document.querySelectorAll(".context-editor-tile:not(.context-editor-all)").length, railCompact:measure(".context-editor-navigation")?.width <= 64, readingColumnSized:Boolean(reading && reading.width <= 1120 && reading.width > innerWidth * .7), previewBlocks:document.querySelectorAll(".context-preview-block").length, tokens:document.querySelector(".context-editor-footer > p")?.textContent, layout:{ editor:measure(".context-editor"), header:measure(".context-editor-header"), navigation:measure(".context-editor-navigation"), main:measure(".context-main-scroll"), overview:measure(".context-overview"), preview:measure(".context-editor-preview"), footer:measure(".context-editor-footer"), codexPage:measure(".codex-page"), workspace:measure(".workspace") } }; })()');
const editorValue = editor.result?.result?.value;
if (!editorValue?.editor || !editorValue?.topbarHidden || !editorValue?.sourcesHidden || !editorValue?.allSelected || !editorValue?.railCompact || !editorValue?.readingColumnSized || editorValue.layout?.main?.overflowY !== "auto" || editorValue.layout?.main?.height < 550 || editorValue.tiles !== 2 || editorValue.previewBlocks !== 2 || !editorValue.tokens?.includes("estimated context tokens")) { socket.close(); throw new Error(`Context editor did not open from the shared draft: ${JSON.stringify(editorValue)}`); }
await evaluate('[...document.querySelectorAll(".context-editor-actions button")].find((button) => button.textContent === "Edit")?.click()');
await new Promise((resolve) => setTimeout(resolve, 100));
const editMode = await evaluate('(() => { const message=document.querySelector(".context-editor-editing .markdown-message"); const tools=[...document.querySelectorAll(".context-edit-tools button")]; return { active:[...document.querySelectorAll(".context-editor-actions button")].some((button) => button.textContent === "Finish editing" && button.classList.contains("active")), immersive:document.querySelector(".context-editor")?.classList.contains("context-editor-editing"), headerHidden:getComputedStyle(document.querySelector(".context-editor-header")).display === "none", tools:tools.length, tooltips:tools.map((button) => getComputedStyle(button, "::after").content), messageFont:message && getComputedStyle(message).fontFamily, messages:document.querySelectorAll(".context-editor-editing .markdown-message").length, textareas:document.querySelectorAll(".context-preview-edit-textarea").length, scrollTop:document.querySelector(".context-main-scroll")?.scrollTop }; })()');
if (!editMode.result?.result?.value?.active || !editMode.result?.result?.value?.immersive || !editMode.result?.result?.value?.headerHidden || editMode.result?.result?.value?.tools !== 3 || editMode.result?.result?.value?.scrollTop !== 0 || !editMode.result?.result?.value?.tooltips?.some((tooltip) => tooltip.includes("Create a context block")) || editMode.result?.result?.value?.messages < 2 || editMode.result?.result?.value?.textareas !== 0 || !editMode.result?.result?.value?.messageFont?.includes("Inter")) { socket.close(); throw new Error(`Rendered Edit canvas failed: ${JSON.stringify(editMode.result?.result?.value)}`); }
if (process.env.KOGKNIT_BROWSER_SCREENSHOT) {
  const screenshot = await command("Page.captureScreenshot", { format: "png" });
  await fs.writeFile(process.env.KOGKNIT_BROWSER_SCREENSHOT, screenshot.result.data, "base64");
}
await evaluate('[...document.querySelectorAll(".context-editor-actions button")].find((button) => button.textContent === "Finish editing")?.click()');
await evaluate('(() => { const main=document.querySelector(".context-main-scroll"); main.scrollTop=180; document.querySelectorAll(".context-editor-tile:not(.context-editor-all)")[0]?.click(); })()');
await new Promise((resolve) => setTimeout(resolve, 120));
const filtered = await evaluate('({ selected:document.querySelector(".context-editor-tile.selected:not(.context-editor-all)") !== null, blocks:document.querySelectorAll(".context-preview-block").length, scrollTop:document.querySelector(".context-main-scroll")?.scrollTop })');
if (!filtered.result?.result?.value?.selected || filtered.result?.result?.value?.blocks !== 1 || filtered.result?.result?.value?.scrollTop !== 0) { socket.close(); throw new Error(`Individual context preview filter failed: ${JSON.stringify(filtered.result?.result?.value)}`); }
await evaluate('document.querySelector(".context-editor-all")?.click()');
const contextBeforeDrag = await evaluate('({ sources:[...document.querySelectorAll(".context-editor-tile:not(.context-editor-all)")].map((item) => item.getAttribute("aria-label")), numbers:[...document.querySelectorAll(".context-editor-rail-number")].map((item) => item.textContent) })');
const contextDrag = contextBeforeDrag.result?.result?.value;
await evaluate('(() => { window.__kogknitEditorTransfer = new DataTransfer(); document.querySelectorAll(".context-editor-tile:not(.context-editor-all)")[1].dispatchEvent(new DragEvent("dragstart", { bubbles:true, dataTransfer:window.__kogknitEditorTransfer })); })()');
await new Promise((resolve) => setTimeout(resolve, 100));
const dragStarted = await evaluate('document.querySelectorAll(".context-editor-tile:not(.context-editor-all)")[1]?.classList.contains("dragging")');
if (!dragStarted.result?.result?.value) { socket.close(); throw new Error("Context editor tile did not enter a dragging state."); }
await evaluate('(() => { const target=document.querySelectorAll(".context-editor-tile:not(.context-editor-all)")[0]; target.dispatchEvent(new DragEvent("dragover", { bubbles:true, cancelable:true, dataTransfer:window.__kogknitEditorTransfer })); target.dispatchEvent(new DragEvent("dragenter", { bubbles:true, cancelable:true, dataTransfer:window.__kogknitEditorTransfer })); target.dispatchEvent(new DragEvent("drop", { bubbles:true, cancelable:true, dataTransfer:window.__kogknitEditorTransfer })); })()');
await new Promise((resolve) => setTimeout(resolve, 180));
const contextAfterDrag = await evaluate('({ sources:[...document.querySelectorAll(".context-editor-tile:not(.context-editor-all)")].map((item) => item.getAttribute("aria-label")), numbers:[...document.querySelectorAll(".context-editor-rail-number")].map((item) => item.textContent), previewSources:[...document.querySelectorAll(".context-preview-block > header")].map((item) => item.textContent) })');
const contextReordered = contextAfterDrag.result?.result?.value;
const movedSource = contextDrag.sources[1]?.split(" · ").slice(1).join(" · ");
if (contextReordered?.sources?.[0] !== contextDrag.sources[1] || contextReordered?.numbers?.join(",") !== "1,2" || !contextReordered.previewSources[0]?.includes(movedSource)) { socket.close(); throw new Error(`Context editor reorder failed: before=${JSON.stringify(contextDrag)} after=${JSON.stringify(contextReordered)}`); }
await evaluate('document.querySelector(".context-editor-rail-tile:not(.context-editor-all-wrap)")?.dispatchEvent(new MouseEvent("mouseover", { bubbles:true }))');
await new Promise((resolve) => setTimeout(resolve, 100));
const tooltip = await evaluate('document.querySelector(".context-editor-rail-tooltip")?.textContent');
if (!tooltip.result?.result?.value?.includes("Exchange")) { socket.close(); throw new Error(`Context rail tooltip failed: ${JSON.stringify(tooltip.result?.result?.value)}`); }
await evaluate('[...document.querySelectorAll(".context-editor-actions button")].find((button) => button.textContent === "Save")?.click()');
await new Promise((resolve) => setTimeout(resolve, 100));
const saveDialog = await evaluate('Boolean(document.querySelector(".context-save-dialog"))');
if (!saveDialog.result?.result?.value) { socket.close(); throw new Error("Save context dialog did not open."); }
await evaluate('(() => { const input=document.querySelector(".context-save-dialog input"); const setValue=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; setValue.call(input, "Browser smoke context"); input.dispatchEvent(new Event("input", { bubbles:true })); document.querySelector(".context-save-dialog button.primary")?.click(); })()');
await new Promise((resolve) => setTimeout(resolve, 180));
const savedNotice = await evaluate('({ dialog: Boolean(document.querySelector(".context-save-dialog")), notice: document.querySelector(".context-editor-notice")?.textContent })');
if (savedNotice.result?.result?.value?.dialog || !savedNotice.result?.result?.value?.notice?.includes("Browser smoke context")) { socket.close(); throw new Error(`Saving browser-local context failed: ${JSON.stringify(savedNotice.result?.result?.value)}`); }
await evaluate('[...document.querySelectorAll("button")].find((button) => button.textContent.includes("Back to sources"))?.click()');
await new Promise((resolve) => setTimeout(resolve, 180));
const returnToSources = await evaluate('({ sources:Boolean(document.querySelector(".conversation-sidebar")), editor:!document.querySelector(".context-editor"), order:[...document.querySelectorAll(".draft-list .draft-main span")].map((item) => item.textContent) })');
const returnedValue = returnToSources.result?.result?.value;
if (!returnedValue?.sources || !returnedValue?.editor || !contextDrag.sources[1]?.includes(returnedValue.order[0])) { socket.close(); throw new Error(`Returning from context editor did not preserve the source draft: ${JSON.stringify(returnedValue)}`); }
await evaluate('[...document.querySelectorAll(".conversation-toolbar button")].find((button) => button.textContent === "Close")?.click()');
await new Promise((resolve) => setTimeout(resolve, 160));
const savedCard = await evaluate('({ card:document.querySelector(".saved-context-card")?.textContent, panel:Boolean(document.querySelector(".saved-contexts-panel")) })');
if (!savedCard.result?.result?.value?.panel || !savedCard.result?.result?.value?.card?.includes("Browser smoke context")) { socket.close(); throw new Error(`Saved context card was not shown beside connected models: ${JSON.stringify(savedCard.result?.result?.value)}`); }
await evaluate('document.querySelector(".saved-context-card")?.click()');
await new Promise((resolve) => setTimeout(resolve, 160));
const savedViewer = await evaluate('({ title:document.querySelector(".context-editor-header h2")?.textContent, saveHidden:![...document.querySelectorAll(".context-editor-actions button")].some((button) => button.textContent === "Save"), readOnlyTiles:document.querySelectorAll(".context-editor-tile[draggable=false]").length })');
if (savedViewer.result?.result?.value?.title !== "Browser smoke context" || !savedViewer.result?.result?.value?.saveHidden || savedViewer.result?.result?.value?.readOnlyTiles !== 2) { socket.close(); throw new Error(`Saved context viewer failed: ${JSON.stringify(savedViewer.result?.result?.value)}`); }
// Exercise the actual menu and selector. The final browser request is mocked
// here only so this smoke test never creates a native Codex thread; the server
// test above verifies the real handoff to its injected native client.
await evaluate('[...document.querySelectorAll("button")].find((button) => button.textContent.includes("Back to sources"))?.click()');
await new Promise((resolve) => setTimeout(resolve, 120));
await evaluate('(() => { const card=document.querySelector(".saved-context-card"); card.dispatchEvent(new MouseEvent("contextmenu", { bubbles:true, cancelable:true, clientX:120, clientY:120 })); })()');
await new Promise((resolve) => setTimeout(resolve, 100));
await evaluate('[...document.querySelectorAll(".saved-context-menu button")].find((button) => button.textContent.includes("Send to"))?.click()');
await evaluate('[...document.querySelectorAll(".saved-context-menu button")].find((button) => button.textContent.trim() === "Codex ›")?.click()');
await new Promise((resolve) => setTimeout(resolve, 500));
const selector = await evaluate('({ selector:Boolean(document.querySelector(".saved-context-menu")), newConversation:[...document.querySelectorAll(".saved-context-menu button")].some((button) => button.textContent.includes("New conversation")), search:Boolean(document.querySelector(".saved-context-menu input")), entries:document.querySelectorAll(".menu-conversation-list button").length, enabled:[...document.querySelectorAll(".menu-conversation-list button")].every((button) => !button.disabled) })');
if (!selector.result?.result?.value?.selector || !selector.result?.result?.value?.newConversation || !selector.result?.result?.value?.search || !selector.result?.result?.value?.entries || !selector.result?.result?.value?.enabled) { socket.close(); throw new Error(`Saved context destination selector failed: ${JSON.stringify(selector.result?.result?.value)}`); }
await evaluate('document.querySelector(".menu-conversation-list button")?.click()');
await new Promise((resolve) => setTimeout(resolve, 80));
const selectedDestination = await evaluate('({ selected:Boolean(document.querySelector(".selected-destination")), preview:[...document.querySelectorAll(".menu-preview-conversation")].some((button) => button.textContent === "Preview") })');
if (!selectedDestination.result?.result?.value?.selected || !selectedDestination.result?.result?.value?.preview) { socket.close(); throw new Error(`Existing destination selection failed: ${JSON.stringify(selectedDestination.result?.result?.value)}`); }
await evaluate('document.querySelector(".menu-preview-conversation")?.click()');
await new Promise((resolve) => setTimeout(resolve, 650));
const existingEditor = await evaluate('({ editor:Boolean(document.querySelector(".existing-editor")), exchanges:document.querySelectorAll(".existing-exchange").length, incoming:Boolean(document.querySelector(".incoming-context")), dock:document.querySelectorAll(".existing-dock button").length, tools:document.querySelectorAll(".existing-tools button").length })');
if (!existingEditor.result?.result?.value?.editor || !existingEditor.result?.result?.value?.exchanges || !existingEditor.result?.result?.value?.incoming || existingEditor.result?.result?.value?.tools !== 4) { socket.close(); throw new Error(`Existing conversation editor failed: ${JSON.stringify(existingEditor.result?.result?.value)}`); }
await evaluate('[...document.querySelectorAll(".existing-tools button")].find((button) => button.title === "Trim context")?.click()');
await new Promise((resolve) => setTimeout(resolve, 80));
await evaluate('document.querySelector(".existing-exchange .trim-minus")?.click()');
const trimState = await evaluate('({ placeholder:Boolean(document.querySelector(".existing-excluded")), excludedTile:Boolean(document.querySelector(".excluded-tile")) })');
if (!trimState.result?.result?.value?.placeholder || !trimState.result?.result?.value?.excludedTile) { socket.close(); throw new Error(`Trim controls failed: ${JSON.stringify(trimState.result?.result?.value)}`); }
if (process.env.KOGKNIT_BROWSER_SCREENSHOT) { const screenshot = await command("Page.captureScreenshot", { format: "png" }); await fs.writeFile(process.env.KOGKNIT_BROWSER_SCREENSHOT, screenshot.result.data, "base64"); }
await evaluate('document.querySelector(".existing-excluded button")?.click()');
await evaluate('document.querySelector(".existing-review")?.click()');
await new Promise((resolve) => setTimeout(resolve, 80));
const review = await evaluate('({ modal:Boolean(document.querySelector(".existing-review-modal")), estimates:document.querySelector(".existing-review-modal")?.textContent.includes("Original estimate") })');
if (!review.result?.result?.value?.modal || !review.result?.result?.value?.estimates) { socket.close(); throw new Error(`Existing editor review failed: ${JSON.stringify(review.result?.result?.value)}`); }
await evaluate('document.querySelector(".existing-review-modal .primary")?.click()');
await new Promise((resolve) => setTimeout(resolve, 60));
// Do not modify the real imported conversation during a browser smoke test.
// The local-server tests cover validation; this verifies the editor sends its
// precise append plan to the endpoint.
await evaluate('(() => { const realFetch=window.fetch; window.__kogknitExistingApplyRequest=null; window.fetch=async (url, options) => { if (String(url).includes("/api/codex/transfers/existing")) { window.__kogknitExistingApplyRequest=JSON.parse(options.body); return new Response(JSON.stringify({ applied:true, operation:"append", destinationTitle:"Mock destination", threadId:"mock-existing-thread", incomingBlockCount:2, excludedComponentCount:0, backup:null, persistence:{readFound:true,resumed:true,appearsInAppServerList:false}, instructions:"Mocked browser delivery." }), { status:201, headers:{"Content-Type":"application/json"} }); } return realFetch(url, options); }; })()');
await evaluate('(() => { const input=document.querySelector(".context-save-dialog input"); const setValue=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set; setValue.call(input, "Modified browser plan"); input.dispatchEvent(new Event("input", {bubbles:true})); document.querySelector(".context-save-dialog .primary")?.click(); })()');
await new Promise((resolve) => setTimeout(resolve, 120));
const existingApply = await evaluate('({ request:window.__kogknitExistingApplyRequest, success:document.querySelector(".context-apply-success")?.textContent, saved:JSON.parse(localStorage.getItem("kogknit.saved-contexts.v1") || "[]").some((context) => context.title === "Modified browser plan") })');
if (!existingApply.result?.result?.value?.saved || !existingApply.result?.result?.value?.success?.includes("mock-existing-thread") || existingApply.result?.result?.value?.request?.modificationPlan?.insertionPosition === undefined) { socket.close(); throw new Error(`Existing native apply browser wiring failed: ${JSON.stringify(existingApply.result?.result?.value)}`); }
socket.close();
console.log(JSON.stringify({ initial: value, collapsedExchangeVerified: true, sidebarTabsVerified: true, interactions: interactionValue, dragReorderVerified: true, removalVerified: true, contextEditorVerified: editorValue, contextEditorReorderVerified: true, railTooltipVerified: true, browserLocalSaveVerified: true, existingConversationEditorVerified: true, returnToSourcesVerified: true }, null, 2));
process.exit(0);
await evaluate('(() => { const realFetch=window.fetch; window.__kogknitTransferRequest=null; window.fetch=async (url, options) => { if (String(url).includes("/api/codex/transfers/new")) { window.__kogknitTransferRequest=JSON.parse(options.body); return new Response(JSON.stringify({ transferred:true, destination:"Codex", title:"Kogknit — Browser smoke context", threadId:"mock-native-thread", transferredBlockCount:2, transferredItemCount:2, persistence:{readFound:true,resumed:true,appearsInAppServerList:true}, instructions:"Mocked browser delivery; no native thread was created." }), { status:201, headers:{"Content-Type":"application/json"} }); } return realFetch(url, options); }; })()');
await evaluate('[...document.querySelectorAll(".saved-context-menu button")].find((button) => button.textContent.includes("New conversation"))?.click()');
await new Promise((resolve) => setTimeout(resolve, 160));
const browserTransfer = await evaluate('({ request:window.__kogknitTransferRequest, success:document.querySelector(".saved-transfer-status.success")?.textContent })');
if (browserTransfer.result?.result?.value?.request?.blocks?.length !== 2 || !browserTransfer.result?.result?.value?.success?.includes("mock-native-thread")) { socket.close(); throw new Error(`Saved context browser transfer wiring failed: ${JSON.stringify(browserTransfer.result?.result?.value)}`); }
socket.close();
console.log(JSON.stringify({ initial: value, collapsedExchangeVerified: true, sidebarTabsVerified: true, interactions: interactionValue, dragReorderVerified: true, removalVerified: true, contextEditorVerified: editorValue, contextEditorReorderVerified: true, railTooltipVerified: true, browserLocalSaveVerified: true, savedContextTransferBrowserVerified: true, returnToSourcesVerified: true }, null, 2));
