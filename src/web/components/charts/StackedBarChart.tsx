import type { ChartConfiguration } from "chart.js";
import { useCallback, useMemo } from "react";
import { ChartCanvas, formatRoundedCount, readChartPalette, resolveCssColor, withAlpha } from "./chartRuntime.tsx";

export interface StackedBarSegment {
  key: string;
  label: string;
  value: number | null;
  color: string;
}

export interface StackedBarDatum {
  key: string;
  label: string;
  segments: StackedBarSegment[];
  tooltip?: string;
}

export function StackedBarChart({
  data,
  height = 195,
  formatValue = formatRoundedCount,
  emptyText = "—",
}: {
  data: StackedBarDatum[];
  height?: number;
  formatValue?: (v: number) => string;
  emptyText?: string;
}) {
  const seriesKeys = useMemo(() => {
    const seriesMeta = new Map<string, { label: string; color: string }>();
    for (const d of data) {
      for (const s of d.segments) {
        if (!seriesMeta.has(s.key)) seriesMeta.set(s.key, { label: s.label, color: s.color });
      }
    }
    return Array.from(seriesMeta.entries());
  }, [data]);

  const buildConfig = useCallback((): ChartConfiguration => {
    const pal = readChartPalette();
    return {
      type: "bar",
      data: {
        labels: data.map((d) => d.label),
        datasets: seriesKeys.map(([key, meta], idx) => {
          const resolvedColor = resolveCssColor(meta.color, pal.accent);
          return {
            label: meta.label,
            data: data.map((d) => {
              const segment = d.segments.find((s) => s.key === key);
              return segment ? segment.value : 0;
            }),
            backgroundColor: withAlpha(resolvedColor, 0.86, pal.accent),
            hoverBackgroundColor: resolvedColor,
            borderRadius: idx === seriesKeys.length - 1 ? 4 : 1,
            borderSkipped: false,
            maxBarThickness: 28,
          };
        }),
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        animation: { duration: 220 },
        interaction: { mode: "index", intersect: false },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: pal.surface,
            titleColor: pal.text,
            bodyColor: pal.text,
            borderColor: pal.border,
            borderWidth: 1,
            padding: 10,
            cornerRadius: 8,
            callbacks: {
              label: (item) => {
                const val = typeof item.parsed.y === "number" ? item.parsed.y : 0;
                if (val <= 0) return "";
                return ` ${item.dataset.label}: ${formatValue(val)}`;
              },
              footer: (items) => {
                const firstIdx = items[0]?.dataIndex;
                if (typeof firstIdx === "number" && data[firstIdx]?.tooltip) {
                  return data[firstIdx]!.tooltip!;
                }
                const total = items.reduce((acc, it) => acc + (it.parsed.y ?? 0), 0);
                return `Total: ${formatValue(total)}`;
              },
            },
          },
        },
        scales: {
          x: {
            stacked: true,
            grid: { display: false },
            border: { color: pal.border },
            ticks: {
              color: pal.muted,
              font: { size: 11 },
              maxRotation: 0,
              autoSkip: true,
              maxTicksLimit: 12,
            },
          },
          y: {
            stacked: true,
            beginAtZero: true,
            border: { display: false },
            grid: { color: withAlpha(pal.border, 0.55) },
            ticks: {
              color: pal.muted,
              font: { size: 11 },
              maxTicksLimit: 5,
              callback: (v) => formatValue(Number(v)),
            },
          },
        },
      },
    };
  }, [data, formatValue, seriesKeys]);

  if (data.length === 0) {
    return <div className="chart-empty muted xs">{emptyText}</div>;
  }

  return (
    <div className="chart-wrap">
      <ChartCanvas
        height={height}
        ariaLabel="Stacked bar chart"
        buildConfig={buildConfig}
      />
      {seriesKeys.length > 0 && (
        <div className="chart-legend">
          {seriesKeys.map(([key, meta]) => (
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
