import { useEffect, useState } from "react";
import { Trash2 } from "lucide-react";
import type { RunBillingMode } from "../../../core/types.ts";
import type { ModelPriceOverride } from "../../../hub/types.ts";
import { api } from "../../api.ts";
import { invalidateAllWorkbenchQueries, runBusy, useHubPricingQuery } from "../../queries.ts";
import { t } from "../../i18n.ts";
import { formatBytes } from "../../state.ts";
import { useUiStore } from "../../stores/uiStore.ts";
import { Icon } from "../Icon.tsx";
import { ModalShell } from "../Primitives.tsx";
import { AsyncButton } from "../ui/async-button.tsx";
import { Button } from "../ui/button.tsx";
import { DialogDescription, DialogFooter, DialogHeader, DialogPanel, DialogTitle } from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { SimpleSelect } from "../ui/select.tsx";

const STANDARD_QUOTA_POOLS = [
  "opencode-go",
  "openai-codex",
  "qoder-cn",
  "google-antigravity",
  "opencode-free",
  "anthropic",
  "openai",
];


export function ObservabilityPricingModal({ onClose }: { onClose: () => void }) {
  const language = useUiStore((s) => s.language);
  const busy = useUiStore((s) => s.busy);
  const showToastKey = useUiStore((s) => s.showToastKey);
  const { data } = useHubPricingQuery(true);

  const [retentionDays, setRetentionDays] = useState<number>(30);
  const [billingMap, setBillingMap] = useState<Record<string, RunBillingMode>>({});
  const [priceRows, setPriceRows] = useState<Array<{ key: string; spec: ModelPriceOverride }>>([]);
  const [initialized, setInitialized] = useState(false);

  useEffect(() => {
    if (!data || initialized) return;
    const obs = data.observability ?? {};
    setRetentionDays(obs.traceRetentionDays ?? 30);
    setBillingMap(obs.billingOverrides ? { ...obs.billingOverrides } : {});
    setPriceRows(
      obs.pricingOverrides
        ? Object.entries(obs.pricingOverrides).map(([key, spec]) => ({ key, spec: { ...spec } }))
        : [],
    );
    setInitialized(true);
  }, [data, initialized]);

  const pools = Array.from(new Set([...STANDARD_QUOTA_POOLS, ...Object.keys(billingMap)]));

  const handleSave = () => {
    const pricingOverrides: Record<string, ModelPriceOverride> = {};
    for (const row of priceRows) {
      const k = row.key.trim();
      if (!k) continue;
      pricingOverrides[k] = row.spec;
    }
    // 局部 loading 只跟随受 runBusy 互斥保护的请求；后续刷新与提示继续按原顺序异步执行。
    const request = runBusy(() =>
      api.updateHubPricing({
        traceRetentionDays: Math.max(1, Math.floor(retentionDays || 30)),
        billingOverrides: billingMap,
        pricingOverrides,
      }),
    );
    void request
      .then(async (ok) => {
        if (!ok) return;
        await invalidateAllWorkbenchQueries();
        showToastKey("pricing.saved");
        onClose();
      })
      .catch((err) => useUiStore.getState().showToastError(err));
    return request;
  };

  const handlePrune = () => {
    const request = runBusy(() => api.pruneHubRunTraces(Math.max(0, Math.floor(retentionDays || 30))));
    void request
      .then(async (out) => {
        if (!out) return;
        await invalidateAllWorkbenchQueries();
        showToastKey("pricing.prunedSummary", {
          deleted: out.deletedFiles,
          freed: formatBytes(out.freedBytes),
          projects: out.projectsPruned ?? 1,
        });
      })
      .catch((err) => useUiStore.getState().showToastError(err));
    return request;
  };

  return (
    <ModalShell onClose={onClose} wide hasExplicitTitle>
      <DialogHeader>
        <DialogTitle className="flex items-center gap-2">
          <span>{t(language, "pricing.title")}</span>
        </DialogTitle>
        <DialogDescription>{t(language, "pricing.hint")}</DialogDescription>
      </DialogHeader>

      <DialogPanel className="space-y-4">
        <div className="field">
          <Label className="field-label" htmlFor="obs-retention-days">
            {t(language, "pricing.retentionDays")}
          </Label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id="obs-retention-days"
              type="number"
              min={1}
              max={3650}
              size="sm"
              className="w-28"
              value={retentionDays}
              onChange={(e) => setRetentionDays(Number(e.target.value) || 30)}
            />
            <AsyncButton
              type="button"
              variant="outline"
              size="xs"
              data-testid="prune-traces-now-btn"
              disabled={busy}
              onAction={handlePrune}
            >
              {t(language, "pricing.pruneNow")}
            </AsyncButton>
          </div>
        </div>

        <div className="field">
          <div className="field-label">{t(language, "pricing.billingOverrides")}</div>
          <div className="pricing-grid">
            {pools.map((pool) => {
              const label = data?.quotaPoolLabels?.[pool] ?? pool;
              const currentVal = billingMap[pool] ?? "";
              return (
                <div key={pool} className="pricing-row">
                  <span className="xs">
                    <strong>{label}</strong> <code className="muted">{pool}</code>
                  </span>
                  <SimpleSelect
                    size="sm"
                    value={currentVal}
                    onValueChange={(next) => {
                      const val = next as RunBillingMode | "";
                      setBillingMap((prev) => {
                        const copy = { ...prev };
                        if (!val) delete copy[pool];
                        else copy[pool] = val;
                        return copy;
                      });
                    }}
                    options={[
                      { value: "", label: "Default" },
                      { value: "subscription", label: t(language, "insights.billing.subscription") },
                      { value: "api", label: t(language, "insights.billing.api") },
                      { value: "free", label: t(language, "insights.billing.free") },
                    ]}
                  />
                </div>
              );
            })}
          </div>
        </div>

        <div className="field">
          <div className="card-head" style={{ marginBottom: 6 }}>
            <span className="field-label" style={{ margin: 0 }}>{t(language, "pricing.pricingOverrides")}</span>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() =>
                setPriceRows((prev) => [
                  ...prev,
                  { key: "", spec: { input: 2.0, output: 8.0, cacheRead: 0.2, contextWindow: 200_000 } },
                ])
              }
            >
              {t(language, "pricing.addModelOverride")}
            </Button>
          </div>
          <div className="flex flex-col gap-1.5">
            {priceRows.map((row, idx) => (
              <div key={idx} className="pricing-override-row">
                <Input
                  type="text"
                  size="sm"
                  placeholder={t(language, "pricing.modelKeyPlaceholder")}
                  value={row.key}
                  onChange={(e) =>
                    setPriceRows((prev) => prev.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)))
                  }
                />
                <Input
                  type="number"
                  step="0.01"
                  size="sm"
                  title="Input $/1M"
                  value={row.spec.input}
                  onChange={(e) =>
                    setPriceRows((prev) =>
                      prev.map((r, i) => (i === idx ? { ...r, spec: { ...r.spec, input: Number(e.target.value) || 0 } } : r)),
                    )
                  }
                />
                <Input
                  type="number"
                  step="0.01"
                  size="sm"
                  title="Output $/1M"
                  value={row.spec.output}
                  onChange={(e) =>
                    setPriceRows((prev) =>
                      prev.map((r, i) => (i === idx ? { ...r, spec: { ...r.spec, output: Number(e.target.value) || 0 } } : r)),
                    )
                  }
                />
                <Input
                  type="number"
                  size="sm"
                  title="Context Window"
                  value={row.spec.contextWindow ?? 200_000}
                  onChange={(e) =>
                    setPriceRows((prev) =>
                      prev.map((r, i) =>
                        i === idx ? { ...r, spec: { ...r.spec, contextWindow: Number(e.target.value) || 200_000 } } : r,
                      ),
                    )
                  }
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Remove"
                  onClick={() => setPriceRows((prev) => prev.filter((_, i) => i !== idx))}
                >
                  <Icon icon={Trash2} size={14} />
                </Button>
              </div>
            ))}
          </div>
        </div>
      </DialogPanel>

      <DialogFooter>
        <Button variant="ghost" type="button" onClick={onClose}>
          {t(language, "common.cancel")}
        </Button>
        <AsyncButton
          variant="default"
          type="button"
          data-testid="save-pricing-btn"
          disabled={busy}
          onAction={handleSave}
        >
          {t(language, "pricing.save")}
        </AsyncButton>
      </DialogFooter>
    </ModalShell>
  );
}

