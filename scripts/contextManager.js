// Thin terminal interface for reusable context packages. Selection, editing,
// storage, and Codex delivery live in plugin/ so the website can reuse them.

import path from "node:path";
import { fileURLToPath } from "node:url";
import { importCodexSessions, selectConversationExchanges } from "../plugin/importers/codex/importCodexSessions.js";
import { selectContextBlocks } from "../plugin/context/contextSelection.js";
import { createFileContextBlock } from "../plugin/context/contextBlocks.js";
import { createContextPackage, defaultPackageDirectory, listContextPackages, loadContextPackage, saveContextPackage, updateContextPackage } from "../plugin/context/contextPackages.js";
import { addManualContext, cropContextBlock, editContextBlock, mergeContextPackages, moveContextBlock, removeContextBlock } from "../plugin/context/contextEdits.js";
import { injectCodexPackage } from "../plugin/codex/contextInjection.js";

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageDirectory = defaultPackageDirectory(workspace);
const args = process.argv.slice(2);

function option(name) { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : null; }
function has(name) { return args.includes(name); }
function required(value, description) { if (!value) throw new Error(`${description} is required.`); return value; }
function selectionFromOptions() {
  if (option("--first")) return { mode: "first", count: option("--first") };
  if (option("--latest")) return { mode: "latest", count: option("--latest") };
  if (option("--range")) { const [start, end] = option("--range").split("-"); return { mode: "range", start, end }; }
  return { mode: "all" };
}
async function sessions() { return (await importCodexSessions({ codexHome: option("--codex-home") ?? undefined, includeExperimental: !has("--exclude-experimental") })).sessions; }
async function session(threadId) { const result = (await sessions()).find((candidate) => candidate.externalThreadId === threadId); if (!result) throw new Error(`Codex conversation was not found: ${threadId}`); return result; }
function printPackage(contextPackage) {
  console.log(`${contextPackage.id}  ${contextPackage.title}`);
  console.log(`${contextPackage.blocks.length} blocks, estimated ${contextPackage.estimatedTokens} tokens`);
  for (const [index, block] of contextPackage.blocks.entries()) console.log(`${index + 1}. ${block.id}  ${block.type}  ${block.estimatedTokens} est. tokens  ${block.source.provider}`);
}
function help() {
  console.log(`Kogknit context workflow

  npm run context -- discover [--exclude-experimental] [--codex-home PATH]
  npm run context -- inspect THREAD [--first N|--latest N|--range START-END]
  npm run context -- package create --title TITLE --conversation THREAD [selection]
  npm run context -- package add-message PACKAGE --conversation THREAD --message MESSAGE_ID
  npm run context -- package add-file PACKAGE PATH
  npm run context -- package add-text PACKAGE TEXT
  npm run context -- package show PACKAGE | package list
  npm run context -- package edit PACKAGE BLOCK TEXT
  npm run context -- package crop PACKAGE BLOCK START END
  npm run context -- package remove PACKAGE BLOCK | package move PACKAGE BLOCK INDEX
  npm run context -- package merge --title TITLE PACKAGE_ID [PACKAGE_ID ...]
  npm run context -- inject new PACKAGE --confirm
  npm run context -- inject existing THREAD PACKAGE --confirm

Edits change only saved package copies. Injection never starts a model turn.`);
}
async function saveChanged(packageId, transform) { const result = await saveContextPackage(packageDirectory, transform(await loadContextPackage(packageDirectory, packageId))); printPackage(result.contextPackage); }

async function main() {
  const [area, command] = args;
  if (!area || has("--help")) return help();
  if (area === "discover") {
    const imported = await importCodexSessions({ codexHome: option("--codex-home") ?? undefined, includeExperimental: !has("--exclude-experimental") });
    for (const item of imported.sessions) console.log(`${item.externalThreadId}\t${item.isKogknitExperiment ? "experiment" : "conversation"}\t${item.title ?? "Untitled"}`);
    console.log(`${imported.sessions.length} shown; ${imported.statistics.experimentalSessions} experimental sessions identified.`); return;
  }
  if (area === "inspect") {
    const item = await session(required(command, "Thread ID")); const selected = selectConversationExchanges(item, selectionFromOptions());
    console.log(`${item.title ?? "Untitled"} — ${selected.exchanges.length}/${selected.total} exchanges`);
    for (const exchange of selected.exchanges) console.log(`#${exchange.index}: ${exchange.userRequest?.id ?? "no user ID"} | ${(exchange.userRequest?.text ?? "").slice(0, 140)}`);
    return;
  }
  if (area !== "package" && area !== "inject") return help();
  if (area === "package" && command === "list") { for (const item of await listContextPackages(packageDirectory)) console.log(`${item.id}\t${item.blockCount} blocks\t${item.estimatedTokens} est. tokens\t${item.title}`); return; }
  if (area === "package" && command === "show") return printPackage(await loadContextPackage(packageDirectory, required(args[2], "Package ID")));
  if (area === "package" && command === "create") {
    const source = await session(required(option("--conversation"), "--conversation")); const blocks = selectContextBlocks(source, { selection: selectionFromOptions() });
    const saved = await saveContextPackage(packageDirectory, createContextPackage({ title: required(option("--title"), "--title"), blocks })); printPackage(saved.contextPackage); return;
  }
  if (area === "package" && command === "add-message") {
    const target = required(args[2], "Package ID"); const source = await session(required(option("--conversation"), "--conversation")); const blocks = selectContextBlocks(source, { includeExchanges: false, messageIds: [required(option("--message"), "--message")] });
    if (!blocks.length) throw new Error("The requested message was not found or has no exportable text."); return saveChanged(target, (pkg) => updateContextPackage(pkg, { blocks: [...pkg.blocks, ...blocks] }));
  }
  if (area === "package" && command === "add-file") { const target = required(args[2], "Package ID"); const filePath = required(args[3], "File path"); const block = await createFileContextBlock(filePath); return saveChanged(target, (pkg) => updateContextPackage(pkg, { blocks: [...pkg.blocks, block] })); }
  if (area === "package" && command === "add-text") return saveChanged(required(args[2], "Package ID"), (pkg) => addManualContext(pkg, required(args[3], "Text")));
  if (area === "package" && command === "edit") return saveChanged(required(args[2], "Package ID"), (pkg) => editContextBlock(pkg, required(args[3], "Block ID"), required(args[4], "Replacement text")));
  if (area === "package" && command === "crop") return saveChanged(required(args[2], "Package ID"), (pkg) => cropContextBlock(pkg, required(args[3], "Block ID"), required(args[4], "Start"), required(args[5], "End")));
  if (area === "package" && command === "remove") return saveChanged(required(args[2], "Package ID"), (pkg) => removeContextBlock(pkg, required(args[3], "Block ID")));
  if (area === "package" && command === "move") return saveChanged(required(args[2], "Package ID"), (pkg) => moveContextBlock(pkg, required(args[3], "Block ID"), required(args[4], "Destination index")));
  if (area === "package" && command === "merge") { const title = required(option("--title"), "--title"); const ids = args.filter((value, index) => index > 1 && !value.startsWith("--") && value !== title); const saved = await saveContextPackage(packageDirectory, mergeContextPackages({ title, packages: await Promise.all(ids.map((id) => loadContextPackage(packageDirectory, id))) })); printPackage(saved.contextPackage); return; }
  if (area === "inject") {
    if (!has("--confirm")) throw new Error("Injection changes a Codex thread. Review the package and repeat with --confirm.");
    const mode = required(command, "Injection target (new or existing)"); const threadId = mode === "existing" ? required(args[2], "Thread ID") : null; const packageId = mode === "existing" ? required(args[3], "Package ID") : required(args[2], "Package ID");
    if (mode !== "new" && mode !== "existing") throw new Error("Injection target must be 'new' or 'existing'.");
    const result = await injectCodexPackage({ contextPackage: await loadContextPackage(packageDirectory, packageId), threadId, clientOptions: { cwd: workspace } });
    console.log(`Injected ${result.itemCount} independent blocks into ${result.threadId} (${result.created ? "new" : "existing"} thread).`); console.log("Fresh-process persistence verification succeeded. No model turn was started."); return;
  }
  help();
}
main().catch((error) => { console.error(`Context command failed: ${error.message}`); process.exitCode = 1; });
