/** randomUUID is secure-context-only; getRandomValues also works on trusted LAN HTTP. */
export function createManagementOperationId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  let id = "";
  for (let index = 0; index < bytes.length; index++) {
    if (index === 4 || index === 6 || index === 8 || index === 10) id += "-";
    id += bytes[index]!.toString(16).padStart(2, "0");
  }
  return id;
}
