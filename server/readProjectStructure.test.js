// Verifies count definitions and the filesystem reader's security exclusions with a temporary tree.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readProjectStructure } from "./readProjectStructure.js";

test("readProjectStructure returns direct and recursive counts without sensitive/generated entries", async (context) => {
  const root = await fs.promises.mkdtemp(path.join(os.tmpdir(), "kogknit-project-reader-"));
  context.after(() => fs.promises.rm(root, { recursive: true, force: true }));

  await fs.promises.mkdir(path.join(root, "src", "components"), { recursive: true });
  await fs.promises.mkdir(path.join(root, "node_modules", "ignored"), { recursive: true });
  await fs.promises.writeFile(path.join(root, "package.json"), "{}", "utf8");
  await fs.promises.writeFile(path.join(root, ".env"), "SECRET=not-returned", "utf8");
  await fs.promises.writeFile(path.join(root, "src", "main.js"), "", "utf8");
  await fs.promises.writeFile(path.join(root, "src", "private.key"), "not-returned", "utf8");
  await fs.promises.writeFile(path.join(root, "src", "components", "Card.jsx"), "", "utf8");
  await fs.promises.writeFile(path.join(root, "node_modules", "ignored", "index.js"), "", "utf8");

  const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), "kogknit-outside-"));
  context.after(() => fs.promises.rm(outside, { recursive: true, force: true }));
  try {
    await fs.promises.symlink(outside, path.join(root, "outside-link"), "junction");
  } catch (error) {
    if (!["EPERM", "EACCES"].includes(error.code)) throw error;
  }

  const result = await readProjectStructure(root);
  assert.equal(result.project.counts.totalFiles, 3);
  assert.equal(result.project.counts.totalSubfolders, 2);
  assert.deepEqual(result.rootFolder.files.map((file) => file.name), ["package.json"]);
  assert.equal(result.rootFolder.counts.directFiles, 1);
  assert.equal(result.rootFolder.counts.directFolders, 1);
  assert.equal(result.rootFolder.folders[0].name, "src");
  assert.deepEqual(result.rootFolder.folders[0].files.map((file) => file.name), ["main.js"]);
  assert.equal(JSON.stringify(result).includes("SECRET"), false);
  assert.equal(JSON.stringify(result).includes("private.key"), false);
  assert.equal(JSON.stringify(result).includes("node_modules"), true); // It appears only in documented exclusions.
  assert.equal(result.rootFolder.folders.some((folder) => folder.name === "outside-link"), false);
});

test("readProjectStructure reports missing roots clearly", async () => {
  await assert.rejects(
    readProjectStructure(path.join(os.tmpdir(), "kogknit-missing-root-never-created")),
    /ENOENT|no such file/i,
  );
});
