// Opens a persisted injected thread in the same bundled Codex CLI used by the injector.
// This avoids depending on a globally installed `codex` command.

import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { findBundledCodexExecutable } from "../plugin/codexAppServerClient.js";

const workspace = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const threadId = process.argv[2];

if (!threadId || threadId === "--help") {
  console.log("Usage: npm run context:resume -- <thread-id>");
  process.exitCode = threadId ? 0 : 1;
} else {
  const executable = findBundledCodexExecutable();
  const child = spawn(executable, ["--no-daemon", "resume", threadId, "-C", workspace], {
    cwd: workspace, stdio: "inherit", windowsHide: false,
  });
  child.on("error", (error) => { console.error(`Unable to start bundled Codex: ${error.message}`); process.exitCode = 1; });
  child.on("exit", (code) => { process.exitCode = code ?? 1; });
}
