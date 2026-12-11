"use client";

import { Switch as SwitchPrimitive } from "@base-ui/react/switch";
import type React from "react";
import { cn } from "../../lib/utils.ts";

export function Switch({
  className,
  size = "default",
  ...props
}: SwitchPrimitive.Root.Props & {
  size?: "sm" | "default";
}): React.ReactElement {
  return (
    <SwitchPrimitive.Root
      className={cn(
        "group/switch relative inline-flex shrink-0 cursor-pointer items-center rounded-full border border-transparent bg-input p-0.5 shadow-xs/5 outline-none ring-ring transition-[background-color,box-shadow] focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:ring-offset-background data-checked:bg-primary data-disabled:cursor-not-allowed data-disabled:opacity-64 dark:bg-input/64 dark:data-checked:bg-primary",
        size === "sm" ? "h-4.5 w-8" : "h-5 w-9",
        className,
      )}
      data-size={size}
      data-slot="switch"
      {...props}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          "pointer-events-none block rounded-full bg-background shadow-sm ring-0 transition-transform duration-150 ease-out motion-reduce:transition-none",
          size === "sm"
            ? "size-3.5 translate-x-0 data-checked:translate-x-3.5"
            : "size-4 translate-x-0 data-checked:translate-x-4",
        )}
        data-slot="switch-thumb"
      />
    </SwitchPrimitive.Root>
  );
}

export { SwitchPrimitive };
