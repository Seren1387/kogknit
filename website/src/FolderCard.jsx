// Custom React Flow node presenting one folder and only the files directly inside it.

import { Handle, Position } from "@xyflow/react";

export default function FolderCard({ data }) {
  const folder = data.folder;
  const hasChildren = folder.folders.length > 0;

  return (
    <article className={`folder-card ${data.isRoot ? "root-folder" : ""}`}>
      <Handle type="target" position={Position.Top} className="folder-handle" />
      <header className="folder-card-header">
        <span className="folder-icon" aria-hidden="true"><span /></span>
        <div className="folder-heading">
          <strong title={folder.name}>{folder.name}</strong>
          <span>{folder.relativePath === "." ? "Project root" : folder.relativePath}</span>
        </div>
        {hasChildren && (
          <button
            className="collapse-button nodrag"
            type="button"
            onClick={() => data.onToggle(folder.id)}
            aria-label={`${data.collapsed ? "Expand" : "Collapse"} ${folder.name}`}
          >
            {data.collapsed ? "+" : "−"}
          </button>
        )}
      </header>

      <div className="folder-counts">
        <span><b>{folder.counts.directFiles}</b> direct files</span>
        <span><b>{folder.counts.directFolders}</b> direct folders</span>
      </div>

      {data.isRoot && (
        <div className="root-totals">
          <span>{folder.counts.recursiveFiles} total files</span>
          <span>{folder.counts.recursiveFolders} total subfolders</span>
        </div>
      )}

      <div className="file-list" aria-label={`Files directly inside ${folder.name}`}>
        {folder.files.length === 0 ? (
          <span className="empty-files">No direct files</span>
        ) : folder.files.map((file) => (
          <span className="file-name" key={file.name} title={file.name}>
            <i aria-hidden="true" />
            {file.name}
          </span>
        ))}
      </div>
      <Handle type="source" position={Position.Bottom} className="folder-handle" />
    </article>
  );
}
