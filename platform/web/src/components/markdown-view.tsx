import { useMemo, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { Check, Copy } from "lucide-react";
import { useTranslation } from "react-i18next";
import { copyText } from "../lib/clipboard";

const TABLE_SEP_RE = /^\s*\|?\s*:?-+?:?\s*(\|\s*:?-+?:?\s*)+\|?\s*$/;

/**
 * 预处理 LLM 常见紧贴排版的 Markdown（如加粗小标题下一行直接跟表格、不空行）：
 * 在代码块之外，若某行含 `|` 且下一行是 GFM 表格分隔行，且前一行是非空普通文本，自动补一个空行，
 * 确保表格、分割线等 100% 按 GFM 块级语法渲染。
 */
function normalizeMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    const fenceMatch = trimmed.match(/^(`{3,}|~{3,})/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceChar = fenceMatch[1][0];
      } else if (trimmed.startsWith(fenceChar.repeat(3))) {
        inFence = false;
        fenceChar = "";
      }
      out.push(line);
      continue;
    }

    if (
      !inFence &&
      line.includes("|") &&
      i + 1 < lines.length &&
      TABLE_SEP_RE.test(lines[i + 1]) &&
      out.length > 0 &&
      out[out.length - 1].trim() !== "" &&
      !out[out.length - 1].includes("|")
    ) {
      out.push("");
    }
    out.push(line);
  }
  return out.join("\n");
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (node && typeof node === "object" && "props" in node) {
    const props = (node as { props?: { children?: ReactNode } }).props;
    return extractText(props?.children);
  }
  return "";
}

function CodeBlock({ language, code }: { language: string; code: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-border bg-muted/50 first:mt-0 last:mb-0">
      <div className="flex items-center justify-between border-b border-border/70 bg-muted/60 px-3 py-1.5 text-[11px] text-muted-foreground">
        <span className="font-mono">{language || "code"}</span>
        <button
          type="button"
          onClick={async () => {
            if (!(await copyText(code))) return;
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
          className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 transition-colors hover:bg-background/80 hover:text-foreground"
        >
          {copied ? <Check size={11} /> : <Copy size={11} />}
          <span>{copied ? t("assistant.copied") : t("common.copy")}</span>
        </button>
      </div>
      <pre className="overflow-x-auto px-3 py-2.5 font-mono text-xs leading-5 text-foreground">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function safeHref(href?: string): string | undefined {
  if (!href) return undefined;
  const trimmed = href.trim();
  if (
    trimmed.startsWith("https://") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("mailto:") ||
    trimmed.startsWith("/")
  ) {
    return trimmed;
  }
  return undefined;
}

const markdownComponents: Components = {
  h1: ({ children }) => (
    <h1 className="mt-3.5 mb-1.5 text-[16px] font-semibold tracking-[-0.015em] text-foreground first:mt-0">
      {children}
    </h1>
  ),
  h2: ({ children }) => (
    <h2 className="mt-3 mb-1.5 text-[15px] font-semibold tracking-[-0.01em] text-foreground first:mt-0">
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3 className="mt-2.5 mb-1 text-[14px] font-semibold text-foreground first:mt-0">{children}</h3>
  ),
  h4: ({ children }) => (
    <h4 className="mt-2 mb-1 text-[13.5px] font-semibold text-foreground first:mt-0">{children}</h4>
  ),
  h5: ({ children }) => (
    <h5 className="mt-2 mb-1 text-[13px] font-semibold text-foreground first:mt-0">{children}</h5>
  ),
  h6: ({ children }) => (
    <h6 className="mt-2 mb-1 text-[12.5px] font-semibold text-muted-foreground first:mt-0">{children}</h6>
  ),
  p: ({ children }) => <p className="my-1.5 leading-6 text-foreground first:mt-0 last:mb-0">{children}</p>,
  strong: ({ children }) => <strong className="font-semibold text-foreground">{children}</strong>,
  em: ({ children }) => <em className="italic text-foreground/95">{children}</em>,
  del: ({ children }) => <del className="text-muted-foreground line-through">{children}</del>,
  ul: ({ children }) => (
    <ul className="my-1.5 list-disc space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ul>
  ),
  ol: ({ children }) => (
    <ol className="my-1.5 list-decimal space-y-1 pl-5 first:mt-0 last:mb-0">{children}</ol>
  ),
  li: ({ children }) => <li className="leading-6 [&>ol]:mt-1 [&>p]:my-0.5 [&>ul]:mt-1">{children}</li>,
  blockquote: ({ children }) => (
    <blockquote className="my-2 rounded-r-lg border-l-2 border-brand-500/60 bg-muted/35 py-1.5 pr-3 pl-3 text-muted-foreground first:mt-0 last:mb-0 [&>p]:my-0.5">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="my-3 border-border" />,
  a: ({ href, children }) => {
    const safe = safeHref(href);
    if (!safe) return <span>{children}</span>;
    const external = safe.startsWith("http://") || safe.startsWith("https://");
    return (
      <a
        href={safe}
        target={external ? "_blank" : undefined}
        rel={external ? "noopener noreferrer" : undefined}
        className="font-medium text-brand-600 underline decoration-brand-500/40 underline-offset-2 transition-colors hover:text-brand-700 dark:text-brand-400 dark:hover:text-brand-300"
      >
        {children}
      </a>
    );
  },
  table: ({ children }) => (
    <div className="my-2.5 overflow-x-auto rounded-lg border border-border first:mt-0 last:mb-0">
      <table className="w-full border-collapse text-left text-xs">{children}</table>
    </div>
  ),
  thead: ({ children }) => <thead className="border-b border-border bg-muted/55">{children}</thead>,
  tbody: ({ children }) => <tbody className="divide-y divide-border/80">{children}</tbody>,
  tr: ({ children }) => <tr className="transition-colors hover:bg-muted/25">{children}</tr>,
  th: ({ children }) => (
    <th className="px-3 py-2 font-semibold whitespace-nowrap text-muted-foreground">{children}</th>
  ),
  td: ({ children }) => <td className="px-3 py-2 align-top text-foreground">{children}</td>,
  input: ({ type, checked }) => {
    if (type !== "checkbox") return null;
    return (
      <input
        type="checkbox"
        checked={Boolean(checked)}
        readOnly
        tabIndex={-1}
        className="mr-1.5 align-middle accent-brand-600"
      />
    );
  },
  pre: ({ children }) => {
    const child = Array.isArray(children) ? children[0] : children;
    let language = "";
    if (child && typeof child === "object" && "props" in child) {
      const cls = (child as { props?: { className?: string } }).props?.className ?? "";
      const m = cls.match(/language-([A-Za-z0-9_+-]+)/);
      if (m) language = m[1];
    }
    const rawCode = extractText(children).replace(/\n$/, "");
    return <CodeBlock language={language} code={rawCode} />;
  },
  code: ({ className, children }) => {
    // 围栏代码块由上面的 pre 接管；这里只渲染行内 code
    if (className && className.includes("language-")) {
      return <code className={className}>{children}</code>;
    }
    return (
      <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[12px] text-foreground">
        {children}
      </code>
    );
  },
};

const remarkPlugins = [remarkGfm];

export function MarkdownView({ text }: { text: string }) {
  const normalized = useMemo(() => normalizeMarkdown(text), [text]);
  return (
    <div className="markdown-body text-[13.5px] leading-6 break-words text-foreground">
      <ReactMarkdown remarkPlugins={remarkPlugins} components={markdownComponents}>
        {normalized}
      </ReactMarkdown>
    </div>
  );
}
