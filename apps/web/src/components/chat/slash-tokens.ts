import type { SlashCommandItem } from "@studio/protocol";

export interface TextRange {
  start: number;
  end: number;
}

export type DraftSegment =
  | { type: "text"; text: string; start: number; end: number }
  | { type: "chip"; text: string; start: number; end: number; item: SlashCommandItem };

export type SerializedDomPart = {
  kind: "text" | "chip";
  value: string;
};

const SLASH_TOKEN_RE = /(?:^|\s)(\/[a-zA-Z0-9_.:-]+)(?=\s|$|[.,!?;:])/g;
const ACTIVE_SLASH_TRIGGER_RE = /(?:^|\s)(\/[a-zA-Z0-9_.:-]*)$/;

export function buildSlashCommandLookup(
  slashCommands: SlashCommandItem[],
): Map<string, SlashCommandItem> {
  const lookup = new Map<string, SlashCommandItem>();
  for (const item of slashCommands) {
    const cmdKey = item.command.toLowerCase();
    if (!lookup.has(cmdKey)) {
      lookup.set(cmdKey, item);
    }
    for (const alias of item.aliases ?? []) {
      const aliasKey = `/${alias.toLowerCase()}`;
      if (!lookup.has(aliasKey)) {
        lookup.set(aliasKey, item);
      }
    }
  }
  return lookup;
}

export function getActiveSlashTriggerRange(
  draft: string,
  cursorPos: number,
): TextRange | null {
  const clamped = Math.max(0, Math.min(cursorPos, draft.length));
  const before = draft.slice(0, clamped);
  const match = ACTIVE_SLASH_TRIGGER_RE.exec(before);
  if (!match) return null;
  const token = match[1]!;
  return {
    start: clamped - token.length,
    end: clamped,
  };
}

export function tokenizeDraftWithSlashCommands(
  draft: string,
  lookup: Map<string, SlashCommandItem>,
  activeEditRange?: TextRange | null,
): DraftSegment[] {
  if (!draft) return [];
  if (lookup.size === 0) {
    return [{ type: "text", text: draft, start: 0, end: draft.length }];
  }

  const segments: DraftSegment[] = [];
  let cursor = 0;

  const pushText = (start: number, end: number) => {
    if (end <= start) return;
    const text = draft.slice(start, end);
    const prev = segments[segments.length - 1];
    if (prev && prev.type === "text" && prev.end === start) {
      prev.text += text;
      prev.end = end;
      return;
    }
    segments.push({ type: "text", text, start, end });
  };

  SLASH_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SLASH_TOKEN_RE.exec(draft)) !== null) {
    const full = match[0]!;
    const token = match[1]!;
    const leadingWsLen = full.length - token.length;
    const tokenStart = match.index + leadingWsLen;
    const tokenEnd = tokenStart + token.length;

    const overlapsActiveEdit =
      Boolean(activeEditRange) &&
      tokenStart <= activeEditRange!.end &&
      activeEditRange!.start <= tokenEnd;

    const item = overlapsActiveEdit ? undefined : lookup.get(token.toLowerCase());
    if (!item) continue;

    pushText(cursor, tokenStart);
    segments.push({
      type: "chip",
      text: token,
      start: tokenStart,
      end: tokenEnd,
      item,
    });
    cursor = tokenEnd;
  }

  pushText(cursor, draft.length);
  return segments;
}

export function removeSlashTokenRange(
  draft: string,
  start: number,
  end: number,
): { nextDraft: string; nextCaret: number } {
  const safeStart = Math.max(0, Math.min(start, draft.length));
  const safeEnd = Math.max(safeStart, Math.min(end, draft.length));
  let before = draft.slice(0, safeStart);
  let after = draft.slice(safeEnd);

  const hasSpaceBefore = /[ \t]$/.test(before);
  const hasSpaceAfter = /^[ \t]/.test(after);
  const atLineStart = before.length === 0 || before.endsWith("\n");

  if (hasSpaceBefore && hasSpaceAfter) {
    after = after.slice(1);
  } else if (atLineStart && hasSpaceAfter) {
    after = after.slice(1);
  } else if (after.length === 0 && hasSpaceBefore) {
    before = before.slice(0, -1);
  }

  return {
    nextDraft: `${before}${after}`,
    nextCaret: before.length,
  };
}

export function findChipForBackspace(
  caretOffset: number,
  draft: string,
  segments: DraftSegment[],
): Extract<DraftSegment, { type: "chip" }> | undefined {
  // IMEs can send Backspace while replacing text. Let the browser delete
  // the separator normally until the caret is directly against the chip.
  return segments.find(
    (s): s is Extract<DraftSegment, { type: "chip" }> =>
      s.type === "chip" && s.end === caretOffset && draft.slice(s.start, s.end) === s.text,
  );
}

export function joinSerializedParts(parts: SerializedDomPart[]): string {
  let out = "";
  let prevKind: "text" | "chip" | null = null;

  for (const part of parts) {
    if (!part.value) continue;

    if (part.kind === "chip") {
      if (prevKind === "chip") {
        out += " ";
      } else if (prevKind === "text" && /\S$/.test(out)) {
        out += " ";
      }
      out += part.value;
      prevKind = "chip";
      continue;
    }

    if (prevKind === "chip" && !/^[\s.,!?;:]/.test(part.value)) {
      out += " ";
    }
    out += part.value;
    prevKind = "text";
  }

  return out;
}
