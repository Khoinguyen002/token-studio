export interface ParsedListItem {
  text: string;
  children: ParsedListBlock[];
}

export interface ParsedListBlock {
  kind: "list";
  ordered: boolean;
  start?: number;
  items: ParsedListItem[];
}

export interface RawListEntry {
  indent: number;
  contentIndent: number;
  ordered: boolean;
  start: number;
  text: string;
}

/** Expand leading spaces/tabs using standard CommonMark 4-column tab stops. */
export function measureLeadingIndent(raw: string): number {
  let col = 0;
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "\t") {
      col += 4 - (col % 4);
    } else if (raw[i] === " ") {
      col += 1;
    } else {
      break;
    }
  }
  return col;
}

export function matchListLine(line: string): RawListEntry | null {
  const ulMatch = /^([ \t]*)([-*+][ \t]+)(.+)$/.exec(line);
  if (ulMatch) {
    const indent = measureLeadingIndent(ulMatch[1]!);
    const contentIndent = measureLeadingIndent(ulMatch[1]! + ulMatch[2]!);
    return {
      indent,
      contentIndent,
      ordered: false,
      start: 1,
      text: ulMatch[3]!,
    };
  }
  const olMatch = /^([ \t]*)(\d+\.[ \t]+)(.+)$/.exec(line);
  if (olMatch) {
    const indent = measureLeadingIndent(olMatch[1]!);
    const contentIndent = measureLeadingIndent(olMatch[1]! + olMatch[2]!);
    const num = Number.parseInt(olMatch[2]!, 10);
    return {
      indent,
      contentIndent,
      ordered: true,
      start: Number.isFinite(num) ? num : 1,
      text: olMatch[3]!,
    };
  }
  return null;
}

/**
 * Converts a contiguous sequence of raw list lines (with optional indented continuation text
 * already folded into `entry.text`) into nested `ParsedListBlock` trees.
 *
 * Tolerates common LLM indentation drift (e.g. 2 vs 3 spaces under `1. `, off-by-1 siblings,
 * and slight dedents) by requiring at least a +2 column step to open a deeper nesting level.
 */
export function buildNestedLists(entries: RawListEntry[]): ParsedListBlock[] {
  const roots: ParsedListBlock[] = [];
  const stack: Array<{ indent: number; list: ParsedListBlock }> = [];

  for (const entry of entries) {
    // Pop deeper frames while entry is clearly dedented below the top frame.
    // Allow a 1-column dedent (e.g. 3 spaces -> 2 spaces under a 0-indent parent)
    // to remain a sibling of the top frame when it's still indented >= parent + 2.
    while (stack.length > 1) {
      const top = stack[stack.length - 1]!;
      const parent = stack[stack.length - 2]!;
      if (entry.indent >= top.indent) break;
      const isOffByOneSibling =
        top.indent - entry.indent === 1 &&
        entry.indent >= parent.indent + 2 &&
        top.list.ordered === entry.ordered;
      if (isOffByOneSibling) {
        top.indent = entry.indent;
        break;
      }
      stack.pop();
    }

    const top = stack[stack.length - 1];
    if (top) {
      // Nest deeper only when clearly indented by at least 2 columns beyond current frame.
      if (entry.indent >= top.indent + 2) {
        const newList: ParsedListBlock = {
          kind: "list",
          ordered: entry.ordered,
          start: entry.ordered ? entry.start : undefined,
          items: [{ text: entry.text, children: [] }],
        };
        if (top.list.items.length > 0) {
          top.list.items[top.list.items.length - 1]!.children.push(newList);
        } else {
          roots.push(newList);
        }
        stack.push({ indent: entry.indent, list: newList });
        continue;
      }

      // Same level (including off-by-1 sibling or dedent below root indent).
      if (top.list.ordered === entry.ordered) {
        if (entry.indent < top.indent) {
          top.indent = entry.indent;
        }
        top.list.items.push({ text: entry.text, children: [] });
        continue;
      }

      // Switching ordered <-> unordered at the same level: close top frame and start sibling list.
      stack.pop();
      const parent = stack[stack.length - 1];
      const newList: ParsedListBlock = {
        kind: "list",
        ordered: entry.ordered,
        start: entry.ordered ? entry.start : undefined,
        items: [{ text: entry.text, children: [] }],
      };
      if (parent && parent.list.items.length > 0) {
        parent.list.items[parent.list.items.length - 1]!.children.push(newList);
      } else {
        roots.push(newList);
      }
      stack.push({ indent: entry.indent, list: newList });
      continue;
    }

    const rootList: ParsedListBlock = {
      kind: "list",
      ordered: entry.ordered,
      start: entry.ordered ? entry.start : undefined,
      items: [{ text: entry.text, children: [] }],
    };
    roots.push(rootList);
    stack.push({ indent: entry.indent, list: rootList });
  }

  return roots;
}
