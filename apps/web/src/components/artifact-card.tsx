import { artifactLabel, shownArtifact, type ArtifactRef, type ToolExecution } from "@pios/protocol";
import { useOpenArtifact } from "../artifacts.ts";
import { basename } from "../format.ts";
import { ChevronRightIcon, FileIcon, ImageIcon, PageIcon } from "./icons.tsx";
import { ToolCard } from "./tool-card.tsx";

/** What an `artifact` call showed: one row, of the same height before and after it answers. */
export function ArtifactCard({ tool, cwd }: { tool: ToolExecution; cwd?: string }) {
  const artifact = shownArtifact(tool.result);
  if (artifact) {
    return (
      <div className="sub-card">
        <ArtifactRow artifact={artifact} />
      </div>
    );
  }
  // Refused, or read back without its details: what it said is all there is.
  if (tool.status !== "running") return <ToolCard tool={tool} cwd={cwd} />;
  const { title, path } = (tool.args ?? {}) as { title?: unknown; path?: unknown };
  const name = typeof title === "string" && title ? title : typeof path === "string" ? basename(path) : "";
  return (
    <div className="sub-card">
      <button type="button" className="sub-row" disabled>
        <span className="sub-icon">
          <FileIcon width={15} height={15} />
        </span>
        <span className="sub-text">
          <span className="line">{name || "Artifact"}</span>
          <span className="muted line">Getting it ready</span>
        </span>
      </button>
    </div>
  );
}

export function ArtifactRow({ artifact }: { artifact: ArtifactRef }) {
  const open = useOpenArtifact();
  const Icon = artifact.kind === "page" ? PageIcon : artifact.kind === "image" ? ImageIcon : FileIcon;
  return (
    <button type="button" className="sub-row artifact-row" onClick={() => open(artifact)}>
      <span className="sub-icon">
        <Icon width={15} height={15} />
      </span>
      <span className="sub-text">
        <span className="line">{artifact.title}</span>
        <span className="muted line">
          {artifactLabel(artifact)}
          {artifact.version > 1 ? ` · version ${artifact.version}` : ""}
        </span>
      </span>
      <ChevronRightIcon className="caret" width={14} height={14} />
    </button>
  );
}
