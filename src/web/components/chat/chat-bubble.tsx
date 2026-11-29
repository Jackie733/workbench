"use client";

import { mergeProps } from "@base-ui/react/merge-props";
import { useRender } from "@base-ui/react/use-render";
import type { ReactElement } from "react";
import { cn } from "../../lib/utils.ts";

export type ChatBubbleProps = useRender.ComponentProps<"div"> & {
  align?: "start" | "end";
  variant?: "default" | "muted" | "card" | "plain";
  grouped?: boolean;
};

export function ChatBubble({
  align = "start",
  variant = "default",
  grouped = false,
  className,
  render,
  ...props
}: ChatBubbleProps): ReactElement {
  const defaultProps = {
    "data-slot": "chat-bubble",
    "data-align": align,
    "data-variant": variant,
    "data-grouped": grouped || undefined,
    className: cn(
      variant === "plain"
        ? "relative flex min-w-0 flex-col gap-2 py-0.5 text-foreground"
        : "relative flex min-w-0 flex-col gap-2 rounded-xl px-3 py-2 text-foreground",
      variant === "default"
        ? "bg-muted/80 border border-border/70"
        : variant === "card"
          ? "bg-card border border-border"
          : variant === "plain"
            ? ""
            : "bg-muted/70",
      variant !== "plain" && !grouped && (align === "end" ? "rounded-se-sm" : "rounded-ss-sm"),
      className,
    ),
  };

  return useRender({
    defaultTagName: "div",
    render,
    props: mergeProps<"div">(defaultProps, props),
  });
}
