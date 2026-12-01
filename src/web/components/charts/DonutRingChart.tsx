import type { ChartConfiguration } from "chart.js";
import { useCallback, useMemo } from "react";
import { ChartCanvas, readChartPalette, resolveCssColor } from "./chartRuntime.tsx";

export interface DonutSegment {
  key: string;
  label: string;
  value: number;
  color: string;
  hint?: string;
}

export function DonutRingChart({
  segments,
  centerLabel,
  centerValue,
  size = 150,
  emptyText = "—",
}: {
  segments: DonutSegment[];
  centerLabel?: string;
  centerValue?: string;
  size?: number;
  emptyText?: string;
}) {
  const { nonZero, total } = useMemo(() => {
    const nonZero = segments.filter((s) => s.value > 0);
    const total = nonZero.reduce((acc, s) => acc + s.value, 0);
    return { nonZero, total };
  }, [segments]);

  const buildConfig = useCallback((): ChartConfiguration<"doughnut"> => {
    const pal = readChartPalette();
    return {
      type: "doughnut",
      data: {
        labels: nonZero.map((s) => s.label),
        datasets: [
          {
            data: nonZero.map((s) => s.value),
            backgroundColor: nonZero.map((s) => resolveCssColor(s.color, pal.accent)),
            borderColor: pal.surface,
            borderWidth: 2,
            hoverOffset: 5,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        cutout: "68%",
        animation: { duration: 240 },
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: pal.surface,
            titleColor: pal.text,
            bodyColor: pal.text,
            borderColor: pal.border,
            borderWidth: 1,
            padding: 9,
            cornerRadius: 8,
            callbacks: {
              label: (item) => {
                const seg = nonZero[item.dataIndex];
                if (!seg) return "";
                return ` ${seg.label}: ${seg.hint ?? `${Math.round((seg.value / total) * 100)}%`}`;
              },
            },
          },
        },
      },
    };
  }, [nonZero, total]);

  if (total <= 0) {
    return <div className="chart-empty muted xs">{emptyText}</div>;
  }

  return (
    <div className="donut-wrap">
      <div className="donut-canvas-wrap" style={{ width: size, height: size }}>
        <ChartCanvas
          width={size}
          height={size}
          ariaLabel="Donut distribution chart"
          buildConfig={buildConfig}
        />
        {(centerValue || centerLabel) && (
          <div className="donut-center-overlay">
            {centerValue && <div className="donut-center-val">{centerValue}</div>}
            {centerLabel && <div className="donut-center-lbl">{centerLabel}</div>}
          </div>
        )}
      </div>
      <div className="donut-legend">
        {nonZero.map((seg) => {
          const share = (seg.value / total) * 100;
          const pct = share < 1 ? "<1" : Number(share.toFixed(1));
          return (
            <div key={seg.key} className="donut-legend-row">
              <div className="donut-legend-top">
                <span className="donut-legend-left">
                  <span className="chart-swatch" style={{ background: seg.color }} />
                  <span className="donut-legend-name">{seg.label}</span>
                </span>
                <span className="donut-share-track" aria-hidden="true">
                  <span
                    className="donut-share-fill"
                    style={{ width: `${share}%`, background: seg.color }}
                  />
                </span>
                <span className="donut-share-pct">{pct}%</span>
              </div>
              <div className="donut-legend-meta muted xs">{seg.hint ?? `${pct}%`}</div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
