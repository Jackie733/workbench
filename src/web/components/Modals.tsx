import { Suspense, lazy } from "react";
import { useUiStore } from "../stores/uiStore.ts";

const ActiveModal = lazy(() =>
  import("./ActiveModals.tsx").then((m) => ({ default: m.ActiveModal })),
);

/** Outer gate avoids running 11 query/stream hooks and defers all modal code until a modal opens. */
export function Modals() {
  const m = useUiStore((s) => s.modal);
  if (!m) return null;
  return (
    <Suspense fallback={null}>
      <ActiveModal m={m} />
    </Suspense>
  );
}
