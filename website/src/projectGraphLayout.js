// Pure graph conversion/layout logic is separated so initial non-overlap can be tested without a browser.

import ELK from "elkjs/lib/elk.bundled.js";

const elk = new ELK();
export const FOLDER_NODE_WIDTH = 310;
export const FOLDER_NODE_HEIGHT = 230;

/** Flatten only expanded branches; collapsed descendants remain in source data, not discarded. */
function collectVisibleFolders(rootFolder, collapsedFolders) {
  const folders = [];
  const edges = [];
  function visit(folder, parentId = null) {
    folders.push(folder);
    if (parentId) edges.push({ id: `${parentId}->${folder.id}`, source: parentId, target: folder.id, type: "smoothstep" });
    if (collapsedFolders.has(folder.id)) return;
    for (const child of folder.folders) visit(child, folder.id);
  }
  visit(rootFolder);
  return { folders, edges };
}

/** Ask ELK for deterministic layered positions using each card's known fixed dimensions. */
export async function buildProjectGraphLayout(rootFolder, collapsedFolders, onToggle = () => {}) {
  const visible = collectVisibleFolders(rootFolder, collapsedFolders);
  const graph = await elk.layout({
    id: "project-structure",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "DOWN",
      "elk.spacing.nodeNode": "42",
      "elk.layered.spacing.nodeNodeBetweenLayers": "84",
      "elk.padding": "[top=30,left=30,bottom=30,right=30]",
    },
    children: visible.folders.map((folder) => ({ id: folder.id, width: FOLDER_NODE_WIDTH, height: FOLDER_NODE_HEIGHT })),
    edges: visible.edges.map((edge) => ({ id: edge.id, sources: [edge.source], targets: [edge.target] })),
  });
  const positions = new Map(graph.children.map((node) => [node.id, { x: node.x ?? 0, y: node.y ?? 0 }]));
  return {
    nodes: visible.folders.map((folder) => ({
      id: folder.id,
      type: "folder",
      position: positions.get(folder.id),
      data: { folder, collapsed: collapsedFolders.has(folder.id), isRoot: folder.id === ".", onToggle },
    })),
    edges: visible.edges.map((edge) => ({ ...edge, className: "folder-edge" })),
  };
}
