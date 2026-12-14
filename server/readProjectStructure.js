// Reads only filesystem names and hierarchy beneath one explicitly authorized project root.

import fs from "node:fs";
import path from "node:path";

const EXCLUDED_DIRECTORY_NAMES = new Set([
  ".cache", ".git", ".next", ".nuxt", ".parcel-cache", ".turbo", ".vite",
  "build", "coverage", "dist", "node_modules", "out", "tmp",
]);

const SENSITIVE_FILE_NAMES = new Set([
  ".npmrc", ".yarnrc", "credentials", "credentials.json", "id_ed25519", "id_rsa",
]);
const SENSITIVE_FILE_EXTENSIONS = new Set([".key", ".p12", ".pem", ".pfx"]);

/** Return true when a file name should not even be exposed as project metadata. */
function isSensitiveFileName(fileName) {
  const lowerName = fileName.toLowerCase();
  return lowerName === ".env" || lowerName.startsWith(".env.") ||
    SENSITIVE_FILE_NAMES.has(lowerName) || SENSITIVE_FILE_EXTENSIONS.has(path.extname(lowerName));
}

/** Ensure a resolved child remains inside the configured root, including on case-insensitive Windows. */
function isInsideRoot(candidatePath, rootPath) {
  const relativePath = path.relative(rootPath, candidatePath);
  return relativePath === "" || (!relativePath.startsWith("..") && !path.isAbsolute(relativePath));
}

/** Stable IDs use root-relative POSIX paths so React keys do not depend on Windows separators. */
function folderId(rootPath, folderPath) {
  const relativePath = path.relative(rootPath, folderPath).split(path.sep).join("/");
  return relativePath || ".";
}

/**
 * Recursively read directory names and direct file names without reading any file contents.
 * Symlinks, junctions, excluded directories, and sensitive file names are deliberately skipped.
 */
async function readFolder(folderPath, rootPath, realRootPath) {
  const entries = await fs.promises.readdir(folderPath, { withFileTypes: true });
  const files = [];
  const folders = [];
  let skippedEntries = 0;

  entries.sort((left, right) => left.name.localeCompare(right.name, undefined, { sensitivity: "base" }));
  for (const entry of entries) {
    const entryPath = path.join(folderPath, entry.name);
    let entryStat;
    try {
      entryStat = await fs.promises.lstat(entryPath);
    } catch {
      skippedEntries += 1;
      continue;
    }

    // lstat prevents traversal through symbolic links and Windows junction/reparse-point links.
    if (entryStat.isSymbolicLink()) {
      skippedEntries += 1;
      continue;
    }

    if (entryStat.isDirectory()) {
      if (EXCLUDED_DIRECTORY_NAMES.has(entry.name.toLowerCase())) {
        skippedEntries += 1;
        continue;
      }
      try {
        const realEntryPath = await fs.promises.realpath(entryPath);
        if (!isInsideRoot(realEntryPath, realRootPath)) {
          skippedEntries += 1;
          continue;
        }
      } catch {
        skippedEntries += 1;
        continue;
      }
      folders.push(await readFolder(entryPath, rootPath, realRootPath));
      continue;
    }

    if (entryStat.isFile() && !isSensitiveFileName(entry.name)) files.push({ name: entry.name });
    else skippedEntries += 1;
  }

  const recursiveFiles = files.length + folders.reduce((total, folder) => total + folder.counts.recursiveFiles, 0);
  const recursiveFolders = folders.length + folders.reduce((total, folder) => total + folder.counts.recursiveFolders, 0);

  return {
    id: folderId(rootPath, folderPath),
    name: path.basename(folderPath),
    relativePath: folderId(rootPath, folderPath),
    files,
    folders,
    counts: {
      directFiles: files.length,
      directFolders: folders.length,
      recursiveFiles,
      recursiveFolders,
      skippedEntries,
    },
  };
}

/** Read one approved root and return hierarchy plus clearly labelled direct/recursive totals. */
export async function readProjectStructure(projectRoot) {
  const absoluteRoot = path.resolve(projectRoot);
  const rootStat = await fs.promises.stat(absoluteRoot);
  if (!rootStat.isDirectory()) throw new Error(`Configured project root is not a directory: ${absoluteRoot}`);

  const realRootPath = await fs.promises.realpath(absoluteRoot);
  const rootFolder = await readFolder(absoluteRoot, absoluteRoot, realRootPath);
  return {
    project: {
      name: path.basename(absoluteRoot),
      rootPath: absoluteRoot,
      counts: { totalFiles: rootFolder.counts.recursiveFiles, totalSubfolders: rootFolder.counts.recursiveFolders },
    },
    countDefinitions: {
      direct: "Items immediately inside this folder.",
      recursive: "Items in this folder and every included descendant folder.",
    },
    exclusions: {
      directories: [...EXCLUDED_DIRECTORY_NAMES].sort(),
      sensitiveFiles: "Environment, credential, private-key, and package-auth files are omitted.",
      symbolicLinks: "Symbolic links and junctions are not followed.",
    },
    rootFolder,
  };
}

export default readProjectStructure;
