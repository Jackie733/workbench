import type { CSSProperties, ReactNode } from "react";

export function WorkbenchPanel({
  side,
  open,
  width,
  children,
}: {
  side: "left" | "right";
  open: boolean;
  width: number | null;
  children?: ReactNode;
}) {
  const id = side === "left" ? "wb-sidebar" : "wb-right-panel";
  return (
    <div
      id={id}
      data-testid={id}
      data-side={side}
      data-open={open}
      inert={!open}
      className="workbench-panel"
      style={width === null ? undefined : { "--workbench-panel-size": `${width}px` } as CSSProperties}
    >
      <aside className="workbench-panel-inner">{children}</aside>
    </div>
  );
}
