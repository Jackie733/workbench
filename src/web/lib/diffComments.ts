export interface DiffLineComment {
  id: string;
  path: string;
  line: number | null;
  oldLine: number | null;
  kind: "add" | "delete" | "context";
  code: string;
  comment: string;
}

function formatLocation(item: DiffLineComment): string {
  if (item.line !== null && item.line > 0) return `${item.path}:${item.line}`;
  if (item.oldLine !== null && item.oldLine > 0) return `${item.path} (旧行 ${item.oldLine})`;
  return item.path;
}

export function formatDiffCommentsPrompt(comments: readonly DiffLineComment[]): string {
  const valid = comments.filter((c) => c.comment.trim().length > 0);
  if (valid.length === 0) return "";

  const lines: string[] = ["请根据以下 Diff 行内审查批注修改代码：", ""];
  valid.forEach((item, index) => {
    const sign = item.kind === "add" ? "+" : item.kind === "delete" ? "-" : " ";
    const snippet = item.code.trim();
    lines.push(`${index + 1}. \`${formatLocation(item)}\``);
    if (snippet) {
      lines.push(`   > \`${sign}${snippet.slice(0, 180)}\``);
    }
    lines.push(`   - 修改意见：${item.comment.trim()}`);
  });
  return lines.join("\n");
}
