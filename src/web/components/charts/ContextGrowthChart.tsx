import type { Chart, ChartConfiguration, Plugin } from "chart.js";
import { useCallback, useMemo } from "react";
import { ChartCanvas, formatCompactCount, readChartPalette, withAlpha } from "./chartRuntime.tsx";

export interface ContextTurnPoint {
  turnIndex: number;
  contextTokens: number;
  cacheReadTokens?: number;
  uncachedInputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  durationMs?: number;
  toolsSummary?: string;
}

const EMPTY_COMPACTIONS: [] = [];

export function ContextGrowthChart({
  turns,
  contextWindow,
  compactions = EMPTY_COMPACTIONS,
  height = 225,
  emptyText = "—",
  cacheLabel = "Cache Read",
  uncachedLabel = "Uncached Input",
}: {
  turns: ContextTurnPoint[];
  contextWindow?: number;
  compactions?: Array<{ turnIndex: number; mode: string; reclaimedTokens?: number }>;
  height?: number;
  emptyText?: string;
  cacheLabel?: string;
  uncachedLabel?: string;
}) {
  const hasCacheBreakdown = useMemo(() => turns.some((t) => (t.cacheReadTokens ?? 0) > 0), [turns]);

  const buildConfig = useCallback((): ChartConfiguration => {
    const maxTurnVal = Math.max(...turns.map((t) => t.contextTokens), 1);
    const capacity = contextWindow ?? 0;
    const yCeiling = capacity > 0 ? Math.max(capacity * 1.05, maxTurnVal * 1.08) : maxTurnVal * 1.15;
    const pal = readChartPalette();
    const warnLevel = capacity > 0 ? capacity * 0.8 : 0;
    const limitLevel = capacity > 0 ? capacity : 0;

    const overlayPlugin: Plugin = {
      id: "workbenchContextOverlay",
      afterDatasetsDraw(chart) {
        const { ctx, chartArea, scales } = chart;
        const yScale = scales.y;
        if (!chartArea || !yScale) return;

        ctx.save();
        const drawThresholdLine = (val: number, color: string, label: string, dash: number[]) => {
          if (val <= 0) return;
          const y = yScale.getPixelForValue(val);
          if (y < chartArea.top - 4 || y > chartArea.bottom + 4) return;
          ctx.beginPath();
          ctx.setLineDash(dash);
          ctx.strokeStyle = withAlpha(color, 0.72);
          ctx.lineWidth = 1.2;
          ctx.moveTo(chartArea.left, y);
          ctx.lineTo(chartArea.right, y);
          ctx.stroke();
          ctx.setLineDash([]);

          ctx.font = "600 10px sans-serif";
          const textW = ctx.measureText(label).width;
          const pillW = textW + 10;
          const pillH = 16;
          const pillX = chartArea.right - pillW - 4;
          const pillY = Math.max(chartArea.top + 2, y - pillH - 2);
          ctx.fillStyle = withAlpha(color, 0.14);
          ctx.beginPath();
          ctx.roundRect(pillX, pillY, pillW, pillH, 4);
          ctx.fill();
          ctx.fillStyle = color;
          ctx.textAlign = "left";
          ctx.textBaseline = "middle";
          ctx.fillText(label, pillX + 5, pillY + pillH / 2);
        };

        drawThresholdLine(warnLevel, pal.warning, "80%", [4, 4]);
        drawThresholdLine(limitLevel, pal.danger, "100%", [5, 3]);

        // Vertical compaction event markers
        const xScale = scales.x;
        if (xScale) {
          for (const c of compactions) {
            const idx = turns.findIndex((t) => t.turnIndex >= c.turnIndex);
            const safeIdx = idx >= 0 ? idx : turns.length - 1;
            const x = xScale.getPixelForValue(safeIdx);
            ctx.beginPath();
            ctx.setLineDash([3, 3]);
            ctx.strokeStyle = pal.warning;
            ctx.lineWidth = 1.5;
            ctx.moveTo(x, chartArea.top);
            ctx.lineTo(x, chartArea.bottom);
            ctx.stroke();
            ctx.setLineDash([]);

            const tag = c.reclaimedTokens
              ? `Compact -${formatCompactCount(c.reclaimedTokens)}`
              : "Compact";
            ctx.font = "600 10px sans-serif";
            const tw = ctx.measureText(tag).width + 10;
            const tx = Math.min(chartArea.right - tw - 2, Math.max(chartArea.left + 2, x - tw / 2));
            ctx.fillStyle = withAlpha(pal.warning, 0.18);
            ctx.beginPath();
            ctx.roundRect(tx, chartArea.top + 2, tw, 16, 4);
            ctx.fill();
            ctx.fillStyle = pal.warning;
            ctx.textAlign = "left";
            ctx.textBaseline = "middle";
            ctx.fillText(tag, tx + 5, chartArea.top + 10);
          }

          // Active hover vertical crosshair line
          const active = chart.tooltip?.getActiveElements?.() ?? [];
          if (active.length > 0 && active[0]?.element) {
            const ax = active[0].element.x;
            ctx.beginPath();
            ctx.setLineDash([2, 3]);
            ctx.strokeStyle = withAlpha(pal.muted, 0.65);
            ctx.lineWidth = 1;
            ctx.moveTo(ax, chartArea.top);
            ctx.lineTo(ax, chartArea.bottom);
            ctx.stroke();
            ctx.setLineDash([]);
          }
        }
        ctx.restore();
      },
    };

    const makeVerticalGradient = (baseColor: string, topAlpha: number, bottomAlpha: number) =>
      (ctx: { chart: Chart }) => {
        const { ctx: c, chartArea } = ctx.chart;
        if (!chartArea) return withAlpha(baseColor, topAlpha);
        const grad = c.createLinearGradient(0, chartArea.top, 0, chartArea.bottom);
        grad.addColorStop(0, withAlpha(baseColor, topAlpha));
        grad.addColorStop(1, withAlpha(baseColor, bottomAlpha));
        return grad;
      };

    const datasets: ChartConfiguration<"line">["data"]["datasets"] = hasCacheBreakdown
      ? [
          {
            label: cacheLabel,
            data: turns.map((t) => t.cacheReadTokens ?? 0),
            borderColor: "#10b981",
            backgroundColor: makeVerticalGradient("#10b981", 0.28, 0.02),
            borderWidth: 2,
            pointRadius: turns.length <= 24 ? 3 : 1.5,
            pointHoverRadius: 5,
            pointBackgroundColor: "#10b981",
            pointBorderColor: pal.surface,
            pointBorderWidth: 1.5,
            tension: 0.34,
            cubicInterpolationMode: "monotone",
            fill: "origin",
          },
          {
            label: uncachedLabel,
            data: turns.map((t) =>
              typeof t.uncachedInputTokens === "number"
                ? t.uncachedInputTokens
                : Math.max(0, t.contextTokens - (t.cacheReadTokens ?? 0)),
            ),
            borderColor: pal.accent,
            backgroundColor: makeVerticalGradient(pal.accent, 0.26, 0.03),
            borderWidth: 2.2,
            pointRadius: turns.length <= 24 ? 3.2 : 1.5,
            pointHoverRadius: 5.5,
            pointBackgroundColor: pal.accent,
            pointBorderColor: pal.surface,
            pointBorderWidth: 1.5,
            tension: 0.34,
            cubicInterpolationMode: "monotone",
            fill: "-1",
          },
        ]
      : [
          {
            label: "Context Tokens",
            data: turns.map((t) => t.contextTokens),
            borderColor: pal.accent,
            backgroundColor: makeVerticalGradient(pal.accent, 0.28, 0.02),
            borderWidth: 2.4,
            pointRadius: turns.length <= 24 ? 3.5 : 1.5,
            pointHoverRadius: 6,
            pointBackgroundColor: pal.accent,
            pointBorderColor: pal.surface,
            pointBorderWidth: 2,
            tension: 0.34,
            cubicInterpolationMode: "monotone",
            fill: "origin",
          },
        ];

    return {
      type: "line",
      plugins: [overlayPlugin],
      data: {
        labels: turns.map((t) => `#${t.turnIndex}`),
        datasets,
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 240 },
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: pal.surface,
            titleColor: pal.text,
            bodyColor: pal.text,
            footerColor: pal.muted,
            borderColor: pal.border,
            borderWidth: 1,
            padding: 11,
            cornerRadius: 8,
            callbacks: {
              title: (items) => {
                const idx = items[0]?.dataIndex ?? 0;
                const pt = turns[idx];
                if (!pt) return "";
                const pct = capacity > 0 ? ` (${Math.round((pt.contextTokens / capacity) * 100)}%)` : "";
                return `Turn #${pt.turnIndex} · ${formatCompactCount(pt.contextTokens)} tok${pct}`;
              },
              label: (item) => {
                const v = typeof item.parsed.y === "number" ? item.parsed.y : 0;
                return ` ${item.dataset.label}: ${formatCompactCount(v)} tok`;
              },
              afterBody: (items) => {
                const idx = items[0]?.dataIndex ?? 0;
                const pt = turns[idx];
                if (!pt) return [];
                const lines: string[] = [];
                if (idx > 0) {
                  const prev = turns[idx - 1]!;
                  const diff = pt.contextTokens - prev.contextTokens;
                  const sign = diff >= 0 ? "+" : "";
                  lines.push(`Delta: ${sign}${formatCompactCount(diff)} tok`);
                }
                if ((pt.cacheReadTokens ?? 0) > 0 && pt.contextTokens > 0) {
                  const hit = Math.round(((pt.cacheReadTokens ?? 0) / pt.contextTokens) * 100);
                  lines.push(`Cache hit: ${hit}%`);
                }
                if ((pt.outputTokens ?? 0) > 0) {
                  lines.push(`Output: ${formatCompactCount(pt.outputTokens ?? 0)} tok`);
                }
                if (pt.durationMs !== undefined) {
                  lines.push(`Duration: ${(pt.durationMs / 1000).toFixed(1)}s`);
                }
                if (pt.toolsSummary) {
                  lines.push(`Tools: ${pt.toolsSummary}`);
                }
                return lines;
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
              maxTicksLimit: 10,
            },
          },
          y: {
            stacked: hasCacheBreakdown,
            beginAtZero: true,
            suggestedMax: yCeiling,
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
  }, [turns, contextWindow, compactions, cacheLabel, uncachedLabel, hasCacheBreakdown]);

  if (turns.length === 0) {
    return <div className="chart-empty muted xs">{emptyText}</div>;
  }

  return (
    <div className="chart-wrap">
      <ChartCanvas
        height={height}
        ariaLabel="Context window evolution chart"
        buildConfig={buildConfig}
      />
      {hasCacheBreakdown && (
        <div className="chart-legend">
          <span className="chart-legend-item">
            <span className="chart-swatch" style={{ background: "#10b981" }} />
            {cacheLabel}
          </span>
          <span className="chart-legend-item">
            <span className="chart-swatch" style={{ background: "var(--accent)" }} />
            {uncachedLabel}
          </span>
        </div>
      )}
    </div>
  );
}
