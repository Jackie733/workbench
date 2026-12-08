import {
  Children,
  isValidElement,
  memo,
  useEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { Check, Copy } from "lucide-react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { cn } from "../../lib/utils.ts";
import { Button } from "../ui/button.tsx";
import { ScrollArea } from "../ui/scroll-area.tsx";

const REMARK_PLUGINS = [remarkGfm];
const ALLOWED_URL_RE = /^(?:https?:|mailto:|file:|#)/i;

function urlTransform(url: string): string {
  const trimmed = url.trim();
  return ALLOWED_URL_RE.test(trimmed) ? trimmed : "";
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

function CodeBlock({ code, lang }: { code: string; lang: string }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard?.writeText(code);
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1600);
    } catch {
      // Ignore clipboard failures in restricted contexts.
    }
  };

  return (
    <div className="console-msg-codeblock">
      <div className="console-msg-code-head">
        <span className="console-msg-code-lang">{lang || "text"}</span>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          className="console-msg-code-copy"
          title={copied ? "已复制" : "复制代码"}
          onClick={() => void handleCopy()}
        >
          {copied ? <Check className="size-3.5 text-emerald-500" /> : <Copy className="size-3.5" />}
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

function makeHeading(level: 1 | 2 | 3 | 4 | 5 | 6): Components["h1"] {
  return ({ node: _node, ...props }) => (
    <div {...props} role="heading" aria-level={level} data-level={level} className="console-msg-heading" />
  );
}

const MARKDOWN_COMPONENTS: Components = {
  h1: makeHeading(1),
  h2: makeHeading(2),
  h3: makeHeading(3),
  h4: makeHeading(4),
  h5: makeHeading(5),
  h6: makeHeading(6),
  ul({ node: _node, className, ...props }) {
    return <ul {...props} className={cn("console-msg-list", className)} />;
  },
  ol({ node: _node, className, ...props }) {
    return <ol {...props} className={cn("console-msg-list is-ordered", className)} />;
  },
  blockquote({ node: _node, className, ...props }) {
    return <blockquote {...props} className={cn("console-msg-quote", className)} />;
  },
  pre({ children }) {
    const { code, lang } = extractCode(children);
    return <CodeBlock code={code} lang={lang} />;
  },
  code({ node: _node, className, children, ...props }) {
    return (
      <code {...props} className={cn("console-file-ref", className)}>
        {children}
      </code>
    );
  },
  a({ node: _node, className, ...props }) {
    return (
      <a
        {...props}
        target="_blank"
        rel="noreferrer"
        className={cn("console-link", className)}
      />
    );
  },
  table({ node: _node, className, ...props }) {
    return (
      <ScrollArea className="console-msg-table-wrap h-auto" overscrollContain>
        <table {...props} className={cn("console-msg-table", className)} />
      </ScrollArea>
    );
  },
};

export const MarkdownContent = memo(function MarkdownContent({
  content,
  className,
}: {
  content: string;
  className?: string;
}) {
  return (
    <div className={cn("console-msg-rich text-[14px] leading-[1.68]", className)}>
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        urlTransform={urlTransform}
        components={MARKDOWN_COMPONENTS}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
});
