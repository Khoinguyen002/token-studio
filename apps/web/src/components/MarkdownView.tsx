import { Check, Copy } from "lucide-react";
import { memo, useState, type ReactNode } from "react";
import { Button } from "./ui/Button";

interface MarkdownViewProps {
  content: string;
  streaming?: boolean;
}

function CodeBlock({ lang, code }: { lang: string; code: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="my-2.5 max-w-full rounded-xl border border-white/[0.07] bg-agy-code overflow-hidden">
      <div className="px-3 py-1.5 bg-white/[0.025] border-b border-white/[0.06] flex items-center justify-between text-[11px] font-mono text-zinc-400">
        <span>{lang || "code"}</span>
        <Button
          size="sm"
          onClick={handleCopy}
          className="-mr-1.5 gap-1.5 text-zinc-400 hover:text-zinc-100 sm:gap-1"
        >
          {copied ? (
            <>
              <Check className="w-3.5 h-3.5 sm:w-3 sm:h-3 text-emerald-400" />
              <span className="text-emerald-400">Copied</span>
            </>
          ) : (
            <>
              <Copy className="w-3.5 h-3.5 sm:w-3 sm:h-3" />
              <span>Copy</span>
            </>
          )}
        </Button>
      </div>
      <pre className="p-3 overflow-x-auto text-[12px] md:text-[12.5px] font-mono text-zinc-200 leading-[1.52]">
        <code>{code}</code>
      </pre>
    </div>
  );
}

function renderPlainSegment(text: string, fadeKeyPrefix?: string): ReactNode {
  if (!fadeKeyPrefix || !text) return text;
  const parts = text.match(/\S+\s*|\s+/g);
  if (!parts || parts.length === 0) return text;
  return parts.map((word, idx) => (
    <span key={`${fadeKeyPrefix}-w-${idx}`} className="agy-ink-in">
      {word}
    </span>
  ));
}

function renderInline(text: string, fadeKeyPrefix?: string): ReactNode[] {
  const tokens: ReactNode[] = [];
  const regex = /(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*|\[([^\]]+)\]\((https?:\/\/[^\s)]+)\))/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      const slice = text.slice(lastIndex, match.index);
      const tokenIdx = key++;
      tokens.push(
        fadeKeyPrefix ? (
          <span key={`p-${tokenIdx}`}>
            {renderPlainSegment(slice, `${fadeKeyPrefix}-p${tokenIdx}`)}
          </span>
        ) : (
          slice
        ),
      );
    }
    const raw = match[0];
    const tokenIdx = key++;
    const fadeCls = fadeKeyPrefix ? " agy-ink-in" : "";
    if (raw.startsWith("`")) {
      tokens.push(
        <code
          key={`c-${tokenIdx}`}
          className={`px-1.5 py-[0.5px] rounded-md bg-white/[0.045] border border-amber-200/[0.12] text-amber-100/85 font-mono text-[12px] md:text-[12.5px] [overflow-wrap:anywhere]${fadeCls}`}
        >
          {raw.slice(1, -1)}
        </code>,
      );
    } else if (raw.startsWith("**")) {
      tokens.push(
        <strong key={`b-${tokenIdx}`} className={`font-semibold text-zinc-100${fadeCls}`}>
          {renderInline(
            raw.slice(2, -2),
            fadeKeyPrefix ? `${fadeKeyPrefix}-b${tokenIdx}` : undefined,
          )}
        </strong>,
      );
    } else if (raw.startsWith("*")) {
      tokens.push(
        <em key={`e-${tokenIdx}`} className={`italic text-zinc-200${fadeCls}`}>
          {renderInline(
            raw.slice(1, -1),
            fadeKeyPrefix ? `${fadeKeyPrefix}-e${tokenIdx}` : undefined,
          )}
        </em>,
      );
    } else if (match[2] && match[3]) {
      tokens.push(
        <a
          key={`a-${tokenIdx}`}
          href={match[3]}
          target="_blank"
          rel="noopener noreferrer"
          className={`text-amber-200/90 hover:text-amber-100 underline decoration-amber-200/35 underline-offset-2 transition-colors${fadeCls}`}
        >
          {match[2]}
        </a>,
      );
    }
    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) {
    const slice = text.slice(lastIndex);
    const tokenIdx = key++;
    tokens.push(
      fadeKeyPrefix ? (
        <span key={`p-${tokenIdx}`}>
          {renderPlainSegment(slice, `${fadeKeyPrefix}-p${tokenIdx}`)}
        </span>
      ) : (
        slice
      ),
    );
  }
  return tokens;
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
  return /^\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed);
}

type ParsedTextBlock =
  | { kind: "hr" }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | { kind: "heading"; level: number; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "quote"; text: string }
  | { kind: "para"; text: string };

function parseTextBlocks(text: string): ParsedTextBlock[] {
  const lines = text.split("\n");
  const blocks: ParsedTextBlock[] = [];
  let listItems: string[] = [];
  let listOrdered = false;
  let paraLines: string[] = [];

  const flushPara = () => {
    if (paraLines.length === 0) return;
    blocks.push({ kind: "para", text: paraLines.join("\n") });
    paraLines = [];
  };

  const flushList = () => {
    if (listItems.length === 0) return;
    blocks.push({ kind: "list", ordered: listOrdered, items: listItems });
    listItems = [];
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      flushPara();
      flushList();
      blocks.push({ kind: "hr" });
      continue;
    }

    if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]!)) {
      flushPara();
      flushList();
      const headers = parseTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && lines[i]!.trim().includes("|")) {
        rows.push(parseTableRow(lines[i]!));
        i++;
      }
      i--;
      blocks.push({ kind: "table", headers, rows });
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      flushPara();
      flushList();
      blocks.push({ kind: "heading", level: headingMatch[1]!.length, text: headingMatch[2]! });
      continue;
    }

    const ulMatch = /^\s*[-*]\s+(.+)$/.exec(line);
    if (ulMatch) {
      flushPara();
      if (listItems.length > 0 && listOrdered) flushList();
      listOrdered = false;
      listItems.push(ulMatch[1]!);
      continue;
    }

    const olMatch = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (olMatch) {
      flushPara();
      if (listItems.length > 0 && !listOrdered) flushList();
      listOrdered = true;
      listItems.push(olMatch[1]!);
      continue;
    }

    if (line.trim() === "") {
      flushPara();
      flushList();
      continue;
    }

    if (line.startsWith("> ")) {
      flushPara();
      flushList();
      blocks.push({ kind: "quote", text: line.slice(2) });
      continue;
    }

    flushList();
    paraLines.push(line);
  }

  flushPara();
  flushList();
  return blocks;
}

function renderTextBlocks(
  text: string,
  blockKeyPrefix: string,
  fadeTail: boolean,
): ReactNode[] {
  const blocks = parseTextBlocks(text);
  const fadeStartIdx = fadeTail ? Math.max(0, blocks.length - 2) : blocks.length;

  return blocks.map((block, bIdx) => {
    const key = `${blockKeyPrefix}-b-${bIdx}`;
    const fadePrefix = bIdx >= fadeStartIdx ? key : undefined;

    if (block.kind === "hr") {
      return <hr key={key} className="my-3 border-white/[0.08]" />;
    }

    if (block.kind === "table") {
      return (
        <div
          key={key}
          className="my-2.5 overflow-x-auto rounded-xl border border-white/[0.08] bg-agy-code/60"
        >
          <table className="w-full text-left border-collapse text-[12.5px]">
            <thead>
              <tr className="border-b border-white/[0.08] bg-white/[0.03]">
                {block.headers.map((h, idx) => (
                  <th key={idx} className="px-2.5 py-1.5 font-semibold text-zinc-200 whitespace-nowrap">
                    {renderInline(h)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.05]">
              {block.rows.map((r, rIdx) => (
                <tr key={rIdx} className="hover:bg-white/[0.02]">
                  {block.headers.map((_, cIdx) => (
                    <td key={cIdx} className="px-2.5 py-1.5 text-zinc-300 align-top">
                      {renderInline(
                        r[cIdx] ?? "",
                        fadePrefix && rIdx === block.rows.length - 1
                          ? `${fadePrefix}-r${rIdx}c${cIdx}`
                          : undefined,
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    }

    if (block.kind === "heading") {
      const cls =
        block.level === 1
          ? "text-[15.5px] md:text-[16.5px] font-semibold tracking-tight text-zinc-100 mt-3 mb-1.5"
          : block.level === 2
            ? "text-[14.5px] md:text-[15px] font-semibold tracking-tight text-zinc-100 mt-2.5 mb-1"
            : "text-[13.5px] md:text-[14px] font-semibold text-zinc-200 mt-2 mb-1";
      return (
        <div key={key} className={cls}>
          {renderInline(block.text, fadePrefix)}
        </div>
      );
    }

    if (block.kind === "list") {
      const Tag = block.ordered ? "ol" : "ul";
      const lastItemIdx = block.items.length - 1;
      return (
        <Tag
          key={key}
          className={`my-1.5 pl-5 space-y-1 ${block.ordered ? "list-decimal" : "list-disc"} marker:text-zinc-500`}
        >
          {block.items.map((item, idx) => (
            <li key={idx} className="leading-[1.54]">
              {renderInline(
                item,
                fadePrefix && idx >= lastItemIdx - 1 ? `${fadePrefix}-li${idx}` : undefined,
              )}
            </li>
          ))}
        </Tag>
      );
    }

    if (block.kind === "quote") {
      return (
        <blockquote
          key={key}
          className="my-1.5 pl-3 py-0.5 border-l-2 border-amber-200/35 text-zinc-200/95 bg-amber-200/[0.025] rounded-r-lg leading-[1.55]"
        >
          {renderInline(block.text, fadePrefix)}
        </blockquote>
      );
    }

    return (
      <p key={key} className="my-1.5 whitespace-pre-wrap leading-[1.56]">
        {renderInline(block.text, fadePrefix)}
      </p>
    );
  });
}

export const MarkdownView = memo(function MarkdownView({
  content,
  streaming = false,
}: MarkdownViewProps) {
  if (!content) return null;

  const segments: ReactNode[] = [];
  const fenceRegex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let segIdx = 0;

  while ((match = fenceRegex.exec(content)) !== null) {
    if (match.index > lastIndex) {
      segments.push(
        ...renderTextBlocks(content.slice(lastIndex, match.index), `seg-${segIdx++}`, false),
      );
    }
    segments.push(
      <CodeBlock key={`code-${segIdx++}`} lang={match[1] ?? ""} code={match[2] ?? ""} />,
    );
    lastIndex = fenceRegex.lastIndex;
  }

  if (lastIndex < content.length) {
    const tail = content.slice(lastIndex);
    // Render an in-progress unclosed code fence as a CodeBlock immediately so streaming never jumps
    const unclosedFence = /^([\s\S]*?)```([a-zA-Z0-9_-]*)\n([\s\S]*)$/.exec(tail);
    if (unclosedFence) {
      if (unclosedFence[1]) {
        segments.push(...renderTextBlocks(unclosedFence[1], `seg-${segIdx++}`, false));
      }
      segments.push(
        <CodeBlock
          key={`code-open-${segIdx++}`}
          lang={unclosedFence[2] ?? ""}
          code={unclosedFence[3] ?? ""}
        />,
      );
    } else {
      segments.push(...renderTextBlocks(tail, `seg-${segIdx++}`, streaming));
    }
  }

  return (
    <div className="text-[13.5px] md:text-[14px] text-zinc-100/95 tracking-[-0.006em] break-words">
      {segments}
      {streaming && <span className="agy-stream-caret" aria-hidden="true" />}
    </div>
  );
});
