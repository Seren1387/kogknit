// Confirms the exact layout helper used by React Flow does not place initial folder cards on top of each other.

import assert from "node:assert/strict";
import test from "node:test";
import { buildProjectGraphLayout, FOLDER_NODE_HEIGHT, FOLDER_NODE_WIDTH } from "./projectGraphLayout.js";

function folder(id, children = []) {
  return { id, name: id, relativePath: id, files: [], folders: children,
    counts: { directFiles: 0, directFolders: children.length, recursiveFiles: 0, recursiveFolders: children.length } };
}

test("ELK project layout gives every visible card a distinct rectangle", async () => {
  const root = folder(".", [folder("server", [folder("server/nested")]), folder("website"), folder("plugin")]);
  const layout = await buildProjectGraphLayout(root, new Set());
  assert.equal(layout.nodes.length, 5);
  assert.equal(layout.edges.length, 4);

  for (let leftIndex = 0; leftIndex < layout.nodes.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < layout.nodes.length; rightIndex += 1) {
      const left = layout.nodes[leftIndex].position;
      const right = layout.nodes[rightIndex].position;
      const overlaps = left.x < right.x + FOLDER_NODE_WIDTH && left.x + FOLDER_NODE_WIDTH > right.x &&
        left.y < right.y + FOLDER_NODE_HEIGHT && left.y + FOLDER_NODE_HEIGHT > right.y;
      assert.equal(overlaps, false, `${layout.nodes[leftIndex].id} overlaps ${layout.nodes[rightIndex].id}`);
    }
  }
});

test("collapsed branches are excluded from the visible layout without changing source data", async () => {
  const child = folder("server", [folder("server/nested")]);
  const root = folder(".", [child]);
  const layout = await buildProjectGraphLayout(root, new Set(["server"]));
  assert.deepEqual(layout.nodes.map((node) => node.id), [".", "server"]);
  assert.equal(child.folders.length, 1);
});
