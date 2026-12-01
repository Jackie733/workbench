const SECTION_PALETTE = [
  "var(--accent)",
  "var(--success)",
  "var(--warning)",
  "#8b5cf6",
  "#06b6d4",
  "#ec4899",
  "#84cc16",
  "#f97316",
];

export function CompositionBar({
  sections,
  totalBytes,
  budgetBytes,
}: {
  sections: Array<{ key: string; label: string; rawBytes: number; finalBytes: number; estTokens: number; truncated: boolean }>;
  totalBytes: number;
  budgetBytes: number;
}) {
  const denom = Math.max(1, totalBytes || sections.reduce((acc, s) => acc + s.finalBytes, 0));
  return (
    <div className="composition-wrap">
      <div className="composition-bar" role="img" aria-label="Handoff section budget">
        {sections.map((sec, idx) => {
          const pct = (sec.finalBytes / denom) * 100;
          return (
            <div
              key={sec.key}
              className="composition-seg"
              style={{
                width: `${pct}%`,
                background: SECTION_PALETTE[idx % SECTION_PALETTE.length],
              }}
              title={`${sec.label}: ${sec.finalBytes}B (~${sec.estTokens} tok)${sec.truncated ? " [trimmed]" : ""}`}
            />
          );
        })}
      </div>
      <div className="composition-meta muted xs">
        <span>{totalBytes.toLocaleString()} / {budgetBytes.toLocaleString()} B</span>
        <span>{Math.round((totalBytes / Math.max(1, budgetBytes)) * 100)}%</span>
      </div>
    </div>
  );
}
