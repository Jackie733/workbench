import { HarnessDiscovery, type HarnessProbe, type ProbeDependencies } from "./discovery.ts";
import type { HarnessId, HarnessInfo } from "./types.ts";

const CHECK_INTERVAL_MS = 15_000;
const REMOTE_CATALOG_TTL_MS = 30 * 60_000;

interface HarnessCatalogOptions {
  initialHarnesses?: HarnessInfo[];
  harnessProbe?: () => Promise<HarnessInfo[]>;
  discoveryDeps?: ProbeDependencies;
  isHarnessDisabled?: (id: HarnessId) => boolean;
  onChange: () => void;
}

interface ProbeFlight {
  identity: string;
  done: Promise<void>;
}

function needsRefresh(probe: HarnessProbe, now: number): boolean {
  const cached = probe.cached;
  if (!cached) return true;
  if (cached.retryAt !== undefined) return cached.retryAt <= now;
  // AGY enumeration can start a language server with high CPU/RSS. Reuse a valid
  // result until its execution identity changes or the user requests a refresh.
  return probe.id !== "agy" && cached.harness.detectedAt + REMOTE_CATALOG_TTL_MS <= now;
}

export class HarnessCatalog {
  private readonly discovery?: HarnessDiscovery;
  private items: HarnessInfo[];
  private controller = new AbortController();
  private readonly pending = new Map<HarnessId, ProbeFlight>();
  private manualRefresh?: Promise<HarnessInfo[]>;
  private timer?: ReturnType<typeof setInterval>;
  private started = false;

  constructor(private readonly options: HarnessCatalogOptions) {
    if (options.initialHarnesses !== undefined || options.harnessProbe) {
      this.items = options.initialHarnesses ?? [];
    } else {
      this.discovery = new HarnessDiscovery(options.discoveryDeps);
      this.items = this.discovery.observe().harnesses;
    }
  }

  snapshot(): HarnessInfo[] {
    return this.items;
  }

  async installedIds(): Promise<Set<HarnessId>> {
    if (this.discovery) return this.discovery.installedIds();
    const items = this.options.harnessProbe ? await this.refresh() : this.items;
    return new Set(items.filter((harness) => harness.installed).map((harness) => harness.id));
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.controller.signal.aborted) this.controller = new AbortController();
    if (this.discovery) {
      this.timer = setInterval(() => { void this.update(false, this.controller.signal); }, CHECK_INTERVAL_MS);
      this.timer.unref();
      void this.update(false, this.controller.signal);
    } else if (this.options.harnessProbe) {
      // The legacy fixture has no per-provider interface. Keep its initial state on failure.
      void this.refresh().catch(() => {});
    }
  }

  refresh(): Promise<HarnessInfo[]> {
    const { signal } = this.controller;
    if (signal.aborted) return Promise.resolve(this.items);
    return this.manualRefresh ??= Promise.resolve().then(async () => {
      if (signal.aborted) return this.items;
      if (this.discovery) {
        await this.update(true, signal);
      } else if (this.options.harnessProbe) {
        const items = await this.options.harnessProbe();
        if (!signal.aborted) this.publish(items);
      }
      return this.items;
    }).finally(() => {
      if (!signal.aborted) this.manualRefresh = undefined;
    });
  }

  /** Trigger a non-forced refresh (e.g. after re-enabling a previously disabled CLI). */
  checkNow(): void {
    if (!this.started || !this.discovery || this.controller.signal.aborted) return;
    void this.update(false, this.controller.signal);
  }

  stop(): void {
    this.started = false;
    clearInterval(this.timer);
    this.timer = undefined;
    this.controller.abort();
    this.pending.clear();
    this.manualRefresh = undefined;
  }

  private async update(force: boolean, signal: AbortSignal): Promise<void> {
    const discovery = this.discovery;
    if (!discovery || signal.aborted) return;
    const { harnesses, probes } = discovery.observe();
    this.publish(harnesses);
    const now = Date.now();
    const pending: Promise<void>[] = [];
    for (const probe of probes) {
      if (!force && this.options.isHarnessDisabled?.(probe.id)) continue;
      if (force || needsRefresh(probe, now)) pending.push(this.runProbe(probe, signal));
    }
    await Promise.all(pending);
  }

  private runProbe(probe: HarnessProbe, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    const flight = this.pending.get(probe.id);
    if (flight) {
      return flight.identity === probe.identity ? flight.done : flight.done.then(() => this.runProbe(probe, signal));
    }
    const done = Promise.resolve().then(async () => {
      const result = await probe.run(signal);
      if (result && !signal.aborted) {
        this.publish(this.items.map((harness) => harness.id === result.id ? result : harness));
      }
    }).finally(() => {
      if (this.pending.get(probe.id)?.done === done) this.pending.delete(probe.id);
    });
    this.pending.set(probe.id, { identity: probe.identity, done });
    return done;
  }

  private publish(items: HarnessInfo[]): void {
    if (items.length === this.items.length && items.every((item, i) => item === this.items[i])) return;
    this.items = items;
    this.options.onChange();
  }
}
