import { sanitizeOutput } from "../../core/validate.ts";
import { stripCliNoise, type AdapterLineResult, type HarnessStreamAdapter } from "./shared.ts";

export class PlainTextStreamAdapter implements HarnessStreamAdapter {
  feedLine(rawLine: string): AdapterLineResult {
    const cleaned = stripCliNoise(rawLine);
    if (!cleaned.trim()) {
      return { events: [], displayText: "", replyText: null };
    }
    return {
      events: [{ type: "raw.line", stream: "stdout", text: sanitizeOutput(cleaned, 8192).text }],
      displayText: `${cleaned}\n`,
      replyText: cleaned,
    };
  }
  flush(): AdapterLineResult | null {
    return null;
  }
}
