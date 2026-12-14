// Draft-only editor for an imported conversation. It deliberately keeps all
// source records in memory and produces a browser-local modification plan;
// it never calls a native Codex write or injection endpoint.
import { useEffect, useMemo, useRef, useState } from "react";
import MessageRenderer from "./MessageRenderer.jsx";
import { estimateTokens } from "./tokenCounter.js";

const text = (value) => String(value ?? "");
const responseText = (exchange) => (exchange.finalResponses?.length ? exchange.finalResponses : exchange.assistantResponses ?? []).map((item) => item.text).join("\n\n");
const metadataText = (exchange) => Object.entries(exchange.metadata ?? {}).filter(([, value]) => value != null).map(([key, value]) => `${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`).join("\n");
const componentId = (exchange, kind, id = "main") => `${exchange.id ?? exchange.index}:${kind}:${id}`;

// One deterministic serialization is used by both token estimates. UI labels
// and excluded placeholders never enter this text, so estimates track the
// assembled historical package rather than the currently filtered canvas.
function assemblePlanText(exchanges, incoming, excluded) {
  const parts = [];
  for (const item of exchanges) {
    if (item.kind === "incoming") { parts.push(`INCOMING SAVED CONTEXT: ${incoming.title}\n${incoming.blocks.map((block) => block.workingContent ?? block.originalContent ?? "").join("\n\n")}`); continue; }
    const exchange = item.exchange;
    const add = (id, label, value) => { if (!excluded[id] && text(value).trim()) parts.push(`EXCHANGE ${exchange.index} · ${label}\n${value}`); };
    add(componentId(exchange, "prompt"), "USER PROMPT", exchange.userRequest?.text);
    const answers = exchange.finalResponses?.length ? exchange.finalResponses : exchange.assistantResponses ?? [];
    answers.forEach((answer, index) => add(componentId(exchange, "response", answer.id ?? index), "ASSISTANT RESPONSE", answer.text));
    (exchange.commentary ?? []).forEach((message, index) => add(componentId(exchange, "intermediate", message.id ?? index), "INTERMEDIATE UPDATE", message.text));
    (exchange.fileChanges ?? []).forEach((change, index) => { add(componentId(exchange, "activity", change.id ?? index), "FILE ACTIVITY", `${change.changeType ?? "changed"}: ${change.path}`); add(componentId(exchange, "diff", change.id ?? index), "RECORDED DIFF", change.diff); });
    add(componentId(exchange, "metadata"), "METADATA", metadataText(exchange));
  }
  return parts.join("\n\n---\n\n");
}

function isExchangeExcluded(exchange, excluded) { return excluded[componentId(exchange, "exchange")]; }
function exchangeComponentIds(exchange) {
  const answers = exchange.finalResponses?.length ? exchange.finalResponses : exchange.assistantResponses ?? [];
  return [componentId(exchange, "prompt"), ...answers.map((answer, index) => componentId(exchange, "response", answer.id ?? index)), ...(exchange.commentary ?? []).map((message, index) => componentId(exchange, "intermediate", message.id ?? index)), ...(exchange.fileChanges ?? []).flatMap((change, index) => [componentId(exchange, "activity", change.id ?? index), componentId(exchange, "diff", change.id ?? index)]), componentId(exchange, "metadata")];
}

function Excluded({ label, onRestore }) { return <div className="existing-excluded"><span>Excluded · {label}</span><button type="button" onClick={onRestore}>Restore</button></div>; }
function TrimButton({ label, onExclude }) { return <button type="button" className="trim-minus" onClick={onExclude} aria-label={`Exclude ${label}`} title={`Exclude ${label}`}>−</button>; }

function Diff({ change, trim, excluded, exclude, restore, index }) {
  const activityId = componentId(trim.exchange, "activity", change.id ?? index); const diffId = componentId(trim.exchange, "diff", change.id ?? index);
  return <section className="existing-evidence">
    {excluded[activityId] ? <Excluded label="File activity" onRestore={() => restore(activityId)} /> : <div className="existing-evidence-label">{change.changeType ?? "Changed"}: {change.path}{trim.active && <TrimButton label="file activity" onExclude={() => exclude(activityId)} />}</div>}
    {change.diff && (excluded[diffId] ? <Excluded label="Recorded diff" onRestore={() => restore(diffId)} /> : <><div className="existing-evidence-label">Recorded diff {trim.active && <TrimButton label="recorded diff" onExclude={() => exclude(diffId)} />}</div><pre className="diff-view">{change.diff.split("\n").map((line, lineIndex) => <code key={lineIndex} className={line.startsWith("+") ? "added" : line.startsWith("-") ? "removed" : ""}><i>{lineIndex + 1}</i>{line}</code>)}</pre></>)}
  </section>;
}

function Exchange({ exchange, trim, excluded, exclude, restore }) {
  const wholeId = componentId(exchange, "exchange");
  if (excluded[wholeId]) return <article className="existing-exchange"><div className="existing-exchange-heading"><span>Original exchange {exchange.index}</span><i /></div><Excluded label="Entire exchange" onRestore={() => restore(wholeId)} /></article>;
  const answers = exchange.finalResponses?.length ? exchange.finalResponses : exchange.assistantResponses ?? [];
  const promptId = componentId(exchange, "prompt"); const metaId = componentId(exchange, "metadata");
  return <article className="existing-exchange" id={`exchange-${exchange.index}`}>
    <div className="existing-exchange-heading"><span>Original exchange {exchange.index}</span><i />{trim.active && <TrimButton label="entire exchange" onExclude={() => exclude(wholeId, exchangeComponentIds(exchange))} />}</div>
    {excluded[promptId] ? <Excluded label="User prompt" onRestore={() => restore(promptId)} /> : <section className="existing-message existing-user"><small>You {trim.active && <TrimButton label="user prompt" onExclude={() => exclude(promptId)} />}</small><MessageRenderer text={exchange.userRequest?.text ?? ""} /></section>}
    {answers.map((answer, index) => { const id = componentId(exchange, "response", answer.id ?? index); return excluded[id] ? <Excluded key={id} label="Assistant response" onRestore={() => restore(id)} /> : <section className="existing-message existing-assistant" key={id}><small>Codex {trim.active && <TrimButton label="assistant response" onExclude={() => exclude(id)} />}</small><MessageRenderer text={answer.text} /></section>; })}
    {(exchange.commentary ?? []).map((message, index) => { const id = componentId(exchange, "intermediate", message.id ?? index); return excluded[id] ? <Excluded key={id} label="Intermediate message" onRestore={() => restore(id)} /> : <section className="existing-intermediate" key={id}><span>Intermediate update {trim.active && <TrimButton label="intermediate message" onExclude={() => exclude(id)} />}</span><MessageRenderer text={message.text} /></section>; })}
    {(exchange.fileChanges ?? []).map((change, index) => <Diff key={change.id ?? index} change={change} index={index} trim={{ active: trim.active, exchange }} excluded={excluded} exclude={exclude} restore={restore} />)}
    {metadataText(exchange) && (excluded[metaId] ? <Excluded label="Metadata" onRestore={() => restore(metaId)} /> : <section className="existing-metadata"><span>Selected metadata {trim.active && <TrimButton label="metadata" onExclude={() => exclude(metaId)} />}</span><pre>{metadataText(exchange)}</pre></section>)}
  </article>;
}

function Incoming({ incoming, expanded, setExpanded }) { return <article className="incoming-context"><header><span>Incoming context</span><b>{incoming.title}</b><small>{incoming.blocks.length} contained context blocks</small><button type="button" onClick={() => setExpanded(!expanded)}>{expanded ? "Collapse" : "Expand"}</button></header>{expanded && <div>{incoming.blocks.map((block, index) => <section key={block.id ?? index}><small>{block.type ?? "Context item"}</small><MessageRenderer text={block.workingContent ?? block.originalContent ?? ""} /></section>)}</div>}</article>; }

export default function ExistingConversationEditor({ destination, incoming, onBack, onSave }) {
  const original = useMemo(() => destination.exchanges ?? [], [destination]);
  const [order, setOrder] = useState(() => [...original.map((exchange) => ({ kind: "exchange", id: exchange.id ?? String(exchange.index), exchange })), { kind: "incoming", id: "incoming" }]);
  const [excluded, setExcluded] = useState({}); const [trim, setTrim] = useState(false); const [filter, setFilter] = useState("all");
  const [range, setRange] = useState({ start: 1, end: Math.min(10, original.length) }); const [selected, setSelected] = useState("all"); const [incomingOpen, setIncomingOpen] = useState(false); const [review, setReview] = useState(false); const [saveDialog, setSaveDialog] = useState(false); const [name, setName] = useState(""); const dragRef = useRef(null);
  useEffect(() => { document.body.classList.add("context-editor-open"); return () => document.body.classList.remove("context-editor-open"); }, []);
  const allOriginalText = useMemo(() => assemblePlanText(original.map((exchange) => ({ kind: "exchange", exchange })), incoming, {}), [original, incoming]);
  const proposedText = useMemo(() => assemblePlanText(order, incoming, excluded), [order, incoming, excluded]);
  const originalTokens = estimateTokens(allOriginalText); const proposedTokens = estimateTokens(proposedText); const removed = originalTokens - proposedTokens;
  const viewItems = selected === "all" ? order.filter((item) => item.kind === "incoming" || filter === "all" || (filter === "latest" ? item.exchange.index > original.length - 10 : item.exchange.index >= Number(range.start) && item.exchange.index <= Number(range.end))) : order.filter((item) => item.id === selected);
  const exclude = (id, children = []) => setExcluded((current) => ({ ...current, [id]: true, ...Object.fromEntries(children.map((child) => [child, true])) }));
  const restore = (id) => setExcluded((current) => ({ ...current, [id]: false }));
  const rangeAction = (keep) => { const start = Number(range.start); const end = Number(range.end); const updates = {}; original.forEach((exchange) => { const inside = exchange.index >= start && exchange.index <= end; if ((keep && !inside) || (!keep && inside)) { updates[componentId(exchange, "exchange")] = true; exchangeComponentIds(exchange).forEach((id) => { updates[id] = true; }); } }); setExcluded((current) => ({ ...current, ...updates })); };
  const partial = original.filter((exchange) => !excluded[componentId(exchange, "exchange")] && exchangeComponentIds(exchange).some((id) => excluded[id])).length; const whole = original.filter((exchange) => excluded[componentId(exchange, "exchange")]).length;
  const save = (event) => { event.preventDefault(); if (!name.trim()) return; const snapshot = { title: name.trim(), blocks: incoming.blocks, modificationPlan: { provider: "Codex", destinationConversationId: destination.id, destinationTitle: destination.title, originalExchangeIds: original.map((item) => item.id ?? item.index), previewLatestActivityAt: destination.latestActivityAt ?? null, excluded, insertionPosition: order.findIndex((item) => item.kind === "incoming"), originalTokens, proposedTokens, createdAt: new Date().toISOString(), retainedHistoricalText: proposedText, incomingContext: incoming } }; onSave(snapshot); setSaveDialog(false); };
  return <section className="existing-editor" aria-label="Editing existing Codex conversation"><header className="existing-header"><button type="button" onClick={onBack}>‹ Back</button><div><h2>{destination.title}</h2><span>Editing existing Codex conversation</span></div><button className="existing-review" type="button" onClick={() => setReview(true)}>Review changes</button></header>
    <div className="existing-toolbar"><div><button className={filter === "all" ? "active" : ""} onClick={() => setFilter("all")}>All history</button><button className={filter === "latest" ? "active" : ""} onClick={() => setFilter("latest")}>Latest 10</button><button className={filter === "range" ? "active" : ""} onClick={() => setFilter("range")}>Custom range</button>{filter === "range" && <><input value={range.start} type="number" min="1" max={original.length} onChange={(event) => setRange({ ...range, start: event.target.value })} /><span>to</span><input value={range.end} type="number" min="1" max={original.length} onChange={(event) => setRange({ ...range, end: event.target.value })} /></>}</div><span>{trim ? "Trim mode" : "Viewing only"} · {Object.values(excluded).filter(Boolean).length} exclusions</span>{trim && filter === "range" && <div className="range-actions"><button onClick={() => rangeAction(false)}>Exclude selected range</button><button onClick={() => rangeAction(true)}>Keep only range</button></div>}</div>
    <main className="existing-scroll"><div className="existing-reading-column">{viewItems.map((item) => item.kind === "incoming" ? <Incoming key="incoming" incoming={incoming} expanded={incomingOpen} setExpanded={setIncomingOpen} /> : <Exchange key={item.id} exchange={item.exchange} trim={{ active: trim }} excluded={excluded} exclude={exclude} restore={restore} />)}</div></main>
    <aside className="existing-tools"><button title="Add text">T</button><button title="AI editing is not configured">AI</button><button className={trim ? "active" : ""} onClick={() => setTrim(!trim)} title="Trim context">✂</button><button title="Create a context block">+</button></aside>
    <nav className="existing-dock" aria-label="Conversation navigation"><div><button className={selected === "all" ? "selected" : ""} onClick={() => setSelected("all")}><b>All</b><small>Proposed view</small></button>{order.map((item) => item.kind === "incoming" ? <button key="incoming" draggable onDragStart={() => { dragRef.current = "incoming"; }} onDragOver={(event) => event.preventDefault()} className={`incoming-tile ${selected === "incoming" ? "selected" : ""}`} onClick={() => setSelected("incoming")}><b>New context</b><small>{incoming.blocks.length} blocks</small></button> : <button key={item.id} onDragOver={(event) => event.preventDefault()} onDrop={() => { if (dragRef.current === "incoming") setOrder((current) => { const without = current.filter((entry) => entry.kind !== "incoming"); const target = without.findIndex((entry) => entry.id === item.id); return [...without.slice(0, target), { kind: "incoming", id: "incoming" }, ...without.slice(target)]; }); }} className={`${excluded[componentId(item.exchange, "exchange")] ? "excluded-tile" : exchangeComponentIds(item.exchange).some((id) => excluded[id]) ? "partial-tile" : ""} ${selected === item.id ? "selected" : ""}`} onClick={() => { setSelected(item.id); document.getElementById(`exchange-${item.exchange.index}`)?.scrollIntoView({ behavior: "smooth", block: "start" }); }}><b>{excluded[componentId(item.exchange, "exchange")] ? "Excluded" : `Exchange ${item.exchange.index}`}</b><small>{exchangeComponentIds(item.exchange).some((id) => excluded[id]) && !excluded[componentId(item.exchange, "exchange")] ? "✂ Partially trimmed" : "Original exchange"}</small></button>)}</div></nav>
    {review && <div className="existing-modal-backdrop"><section className="existing-review-modal"><h3>Review changes</h3><p>{destination.title}</p><div className="comparison"><span style={{ width: `${Math.min(100, Math.max(8, originalTokens ? proposedTokens / originalTokens * 100 : 100))}%` }} /></div><dl><dt>Original estimate</dt><dd>{originalTokens.toLocaleString()} tokens</dd><dt>Proposed estimate</dt><dd>{proposedTokens.toLocaleString()} tokens</dd><dt>{removed >= 0 ? "Removed" : "Added"}</dt><dd>{Math.abs(removed).toLocaleString()} tokens ({originalTokens ? Math.round(Math.abs(removed) / originalTokens * 100) : 0}%)</dd><dt>Excluded exchanges</dt><dd>{whole}</dd><dt>Partially trimmed exchanges</dt><dd>{partial}</dd><dt>Incoming context blocks</dt><dd>{incoming.blocks.length}</dd></dl><small>Estimates cover assembled imported historical content; they are not measured native model input usage.</small><footer><button onClick={() => setReview(false)}>Continue editing</button><button className="primary" onClick={() => { setReview(false); setSaveDialog(true); }}>Save</button></footer></section></div>}
    {saveDialog && <div className="context-save-backdrop"><form className="context-save-dialog" onSubmit={save}><h3>Save modification draft</h3><p>This saves an independent browser-local plan only. Trimmed or repositioned history cannot be applied natively yet; use direct Send context for supported append-only delivery.</p><input autoFocus value={name} onChange={(event) => setName(event.target.value)} placeholder="Context name" /><div><button type="button" onClick={() => setSaveDialog(false)}>Cancel</button><button className="primary" type="submit">Save draft</button></div></form></div>}
  </section>;
}
