import {
  Children,
  isValidElement,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { Check, Copy } from "lucide-react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { t, type UiLanguage } from "../i18n.ts";
import { copyTextToClipboard } from "../lib/clipboard.ts";
import { cn } from "../lib/utils.ts";
import { Icon } from "./Icon.tsx";
import { Button } from "./ui/button.tsx";
import { ScrollArea } from "./ui/scroll-area.tsx";

export interface ConsoleMarkdownProps {
  text: string;
  language: UiLanguage;
  variant?: "message" | "thinking";
  onOpenRequirement?: (reqId: string) => void;
  onJumpAnchor?: (anchor: string, reqId?: string) => void;
}

const REMARK_PLUGINS = [remarkGfm];
const ALLOWED_URL_RE = /^(?:https?:|mailto:|file:|#)/i;

export function consoleUrlTransform(url: string): string {
  const trimmed = url.trim();
  return ALLOWED_URL_RE.test(trimmed) ? trimmed : "";
}

/**
 * Unwraps a message that is fully wrapped by a ```markdown / ```md / ```gfm fence.
 * Only the first legal closing fence may close the wrapper, and it must be the
 * final line. Messages that merely start with a markdown example fence (and end
 * with an unrelated code block) are therefore left untouched. Legitimate nested
 * code fences inside the wrapper need a longer outer fence, as in CommonMark.
 */
export function normalizeConsoleMarkdown(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").trim().split("\n");
  const open = /^ {0,3}(`{3,})\s*(?:markdown|md|gfm)\s*$/i.exec(lines[0] ?? "");
  if (!open) return text;
  const fence = open[1]!;
  const closeRe = new RegExp(`^ {0,3}\`{${fence.length},}\\s*$`);
  let closeIdx = -1;
  for (let idx = 1; idx < lines.length; idx++) {
    if (closeRe.test(lines[idx]!)) {
      closeIdx = idx;
      break;
    }
  }
  if (closeIdx !== lines.length - 1) return text;
  return lines.slice(1, closeIdx).join("\n").trim();
}

function nodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children);
  return "";
}

function extractCode(children: ReactNode): { code: string; lang: string } {
  const element = Children.toArray(children).find((child) => isValidElement(child)) as
    | ReactElement<{ className?: string; children?: ReactNode }>
    | undefined;
  if (!element) return { code: nodeText(children), lang: "" };
  const className = typeof element.props.className === "string" ? element.props.className : "";
  const lang = /(?:^|\s)language-([^\s]+)/.exec(className)?.[1] ?? "";
  return { code: nodeText(element.props.children).replace(/\n$/, ""), lang };
}

function makeHeading(level: 1 | 2 | 3 | 4 | 5 | 6): Components["h1"] {
  return ({ node: _node, ...props }) => (
    <div {...props} role="heading" aria-level={level} data-level={level} className="console-msg-heading" />
  );
}

function ConsoleCodeBlock({ code, lang, language }: { code: string; lang: string; language: UiLanguage }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(code);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 1800);
  };

  const label = t(language, copied ? "console.copied" : "console.copy");

  return (
    <div className="console-msg-codeblock" data-testid="console-msg-codeblock">
      <div className="console-msg-code-head">
        {lang && <span className="console-msg-code-lang">{lang}</span>}
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="console-msg-code-copy"
          aria-label={label}
          title={label}
          onClick={() => void handleCopy()}
        >
          <Icon icon={copied ? Check : Copy} size={14} />
        </Button>
      </div>
      <ScrollArea className="console-msg-code-scroll h-auto" overscrollContain>
        <pre className="console-msg-code">
          <code>{code}</code>
        </pre>
      </ScrollArea>
    </div>
  );
}

const REQ_CODE_RE = /^REQ-\d+$/;
const DOC_ANCHOR_CODE_RE = /^(?:spec|design)\.md(?:#[^\s]+)?$/i;
const WORKBENCH_DOC_FILE_RE = /\.workbench\/items\/(REQ-\d+)\/(spec|design)\.md(?:#([^\s]+))?$/i;

function createConsoleComponents(
  language: UiLanguage,
  handlers?: {
    onOpenRequirement?: (reqId: string) => void;
    onJumpAnchor?: (anchor: string, reqId?: string) => void;
  },
): Components {
  return {
    h1: makeHeading(1),
    h2: makeHeading(2),
    h3: makeHeading(3),
    h4: makeHeading(4),
    h5: makeHeading(5),
    h6: makeHeading(6),
    ul: ({ node: _node, className, ...props }) => (
      <ul {...props} className={cn("console-msg-list", className)} />
    ),
    ol: ({ node: _node, className, ...props }) => (
      <ol {...props} className={cn("console-msg-list", "is-ordered", className)} />
    ),
    blockquote: ({ node: _node, className, ...props }) => (
      <blockquote {...props} className={cn("console-msg-quote", className)} />
    ),
    table: ({ node: _node, className, ...props }) => (
      <div className="console-msg-table-wrap">
        <ScrollArea className="h-auto">
          <table {...props} className={cn("console-msg-table", className)} />
        </ScrollArea>
      </div>
    ),
    code: ({ node: _node, className, children, ...props }) => {
      const raw = nodeText(children).trim();
      if (!className && handlers?.onOpenRequirement && REQ_CODE_RE.test(raw)) {
        return (
          <button
            type="button"
            className="console-inline-code cursor-pointer hover:underline text-primary"
            data-testid={`md-req-ref-${raw}`}
            onClick={() => handlers.onOpenRequirement!(raw)}
          >
            {raw}
          </button>
        );
      }
      if (!className && handlers?.onJumpAnchor && DOC_ANCHOR_CODE_RE.test(raw)) {
        return (
          <button
            type="button"
            className="console-inline-code cursor-pointer hover:underline text-primary"
            onClick={() => handlers.onJumpAnchor!(raw)}
          >
            {raw}
          </button>
        );
      }
      return (
        <code {...props} className={cn("console-inline-code", className)}>
          {children}
        </code>
      );
    },
    pre: ({ node: _node, children }) => {
      const { code, lang } = extractCode(children);
      return <ConsoleCodeBlock code={code} lang={lang} language={language} />;
    },
    a: ({ node: _node, href, children, ...props }) => {
      if (!href) return <span>{children}</span>;
      if (/^file:\/\//i.test(href)) {
        const fsPath = href.replace(/^file:\/\//i, "");
        const docMatch = WORKBENCH_DOC_FILE_RE.exec(fsPath);
        if (docMatch && handlers?.onJumpAnchor) {
          const [, reqId, docKind, frag] = docMatch;
          const anchor = frag ? `${docKind}.md#${frag}` : `${docKind}.md`;
          return (
            <button
              type="button"
              className="console-file-ref"
              title={fsPath}
              onClick={() => handlers.onJumpAnchor!(anchor, reqId)}
            >
              <span>{children}</span>
            </button>
          );
        }
        return (
          <button
            type="button"
            className="console-file-ref"
            title={fsPath}
            onClick={() => void copyTextToClipboard(fsPath)}
          >
            <span>{children}</span>
          </button>
        );
      }
      if (!/^(?:https?:|mailto:)/i.test(href)) return <span>{children}</span>;
      return (
        <a {...props} href={href} target="_blank" rel="noopener noreferrer" className="console-link">
          {children}
        </a>
      );
    },
    img: ({ node: _node, alt }) => {
      const altText = alt?.trim() ?? "";
      const message = t(language, "console.imageAlt", { alt: altText });
      return <span className="console-msg-image-placeholder">{altText ? message : message.replace(/[：:]\s*$/, "")}</span>;
    },
  };
}

/**
 * Splits long streaming markdown into independent top-level blocks outside fenced code blocks
 * so React.memo skips re-parsing completed paragraphs on every incoming token (O(N) vs O(N^2)).
 */
function splitStreamingMarkdownBlocks(text: string): string[] {
  if (text.length < 1200) return [text];
  const lines = text.split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;
  let fenceChar = "";

  const flush = () => {
    if (current.length > 0) {
      const joined = current.join("\n").trim();
      if (joined) blocks.push(joined);
      current = [];
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trimStart();
    if (!inFence && (trimmed.startsWith("```") || trimmed.startsWith("~~~"))) {
      inFence = true;
      fenceChar = trimmed.slice(0, 3);
      current.push(line);
      continue;
    }
    if (inFence && trimmed.startsWith(fenceChar)) {
      inFence = false;
      fenceChar = "";
      current.push(line);
      continue;
    }
    if (!inFence && line.trim() === "") {
      // Avoid splitting tables or consecutive list items prematurely; only split on clear paragraph boundaries.
      const prev = current[current.length - 1]?.trimStart() ?? "";
      const next = lines[i + 1]?.trimStart() ?? "";
      const isTableBreak = prev.startsWith("|") && next.startsWith("|");
      if (!isTableBreak && current.length >= 2) {
        flush();
        continue;
      }
    }
    current.push(line);
  }
  flush();
  return blocks.length > 0 ? blocks : [text];
}

const MemoizedMarkdownBlock = memo(function MemoizedMarkdownBlock({
  content,
  components,
}: {
  content: string;
  components: ReturnType<typeof createConsoleComponents>;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={REMARK_PLUGINS}
      urlTransform={consoleUrlTransform}
      components={components}
    >
      {content}
    </ReactMarkdown>
  );
});

export const ConsoleMarkdown = memo(function ConsoleMarkdown({
  text,
  language,
  variant = "message",
  onOpenRequirement,
  onJumpAnchor,
}: ConsoleMarkdownProps) {
  const components = useMemo(
    () => createConsoleComponents(language, { onOpenRequirement, onJumpAnchor }),
    [language, onOpenRequirement, onJumpAnchor],
  );
  const normalized = useMemo(() => normalizeConsoleMarkdown(text), [text]);
  const blocks = useMemo(() => splitStreamingMarkdownBlocks(normalized), [normalized]);
  if (!normalized.trim()) return null;

  return (
    <div className={cn("console-msg-rich", variant === "thinking" && "is-thinking")}>
      {blocks.length === 1 ? (
        <MemoizedMarkdownBlock content={blocks[0]!} components={components} />
      ) : (
        blocks.map((block, idx) => (
          <MemoizedMarkdownBlock key={idx} content={block} components={components} />
        ))
      )}
    </div>
  );
});