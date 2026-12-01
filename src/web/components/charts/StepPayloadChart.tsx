import type { ChartConfiguration } from "chart.js";
import { useCallback, useMemo } from "react";
import { ChartCanvas, formatCompactCount, readChartPalette, resolveCssColor, withAlpha } from "./chartRuntime.tsx";

export interface StepPayloadPoint {
  stepIndex: number;
  label: string;
  tokens: number;
  bytes: number;
  linesCount: number;
  category: string;
  categoryLabel: string;
  color: string;
  summary: string;
}

export function StepPayloadChart({
  steps,
  height = 215,
  emptyText = "—",
  onSelectStep,
}: {
  steps: StepPayloadPoint[];
  height?: number;
  emptyText?: string;
  onSelectStep?: (step: StepPayloadPoint) => void;
}) {
  const catLegend = useMemo(() => {
    const legend = new Map<string, { label: string; color: string }>();
    for (const s of steps) {
      if (!legend.has(s.category)) {
        legend.set(s.category, { label: s.categoryLabel, color: s.color });
      }
    }
    return Array.from(legend.entries());
  }, [steps]);

  const buildConfig = useCallback((): ChartConfiguration => {
    const pal = readChartPalette();
    return {
      type: "bar",
      data: {
        labels: steps.map((s) => s.label),
        datasets: [
          {
            label: "Estimated Tokens",
            data: steps.map((s) => s.tokens),
            backgroundColor: steps.map((s) => withAlpha(s.color, 0.82, pal.accent)),
            hoverBackgroundColor: steps.map((s) => resolveCssColor(s.color, pal.accent)),
            borderRadius: 4,
            borderSkipped: false,
            maxBarThickness: 26,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 220 },
        interaction: { mode: "index", intersect: false },
        onClick: onSelectStep
          ? (_event, elements) => {
              const index = elements[0]?.index;
              const hit = typeof index === "number" ? steps[index] : undefined;
              if (hit) onSelectStep(hit);
            }
          : undefined,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: pal.surface,
            titleColor: pal.text,
            bodyColor: pal.text,
            footerColor: pal.muted,
            borderColor: pal.border,
            borderWidth: 1,
            padding: 10,
            cornerRadius: 8,
            callbacks: {
              title: (items) => {
                const idx = items[0]?.dataIndex ?? 0;
                const st = steps[idx];
                return st ? `Step #${st.stepIndex} · ${st.categoryLabel}` : "";
              },
              label: (item) => {
                const idx = item.dataIndex;
                const st = steps[idx];
                if (!st) return "";
                const kb = st.bytes >= 1024 ? `${(st.bytes / 1024).toFixed(1)} KB` : `${st.bytes} B`;
                return ` ~${formatCompactCount(st.tokens)} tok (${kb}, ${st.linesCount} lines)`;
              },
              afterBody: (items) => {
                const idx = items[0]?.dataIndex ?? 0;
                const st = steps[idx];
                return st?.summary ? [st.summary.slice(0, 96)] : [];
              },
            },
          },
        },
        scales: {
          x: {
            grid: { display: false },
            border: { color: pal.border },
            ticks: {
              color: pal.muted,
              font: { size: 11 },
              maxRotation: 0,
              autoSkip: true,
              maxTicksLimit: 14,
            },
          },
          y: {
            beginAtZero: true,
            border: { display: false },
            grid: { color: withAlpha(pal.border, 0.5) },
            ticks: {
              color: pal.muted,
              font: { size: 11 },
              maxTicksLimit: 5,
              callback: (v) => formatCompactCount(Number(v)),
            },
          },
        },
      },
    };
  }, [steps, onSelectStep]);

  if (steps.length === 0) {
    return <div className="chart-empty muted xs">{emptyText}</div>;
  }

  return (
    <div className="chart-wrap">
      <ChartCanvas
        height={height}
        ariaLabel="Per-step captured payload chart"
        buildConfig={buildConfig}
      />
      {catLegend.length > 0 && (
        <div className="chart-legend">
          {catLegend.map(([key, meta]) => (
            <span key={key} className="chart-legend-item">
              <span className="chart-swatch" style={{ background: meta.color }} />
              {meta.label}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
