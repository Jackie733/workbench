import {
  ArcElement,
  BarController,
  BarElement,
  CategoryScale,
  Chart,
  DoughnutController,
  Filler,
  Legend,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  Tooltip,
  type ChartConfiguration,
  type ChartType,
  type Plugin,
} from "chart.js";
import { useEffect, useRef } from "react";
import { useUiStore } from "../../stores/uiStore.ts";

Chart.register(
  LineController,
  BarController,
  DoughnutController,
  LineElement,
  BarElement,
  PointElement,
  ArcElement,
  CategoryScale,
  LinearScale,
  Filler,
  Tooltip,
  Legend,
);

export function resolveCssColor(color: string, fallback = "#3b82f6"): string {
  if (!color) return fallback;
  const trimmed = color.trim();
  if (typeof document !== "undefined" && trimmed.startsWith("var(")) {
    const inner = trimmed.slice(4, -1).split(",")[0]?.trim() ?? "";
    if (inner) {
      const val = getComputedStyle(document.documentElement).getPropertyValue(inner).trim();
      if (val) return val;
    }
    return fallback;
  }
  return trimmed;
}

function parseRgb(color: string): [number, number, number] | null {
  const hex = color.trim();
  if (hex.startsWith("#")) {
    const body = hex.slice(1);
    if (body.length === 3) {
      const r = parseInt(body[0]! + body[0]!, 16);
      const g = parseInt(body[1]! + body[1]!, 16);
      const b = parseInt(body[2]! + body[2]!, 16);
      if ([r, g, b].every((n) => Number.isFinite(n))) return [r, g, b];
    } else if (body.length === 6 || body.length === 8) {
      const r = parseInt(body.slice(0, 2), 16);
      const g = parseInt(body.slice(2, 4), 16);
      const b = parseInt(body.slice(4, 6), 16);
      if ([r, g, b].every((n) => Number.isFinite(n))) return [r, g, b];
    }
  }
  const m = /rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(hex);
  if (m) {
    return [Number(m[1]), Number(m[2]), Number(m[3])];
  }
  return null;
}

export function withAlpha(color: string, alpha: number, fallback = "#3b82f6"): string {
  const resolved = resolveCssColor(color, fallback);
  const rgb = parseRgb(resolved);
  if (!rgb) return resolved;
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

export function formatRoundedCount(n: number): string {
  return String(Math.round(n));
}

export function formatCompactCount(n: number): string {
  if (!Number.isFinite(n)) return "0";
  if (Math.abs(n) < 1000) return String(Math.round(n));
  if (Math.abs(n) < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function readChartPalette() {
  return {
    text: resolveCssColor("var(--text)", "#18181b"),
    muted: resolveCssColor("var(--muted)", "#71717a"),
    border: resolveCssColor("var(--border)", "#e4e4e7"),
    surface: resolveCssColor("var(--surface)", "#ffffff"),
    surface2: resolveCssColor("var(--surface-2)", "#f4f4f5"),
    accent: resolveCssColor("var(--accent)", "#2563eb"),
    warning: resolveCssColor("var(--warning)", "#d97706"),
    danger: resolveCssColor("var(--danger)", "#dc2626"),
    success: resolveCssColor("var(--success)", "#16a34a"),
  };
}

export function ChartCanvas<T extends ChartType>({
  buildConfig,
  height,
  width,
  ariaLabel,
}: {
  buildConfig: () => ChartConfiguration<T>;
  height: number;
  width?: number;
  ariaLabel: string;
}) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const chartRef = useRef<Chart<T> | null>(null);
  // A theme change invalidates the palette read by buildConfig.
  const theme = useUiStore((s) => s.theme);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) {
      const ctx = canvasRef.current?.getContext("2d");
      if (ctx) chartRef.current = new Chart(ctx, buildConfig());
      return;
    }

    // Each canvas keeps its chart type and local plugin IDs for its lifetime.
    const { data, options, plugins } = buildConfig();
    chart.data = data;
    chart.config.options = options;
    // Chart.js exposes a getter for the plugin array, not a setter. Refresh the
    // existing array so the next update picks up the overlay's new inputs.
    const localPlugins = chart.config.plugins;
    if (localPlugins && plugins) {
      localPlugins.length = 0;
      localPlugins.push(...plugins);
    }
    chart.update();
  }, [buildConfig, theme]);

  useEffect(() => {
    return () => {
      chartRef.current?.destroy();
      chartRef.current = null;
    };
  }, []);

  return (
    <div
      className="chart-canvas-box"
      style={width ? { width, height } : { height }}
    >
      <canvas ref={canvasRef} role="img" aria-label={ariaLabel} />
    </div>
  );
}
