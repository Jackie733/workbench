import type { RefObject } from "react";
import { Sparkles } from "lucide-react";
import type { ModelTarget } from "../../../core/types.ts";
import type { HarnessInfo } from "../../../hub/types.ts";
import { Button } from "../ui/button.tsx";
import { Checkbox } from "../ui/checkbox.tsx";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogPrimitive,
  DialogTitle,
} from "../ui/dialog.tsx";
import { Input } from "../ui/input.tsx";
import { Label } from "../ui/label.tsx";
import { Textarea } from "../ui/textarea.tsx";
import { ModelTargetSettings } from "./ReviewerModelSettings.tsx";

export function DeliveryDialog({
  mode,
  hasPr,
  triggerRef,
  subject,
  body,
  prBody,
  releaseAfterPr,
  summarizerTarget,
  harnesses,
  busyAction,
  suggesting,
  suggestDone,
  onClose,
  onSubjectChange,
  onBodyChange,
  onPrBodyChange,
  onReleaseAfterPrChange,
  onSummarizerChange,
  onGenerate,
  onSubmit,
}: {
  mode: "merge" | "pr" | null;
  hasPr: boolean;
  triggerRef: RefObject<HTMLButtonElement | null>;
  subject: string;
  body: string;
  prBody: string;
  releaseAfterPr: boolean;
  summarizerTarget: ModelTarget | null;
  harnesses: HarnessInfo[];
  busyAction: string | null;
  suggesting: boolean;
  suggestDone: boolean;
  onClose: () => void;
  onSubjectChange: (value: string) => void;
  onBodyChange: (value: string) => void;
  onPrBodyChange: (value: string) => void;
  onReleaseAfterPrChange: (value: boolean) => void;
  onSummarizerChange: (target: ModelTarget) => void;
  onGenerate: () => void;
  onSubmit: () => void;
}) {
  return (
    <Dialog open={mode !== null} onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogPopup finalFocus={triggerRef}>
        <DialogHeader>
          <DialogTitle>{mode === "merge" ? "合入主干" : hasPr ? "更新 PR" : "创建 PR"}</DialogTitle>
          <DialogDescription>
            {mode === "merge"
              ? "Squash 合入后将自动清理 Worktree。可手动基于最终 Diff 生成提交文本。"
              : "提交信息、PR 标题与 PR 正文相互分离。可手动基于最终 Diff 生成提交文本。"}
          </DialogDescription>
        </DialogHeader>
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            if (busyAction === null && !suggesting) onSubmit();
          }}
        >
          <DialogPanel className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="wb-delivery-message">标题</Label>
              <Input
                id="wb-delivery-message"
                data-testid="delivery-subject-input"
                value={subject}
                onChange={(event) => onSubjectChange(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="wb-delivery-body">提交信息正文</Label>
              <Textarea
                id="wb-delivery-body"
                data-testid="delivery-body-input"
                rows={4}
                value={body}
                onChange={(event) => onBodyChange(event.target.value)}
              />
            </div>
            {mode === "pr" && (
              <div className="space-y-1.5">
                <Label htmlFor="wb-delivery-pr-body">PR 正文</Label>
                <Textarea
                  id="wb-delivery-pr-body"
                  data-testid="delivery-pr-body-input"
                  rows={6}
                  value={prBody}
                  onChange={(event) => onPrBodyChange(event.target.value)}
                />
              </div>
            )}
            <div className="space-y-1.5">
              <Label>交付总结模型</Label>
              {summarizerTarget ? (
                <ModelTargetSettings
                  value={summarizerTarget}
                  harnesses={harnesses}
                  onChange={onSummarizerChange}
                  selectTestId="delivery-summarizer-select"
                  effortTestId="delivery-summarizer-effort"
                  ariaLabel="交付总结模型"
                  effortTitle="交付总结模型思考深度"
                  disabled={suggesting}
                />
              ) : (
                <p className="text-xs text-muted-foreground">正在加载模型列表…</p>
              )}
            </div>
            {mode === "pr" && (
              <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <Checkbox checked={releaseAfterPr} onCheckedChange={(value) => onReleaseAfterPrChange(Boolean(value))} />
                <span>推送创建 PR 后立即释放本地 Worktree 磁盘空间</span>
              </label>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              disabled={!summarizerTarget || busyAction !== null}
              loading={suggesting}
              data-testid="delivery-generate-btn"
              onClick={onGenerate}
            >
              <Sparkles className="size-3.5" />
              <span>{suggestDone ? "重新生成" : "生成提交文本"}</span>
            </Button>
            <DialogPrimitive.Close render={<Button variant="ghost" />}>取消</DialogPrimitive.Close>
            <Button
              type="submit"
              disabled={busyAction !== null || suggesting}
              loading={busyAction === "merge" || busyAction === "pr"}
              data-testid="deliver-confirm-btn"
            >
              {mode === "merge" ? "确认合入主干" : "确认推送并创建 PR"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
