// Converts the server's filesystem tree into non-overlapping ELK-positioned React Flow nodes.

import { useEffect, useState } from "react";
import { Background, Controls, MiniMap, ReactFlow, useEdgesState, useNodesState } from "@xyflow/react";
import FolderCard from "./FolderCard.jsx";
import { buildProjectGraphLayout } from "./projectGraphLayout.js";

const nodeTypes = { folder: FolderCard };

export default function ProjectGraph({ projectData }) {
  const [collapsedFolders, setCollapsedFolders] = useState(() => new Set());
  const [flowInstance, setFlowInstance] = useState(null);
  const [nodes, setNodes, onNodesChange] = useNodesState([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState([]);

  function toggleFolder(folderId) {
    setCollapsedFolders((current) => {
      const next = new Set(current);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }

  useEffect(() => {
    let cancelled = false;
    buildProjectGraphLayout(projectData.rootFolder, collapsedFolders, toggleFolder).then((layout) => {
      if (cancelled) return;
      setNodes(layout.nodes);
      setEdges(layout.edges);
      // ELK resolves after the first render, so refit once the real positions enter React Flow.
      requestAnimationFrame(() => flowInstance?.fitView({ padding: 0.18, maxZoom: 1, duration: 250 }));
    });
    return () => { cancelled = true; };
  }, [projectData, collapsedFolders, flowInstance, setEdges, setNodes]);

  return (
    <div className="graph-frame">
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onInit={setFlowInstance}
        fitView
        fitViewOptions={{ padding: 0.18, maxZoom: 1 }}
        minZoom={0.2}
        maxZoom={1.6}
        nodesConnectable={false}
        attributionPosition="bottom-left"
      >
        <Background color="#c9d0cc" gap={22} size={1} />
        <MiniMap pannable zoomable nodeColor={(node) => node.id === "." ? "#e36f45" : "#173b3f"} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );
}
