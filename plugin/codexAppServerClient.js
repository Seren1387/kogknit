// Minimal JSON-RPC client for the locally bundled Codex App Server. It never reads credentials.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

function exists(filePath) {
  try { return fs.statSync(filePath).isFile(); } catch { return false; }
}

/** Find an installed VS Code Codex bundle without pinning an extension version. */
export function findBundledCodexExecutable(options = {}) {
  const explicit = options.executable ?? process.env.KOGKNIT_CODEX_EXECUTABLE;
  if (explicit) {
    if (!exists(explicit)) throw new Error(`Configured Codex executable was not found: ${explicit}`);
    return path.resolve(explicit);
  }
  const extensionRoot = path.join(options.userHome ?? os.homedir(), ".vscode", "extensions");
  let entries = [];
  try { entries = fs.readdirSync(extensionRoot, { withFileTypes: true }); } catch { /* fall through */ }
  const candidates = entries
    .filter((entry) => entry.isDirectory() && entry.name.startsWith("openai.chatgpt-"))
    .map((entry) => path.join(extensionRoot, entry.name, "bin", process.platform === "win32" ? "windows-x86_64" : "", process.platform === "win32" ? "codex.exe" : "codex"))
    .filter(exists)
    .sort((left, right) => fs.statSync(right).mtimeMs - fs.statSync(left).mtimeMs);
  return candidates[0] ?? "codex";
}

export class CodexAppServerClient {
  constructor(options = {}) {
    this.executable = findBundledCodexExecutable(options);
    this.cwd = options.cwd;
    this.timeoutMs = options.timeoutMs ?? 120_000;
    this.experimentalApi = options.experimentalApi === true;
    // Tests can supply an isolated CODEX_HOME and a localhost-only provider without
    // changing the Windows user's normal Codex configuration.
    this.env = options.env;
    this.nextId = 1;
    this.pending = new Map();
    this.notifications = [];
  }

  async start() {
    this.process = spawn(this.executable, ["app-server"], {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: this.env ? { ...process.env, ...this.env } : process.env,
    });
    this.stderr = "";
    this.process.stderr.setEncoding("utf8");
    this.process.stderr.on("data", (chunk) => { this.stderr = `${this.stderr}${chunk}`.slice(-8_000); });
    this.reader = readline.createInterface({ input: this.process.stdout });
    this.reader.on("line", (line) => this.#handleLine(line));
    this.process.on("error", (error) => this.#failAll(error));
    this.process.on("exit", (code, signal) => this.#failAll(new Error(`App Server exited (${code ?? signal ?? "unknown"}). ${this.stderr}`)));
    await this.request("initialize", {
      clientInfo: { name: "kogknit", title: "Kogknit Context Experiment", version: "0.1.0" },
      ...(this.experimentalApi ? { capabilities: { experimentalApi: true } } : {}),
    });
    this.notify("initialized", {});
  }

  #handleLine(line) {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (Object.hasOwn(message, "id") && this.pending.has(String(message.id))) {
      const pending = this.pending.get(String(message.id));
      this.pending.delete(String(message.id));
      clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(`${message.error.code}: ${message.error.message}`));
      else pending.resolve(message.result);
      return;
    }
    if (Object.hasOwn(message, "id") && message.method) {
      this.notifyResponse(message.id, null, { code: -32601, message: "Kogknit does not implement server requests." });
      return;
    }
    if (message.method) this.notifications.push(message);
  }

  #failAll(error) {
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(error); }
    this.pending.clear();
  }

  #send(message) {
    if (!this.process?.stdin || this.process.stdin.destroyed) throw new Error("App Server stdin is unavailable.");
    this.process.stdin.write(`${JSON.stringify(message)}\n`);
  }

  notify(method, params) { this.#send({ method, params }); }
  notifyResponse(id, result, error) { this.#send(error ? { id, error } : { id, result }); }

  request(method, params, timeoutMs = this.timeoutMs) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(String(id)); reject(new Error(`${method} timed out after ${timeoutMs}ms.`)); }, timeoutMs);
      this.pending.set(String(id), { resolve, reject, timer });
      try { this.#send({ method, id, params }); } catch (error) { clearTimeout(timer); this.pending.delete(String(id)); reject(error); }
    });
  }

  async startPersistentThread(params = {}) { return this.request("thread/start", { ephemeral: false, ...params }); }
  async injectItems(threadId, items) { return this.request("thread/inject_items", { threadId, items }); }
  /** Give a zero-turn imported thread a useful native history title. */
  async setThreadName(threadId, name) { return this.request("thread/name/set", { threadId, name }); }
  async resumeThread(threadId) { return this.request("thread/resume", { threadId, excludeTurns: true }); }
  async materializeThread(threadId) {
    // Paginated zero-turn threads are lazily materialized by Codex. Requesting full history
    // forces the durable rollout needed by a later CLI/VS Code resume, without a model turn.
    return this.request("thread/resume", { threadId, excludeTurns: false });
  }
  async readThread(threadId) { return this.request("thread/read", { threadId }); }
  async listThreads() { return this.request("thread/list", {}); }
  async startTurn(threadId, text, params = {}) { return this.request("turn/start", { threadId, input: [{ type: "text", text }], ...params }); }

  async waitForNotification(method, predicate = () => true, timeoutMs = this.timeoutMs) {
    const existing = this.notifications.find((message) => message.method === method && predicate(message));
    if (existing) return existing;
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      const found = this.notifications.find((message) => message.method === method && predicate(message));
      if (found) return found;
    }
    throw new Error(`Timed out waiting for ${method}.`);
  }

  async close() {
    if (!this.process) return;
    this.reader?.close();
    this.process.stdin?.end();
    await new Promise((resolve) => {
      const timer = setTimeout(() => { this.process.kill(); resolve(); }, 5_000);
      this.process.once("exit", () => { clearTimeout(timer); resolve(); });
    });
    this.process = null;
  }
}
