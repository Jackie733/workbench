import { expect, test } from "bun:test";
import { createArchiveOperationId } from "../../src/web/lib/archive_operation_id.ts";

test("archive operation IDs remain secure UUIDs on LAN HTTP without randomUUID", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  const secureCrypto = globalThis.crypto;
  let calls = 0;
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: {
      getRandomValues(bytes: Uint8Array) {
        calls++;
        return secureCrypto.getRandomValues(bytes);
      },
    },
  });
  try {
    const first = createArchiveOperationId();
    const second = createArchiveOperationId();
    expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(second).not.toBe(first);
    expect(calls).toBe(2);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "crypto", descriptor);
    else Reflect.deleteProperty(globalThis, "crypto");
  }
});
