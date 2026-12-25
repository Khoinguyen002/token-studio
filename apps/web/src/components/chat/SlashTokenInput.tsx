import type { SlashCommandItem } from "@studio/protocol";
import {
  forwardRef,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type FormEvent as ReactFormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import { cn } from "../../lib/cn";
import {
  buildSlashCommandLookup,
  findChipForBackspace,
  getActiveSlashTriggerRange,
  joinSerializedParts,
  removeSlashTokenRange,
  tokenizeDraftWithSlashCommands,
  type DraftSegment,
  type SerializedDomPart,
  type TextRange,
} from "./slash-tokens";
import {
  createUndoHistory,
  pushUndoSnapshot,
  redoHistory,
  undoHistory,
  type EditSource,
  type UndoHistoryState,
} from "./input-history";

const ZWS = "\u200B";
const SVG_NS = "http://www.w3.org/2000/svg";

export interface SlashTokenInputHandle {
  focus: () => void;
  blur: () => void;
  setCaretOffset: (offset: number) => void;
  focusAndSetCaret: (offset: number) => void;
  containsNode: (node: Node | null) => boolean;
  setValueWithHistory: (nextValue: string, nextCaret: number, source?: EditSource) => void;
  resetHistory: (initialValue?: string) => void;
  getSelectionOffsets: () => { start: number; end: number; collapsed: boolean } | null;
}

export interface SlashTokenInputProps {
  value: string;
  onChange: (
    nextValue: string,
    nextCursorPos: number,
    meta?: { onChipEdge?: boolean; source?: EditSource },
  ) => void;
  onCursorChange: (pos: number, meta?: { onChipEdge?: boolean }) => void;
  slashCommands: SlashCommandItem[];
  activeTriggerRange: TextRange | null;
  placeholder: string;
  ariaLabel?: string;
  comboboxId?: string;
  activeDescendantId?: string;
  expanded?: boolean;
  resetKey?: string;
  scrollClassName?: string;
  isMobile?: boolean;
  enterKeyHint?: "enter" | "send";
  onKeyDown?: (e: ReactKeyboardEvent<HTMLDivElement>) => void;
  onSubmit?: () => void;
  onPasteFiles?: (files: File[]) => void;
  onBlur?: () => void;
  className?: string;
}

const ICON_PATHS: Record<SlashCommandItem["kind"], string[]> = {
  skill: [
    "M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z",
    "M20 3v4",
    "M22 5h-4",
    "M4 17v2",
    "M5 18H3",
  ],
  mcp: [
    "M12 22v-5",
    "M9 8V2",
    "M15 8V2",
    "M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z",
  ],
  mcp_tool: [
    "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z",
  ],
};

function createSvgIcon(kind: SlashCommandItem["kind"], className: string): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "2");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", className);

  for (const d of ICON_PATHS[kind]) {
    const pathEl = document.createElementNS(SVG_NS, "path");
    pathEl.setAttribute("d", d);
    svg.appendChild(pathEl);
  }
  return svg;
}

function createChipElement(
  seg: Extract<DraftSegment, { type: "chip" }>,
): HTMLSpanElement {
  const span = document.createElement("span");
  span.contentEditable = "false";
  span.spellcheck = false;
  span.dataset.slashCmd = seg.text;
  span.dataset.slashStart = String(seg.start);
  span.dataset.slashEnd = String(seg.end);
  span.title = seg.item.description || seg.item.command;
  span.className =
    "inline-flex items-center gap-1.5 align-baseline text-[12px] md:text-[12.5px] leading-[1.35] font-mono px-2 py-[1.5px] mx-[1px] rounded-lg bg-amber-300/[0.08] border border-amber-200/[0.18] text-amber-200/95 select-none";

  const iconColor =
    seg.item.kind === "skill"
      ? "text-amber-300"
      : seg.item.kind === "mcp"
        ? "text-amber-400"
        : "text-zinc-300";
  span.appendChild(createSvgIcon(seg.item.kind, `w-3 h-3 shrink-0 ${iconColor}`));

  const label = document.createElement("span");
  label.textContent = seg.item.kind === "skill" ? seg.text.replace(/^\//, "") : seg.text;
  span.appendChild(label);

  return span;
}

function chipSignature(segments: DraftSegment[]): string {
  return segments
    .filter((s): s is Extract<DraftSegment, { type: "chip" }> => s.type === "chip")
    .map((s) => `${s.start}:${s.end}:${s.text}`)
    .join("|");
}

function chipKeySet(segments: DraftSegment[]): Set<string> {
  const keys = new Set<string>();
  for (const seg of segments) {
    if (seg.type === "chip") {
      keys.add(`${seg.start}:${seg.text.toLowerCase()}`);
    }
  }
  return keys;
}

function renderSegmentsToDom(root: HTMLDivElement, draft: string, segments: DraftSegment[]): void {
  const frag = document.createDocumentFragment();
  let lastWasChip = false;

  const appendTextLines = (text: string) => {
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (i > 0) {
        const br = document.createElement("br");
        br.dataset.newline = "true";
        frag.appendChild(br);
      }
      const line = lines[i]!;
      if (line.length > 0) {
        frag.appendChild(document.createTextNode(line));
      }
    }
  };

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.type === "chip") {
      if (i === 0 || lastWasChip) {
        frag.appendChild(document.createTextNode(ZWS));
      }
      frag.appendChild(createChipElement(seg));
      lastWasChip = true;
    } else {
      appendTextLines(seg.text);
      lastWasChip = false;
    }
  }

  if (lastWasChip) {
    frag.appendChild(document.createTextNode(ZWS));
  }

  if (draft.length === 0 || draft.endsWith("\n")) {
    const sentinel = document.createElement("br");
    sentinel.dataset.sentinel = "true";
    frag.appendChild(sentinel);
  }

  root.replaceChildren(frag);
}

function isBlockWrapperElement(el: HTMLElement): boolean {
  const tag = el.tagName;
  return tag === "DIV" || tag === "P" || tag === "LI";
}

function countVisibleChars(str: string): number {
  let count = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) !== 0x200b) count++;
  }
  return count;
}

function collectDomPartsAndOffsets(
  root: HTMLDivElement,
  selStartNode: Node | null,
  selStartOffset: number,
  selEndNode: Node | null,
  selEndOffset: number,
): {
  draft: string;
  selStart: number | null;
  selEnd: number | null;
  hadBoundaryInsert: boolean;
} {
  const rawParts: Array<{ kind: "text" | "chip" | "tentative-br"; value: string }> = [];
  let logicalLen = 0;
  let foundStart: number | null = null;
  let foundEnd: number | null = null;

  const pushPart = (kind: "text" | "chip" | "tentative-br", value: string) => {
    if (!value) return;
    rawParts.push({ kind, value });
    logicalLen += value.length;
  };

  const checkBoundary = (container: Node, childIdx: number) => {
    if (selStartNode === container && selStartOffset === childIdx && foundStart === null) {
      foundStart = logicalLen;
    }
    if (selEndNode === container && selEndOffset === childIdx && foundEnd === null) {
      foundEnd = logicalLen;
    }
  };

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const data = (node as Text).data;
      const clean = data.replace(/\u200B/g, "");
      if (selStartNode === node && foundStart === null) {
        foundStart = logicalLen + countVisibleChars(data.slice(0, selStartOffset));
      }
      if (selEndNode === node && foundEnd === null) {
        foundEnd = logicalLen + countVisibleChars(data.slice(0, selEndOffset));
      }
      if (clean.length > 0) {
        pushPart("text", clean);
      }
      return;
    }

    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as HTMLElement;

    if (el.dataset.slashCmd) {
      if (selStartNode && el.contains(selStartNode) && foundStart === null) {
        foundStart = selStartOffset === 0 ? logicalLen : logicalLen + el.dataset.slashCmd.length;
      }
      if (selEndNode && el.contains(selEndNode) && foundEnd === null) {
        foundEnd = selEndOffset === 0 ? logicalLen : logicalLen + el.dataset.slashCmd.length;
      }
      pushPart("chip", el.dataset.slashCmd);
      return;
    }

    if (el.tagName === "BR") {
      if (el.dataset.sentinel === "true") {
        return;
      }
      if (el.dataset.newline === "true") {
        pushPart("text", "\n");
      } else {
        // Browser-injected unmarked <br> (e.g. Chromium Backspace after non-editable chip)
        // is ignored unless real content follows it.
        pushPart("tentative-br", "\n");
      }
      return;
    }

    const children = el.childNodes;
    for (let i = 0; i < children.length; i++) {
      checkBoundary(el, i);
      const child = children[i]!;
      if (
        child.nodeType === Node.ELEMENT_NODE &&
        isBlockWrapperElement(child as HTMLElement) &&
        rawParts.length > 0
      ) {
        const prev = rawParts[rawParts.length - 1];
        if (!prev || (prev.kind !== "tentative-br" && (prev.kind !== "text" || !prev.value.endsWith("\n")))) {
          pushPart("text", "\n");
        }
      }
      walk(child);
    }
    checkBoundary(el, children.length);
  };

  walk(root);

  // Strip trailing unmarked <br>s injected by contentEditable browsers.
  let keepLimit = rawParts.length;
  while (keepLimit > 0 && rawParts[keepLimit - 1]?.kind === "tentative-br") {
    keepLimit--;
  }
  const parts: SerializedDomPart[] = rawParts.slice(0, keepLimit).map((p) => ({
    kind: p.kind === "chip" ? "chip" : "text",
    value: p.value,
  }));

  // Compute joined draft and adjust offsets if joinSerializedParts inserted boundary spaces.
  let out = "";
  let prevKind: "text" | "chip" | null = null;
  let rawCursor = 0;
  let extraForStart = 0;
  let extraForEnd = 0;

  for (const part of parts) {
    if (!part.value) continue;
    let addedSpace = 0;

    if (part.kind === "chip") {
      if (prevKind === "chip" || (prevKind === "text" && /\S$/.test(out))) {
        out += " ";
        addedSpace = 1;
      }
      if (foundStart !== null && foundStart >= rawCursor) {
        if (foundStart > rawCursor || addedSpace > 0) {
          extraForStart += addedSpace;
        }
      }
      if (foundEnd !== null && foundEnd >= rawCursor) {
        if (foundEnd > rawCursor || addedSpace > 0) {
          extraForEnd += addedSpace;
        }
      }
      out += part.value;
      rawCursor += part.value.length;
      prevKind = "chip";
      continue;
    }

    if (prevKind === "chip" && !/^[\s.,!?;:]/.test(part.value)) {
      out += " ";
      addedSpace = 1;
    }
    if (foundStart !== null && foundStart >= rawCursor) {
      extraForStart += addedSpace;
    }
    if (foundEnd !== null && foundEnd >= rawCursor) {
      extraForEnd += addedSpace;
    }
    out += part.value;
    rawCursor += part.value.length;
    prevKind = "text";
  }

  const finalDraft = joinSerializedParts(parts) === out ? out : joinSerializedParts(parts);
  return {
    draft: finalDraft,
    selStart: foundStart !== null ? Math.min(finalDraft.length, foundStart + extraForStart) : null,
    selEnd: foundEnd !== null ? Math.min(finalDraft.length, foundEnd + extraForEnd) : null,
    hadBoundaryInsert: extraForStart > 0 || extraForEnd > 0 || finalDraft.length !== rawCursor,
  };
}

function getSelectionOffsets(root: HTMLDivElement): {
  start: number;
  end: number;
  collapsed: boolean;
} | null {
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) {
    return null;
  }
  const res = collectDomPartsAndOffsets(
    root,
    range.startContainer,
    range.startOffset,
    range.endContainer,
    range.endOffset,
  );
  if (res.selStart === null || res.selEnd === null) return null;
  const start = Math.min(res.selStart, res.selEnd);
  const end = Math.max(res.selStart, res.selEnd);
  return {
    start,
    end,
    collapsed: start === end,
  };
}

function visibleIndexToDomOffset(str: string, targetVisibleIdx: number): number {
  if (targetVisibleIdx <= 0) {
    // If string begins with ZWS, place right after ZWS so caret sits cleanly outside adjacent chip.
    let i = 0;
    while (i < str.length && str.charCodeAt(i) === 0x200b) i++;
    return i;
  }
  let seen = 0;
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) !== 0x200b) {
      seen++;
      if (seen === targetVisibleIdx) {
        return i + 1;
      }
    }
  }
  return str.length;
}

function applyCaretOffset(root: HTMLDivElement, targetOffset: number): void {
  const sel = window.getSelection();
  if (!sel) return;

  const clampedTarget = Math.max(0, targetOffset);
  let remaining = clampedTarget;
  let placedNode: Node | null = null;
  let placedOffset = 0;

  const children = root.childNodes;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (child.nodeType === Node.TEXT_NODE) {
      const data = (child as Text).data;
      const visLen = countVisibleChars(data);
      if (visLen === 0) {
        // ZWS anchor node: if remaining === 0 and either it's right after a chip or right before a chip
        if (remaining === 0) {
          placedNode = child;
          placedOffset = data.length;
          break;
        }
        continue;
      }
      if (remaining <= visLen) {
        placedNode = child;
        placedOffset = visibleIndexToDomOffset(data, remaining);
        break;
      }
      remaining -= visLen;
      continue;
    }

    if (child.nodeType === Node.ELEMENT_NODE) {
      const el = child as HTMLElement;
      if (el.dataset.slashCmd) {
        const len = el.dataset.slashCmd.length;
        if (remaining === 0) {
          placedNode = root;
          placedOffset = i;
          break;
        }
        if (remaining <= len) {
          // Snap past chip; prefer placing into next text node if one exists.
          const next = children[i + 1];
          if (next && next.nodeType === Node.TEXT_NODE) {
            const nextData = (next as Text).data;
            placedNode = next;
            placedOffset = visibleIndexToDomOffset(nextData, 0);
          } else {
            placedNode = root;
            placedOffset = i + 1;
          }
          break;
        }
        remaining -= len;
        continue;
      }

      if (el.tagName === "BR") {
        if (el.dataset.sentinel === "true") {
          if (remaining === 0) {
            placedNode = root;
            placedOffset = i;
            break;
          }
          continue;
        }
        if (remaining === 0) {
          placedNode = root;
          placedOffset = i;
          break;
        }
        remaining -= 1;
        if (remaining === 0) {
          const next = children[i + 1];
          if (next && next.nodeType === Node.TEXT_NODE) {
            placedNode = next;
            placedOffset = visibleIndexToDomOffset((next as Text).data, 0);
          } else {
            placedNode = root;
            placedOffset = i + 1;
          }
          break;
        }
      }
    }
  }

  if (!placedNode) {
    placedNode = root;
    placedOffset = children.length;
    const last = children[children.length - 1];
    if (last && last.nodeType === Node.ELEMENT_NODE && (last as HTMLElement).dataset.sentinel === "true") {
      placedOffset = Math.max(0, children.length - 1);
    }
  }

  const range = document.createRange();
  range.setStart(placedNode, placedOffset);
  range.collapse(true);
  sel.removeAllRanges();
  sel.addRange(range);
}

export const SlashTokenInput = forwardRef<SlashTokenInputHandle, SlashTokenInputProps>(
  function SlashTokenInput(
    {
      value,
      onChange,
      onCursorChange,
      slashCommands,
      activeTriggerRange,
      placeholder,
      ariaLabel,
      comboboxId,
      activeDescendantId,
      expanded,
      resetKey,
      scrollClassName,
      isMobile = false,
      enterKeyHint = "send",
      onKeyDown,
      onSubmit,
      onPasteFiles,
      onBlur,
      className,
    },
    ref,
  ) {
    const editorRef = useRef<HTMLDivElement | null>(null);
    const isComposingRef = useRef(false);
    const lastDomDraftRef = useRef<string | null>(null);
    const lastDomChipSigRef = useRef<string>("");
    const renderedChipKeysRef = useRef<Set<string>>(new Set());
    const desiredCaretRef = useRef<number | null>(null);
    const historyRef = useRef<UndoHistoryState>(createUndoHistory(value));
    const lastResetKeyRef = useRef<string | undefined>(resetKey);
    const applyingHistoryRef = useRef(false);
    const [hasComposingText, setHasComposingText] = useState(false);

    const lookup = useMemo(() => buildSlashCommandLookup(slashCommands), [slashCommands]);

    const effectiveTriggerRange = useMemo(() => {
      if (!activeTriggerRange) return null;
      const token = value.slice(activeTriggerRange.start, activeTriggerRange.end);
      if (
        token &&
        renderedChipKeysRef.current.has(`${activeTriggerRange.start}:${token.toLowerCase()}`)
      ) {
        return null;
      }
      return activeTriggerRange;
    }, [activeTriggerRange, value]);

    const segments = useMemo(
      () => tokenizeDraftWithSlashCommands(value, lookup, effectiveTriggerRange),
      [value, lookup, effectiveTriggerRange],
    );

    const checkOnChipEdge = (offset: number, segs: DraftSegment[]): boolean =>
      segs.some((s) => s.type === "chip" && s.end === offset);

    const applyValueImperatively = (
      nextDraft: string,
      nextCaret: number,
      source: EditSource,
      recordInHistory: boolean,
    ) => {
      if (recordInHistory) {
        historyRef.current = pushUndoSnapshot(historyRef.current, nextDraft, nextCaret, source);
      }
      const nextTrigger =
        source === "chip" || source === "history"
          ? null
          : getActiveSlashTriggerRange(nextDraft, nextCaret);
      const nextSegs = tokenizeDraftWithSlashCommands(nextDraft, lookup, nextTrigger);
      const nextSig = chipSignature(nextSegs);
      lastDomDraftRef.current = nextDraft;
      lastDomChipSigRef.current = nextSig;
      renderedChipKeysRef.current = chipKeySet(nextSegs);
      desiredCaretRef.current =
        nextDraft !== value || nextSig !== chipSignature(segments) ? nextCaret : null;

      const el = editorRef.current;
      if (el) {
        renderSegmentsToDom(el, nextDraft, nextSegs);
        if (document.activeElement !== el) {
          el.focus();
        }
        applyCaretOffset(el, nextCaret);
      }

      onChange(nextDraft, nextCaret, {
        onChipEdge: checkOnChipEdge(nextCaret, nextSegs),
        source,
      });
    };

    const performUndo = () => {
      const res = undoHistory(historyRef.current);
      if (!res) return;
      historyRef.current = res.state;
      applyingHistoryRef.current = res.snapshot.value !== value;
      applyValueImperatively(res.snapshot.value, res.snapshot.caret, "undo", false);
    };

    const performRedo = () => {
      const res = redoHistory(historyRef.current);
      if (!res) return;
      historyRef.current = res.state;
      applyingHistoryRef.current = res.snapshot.value !== value;
      applyValueImperatively(res.snapshot.value, res.snapshot.caret, "redo", false);
    };

    useImperativeHandle(
      ref,
      () => ({
        focus: () => {
          editorRef.current?.focus();
        },
        blur: () => {
          editorRef.current?.blur();
        },
        setCaretOffset: (offset: number) => {
          desiredCaretRef.current = offset;
          const el = editorRef.current;
          if (el && document.activeElement === el) {
            applyCaretOffset(el, offset);
            desiredCaretRef.current = null;
          }
        },
        focusAndSetCaret: (offset: number) => {
          desiredCaretRef.current = offset;
          const el = editorRef.current;
          if (!el) return;
          el.focus();
          applyCaretOffset(el, offset);
        },
        containsNode: (node: Node | null) => Boolean(node && editorRef.current?.contains(node)),
        setValueWithHistory: (nextValue: string, nextCaret: number, source: EditSource = "external") => {
          applyValueImperatively(nextValue, nextCaret, source, true);
        },
        resetHistory: (initialValue = "") => {
          historyRef.current = createUndoHistory(initialValue, initialValue.length);
        },
        getSelectionOffsets: () => (editorRef.current ? getSelectionOffsets(editorRef.current) : null),
      }),
      [value, segments, lookup],
    );

    useLayoutEffect(() => {
      const el = editorRef.current;
      if (!el || isComposingRef.current) return;

      if (resetKey !== lastResetKeyRef.current) {
        lastResetKeyRef.current = resetKey;
        historyRef.current = createUndoHistory(value, value.length);
      } else if (
        !applyingHistoryRef.current &&
        historyRef.current.stack[historyRef.current.index]?.value !== value
      ) {
        historyRef.current = pushUndoSnapshot(
          historyRef.current,
          value,
          desiredCaretRef.current ?? value.length,
          "external",
        );
      }
      applyingHistoryRef.current = false;

      const sig = chipSignature(segments);
      if (value === lastDomDraftRef.current && sig === lastDomChipSigRef.current) {
        if (desiredCaretRef.current !== null && document.activeElement === el) {
          applyCaretOffset(el, desiredCaretRef.current);
          desiredCaretRef.current = null;
        }
        return;
      }

      const wasFocused = document.activeElement === el;
      const existingCaret =
        desiredCaretRef.current ?? (wasFocused ? (getSelectionOffsets(el)?.end ?? value.length) : null);

      renderSegmentsToDom(el, value, segments);
      lastDomDraftRef.current = value;
      lastDomChipSigRef.current = sig;
      renderedChipKeysRef.current = chipKeySet(segments);

      if (wasFocused && existingCaret !== null) {
        applyCaretOffset(el, existingCaret);
      }
      desiredCaretRef.current = null;
    }, [value, segments, resetKey]);

    const syncFromDom = () => {
      const el = editorRef.current;
      if (!el) return;

      if (isComposingRef.current) {
        setHasComposingText((el.textContent?.replace(/\u200B/g, "").length ?? 0) > 0);
        return;
      }
      setHasComposingText(false);

      const sel = window.getSelection();
      const hasSel = Boolean(sel && sel.rangeCount > 0 && el.contains(sel.getRangeAt(0).startContainer));
      const range = hasSel ? sel!.getRangeAt(0) : null;
      const serialized = collectDomPartsAndOffsets(
        el,
        range ? range.startContainer : null,
        range ? range.startOffset : 0,
        range ? range.endContainer : null,
        range ? range.endOffset : 0,
      );

      const nextDraft = serialized.draft;
      const nextCaret = serialized.selEnd ?? nextDraft.length;

      const nextTrigger = getActiveSlashTriggerRange(nextDraft, nextCaret);
      const nextEffectiveTrigger =
        nextTrigger &&
        renderedChipKeysRef.current.has(
          `${nextTrigger.start}:${nextDraft.slice(nextTrigger.start, nextTrigger.end).toLowerCase()}`,
        )
          ? null
          : nextTrigger;

      const nextSegs = tokenizeDraftWithSlashCommands(nextDraft, lookup, nextEffectiveTrigger);
      const nextSig = chipSignature(nextSegs);
      const hasSentinel = el.querySelector('[data-sentinel="true"]') !== null;
      const hasUnmarkedBr = el.querySelector("br:not([data-newline]):not([data-sentinel])") !== null;
      const needsSentinel = nextDraft.length === 0 || nextDraft.endsWith("\n");
      const needsFullDomNormalize =
        nextSig !== lastDomChipSigRef.current ||
        serialized.hadBoundaryInsert ||
        hasUnmarkedBr ||
        el.querySelector("div, p") !== null ||
        (needsSentinel && !hasSentinel);

      lastDomDraftRef.current = nextDraft;

      if (needsFullDomNormalize) {
        renderSegmentsToDom(el, nextDraft, nextSegs);
        lastDomChipSigRef.current = nextSig;
        renderedChipKeysRef.current = chipKeySet(nextSegs);
        if (hasSel) {
          applyCaretOffset(el, nextCaret);
        }
      } else {
        if (hasSentinel && !needsSentinel) {
          el.querySelectorAll('br[data-sentinel="true"]').forEach((n) => n.remove());
        }
        renderedChipKeysRef.current = chipKeySet(nextSegs);
      }

      historyRef.current = pushUndoSnapshot(historyRef.current, nextDraft, nextCaret, "type");
      onChange(nextDraft, nextCaret, {
        onChipEdge: checkOnChipEdge(nextCaret, nextSegs),
        source: "type",
      });
    };

    const reportSelectionCursor = () => {
      const el = editorRef.current;
      if (!el || isComposingRef.current) return;
      const sel = getSelectionOffsets(el);
      if (!sel) return;
      onCursorChange(sel.end, { onChipEdge: checkOnChipEdge(sel.end, segments) });
    };

    const removeChipAt = (chip: Extract<DraftSegment, { type: "chip" }>) => {
      const { nextDraft, nextCaret } = removeSlashTokenRange(value, chip.start, chip.end);
      applyValueImperatively(nextDraft, nextCaret, "chip", true);
    };

    const handleRootBeforeInput = (e: ReactFormEvent<HTMLDivElement>) => {
      if (isComposingRef.current) return;
      const el = editorRef.current;
      if (!el) return;
      const inputType = (e.nativeEvent as InputEvent).inputType;

      if (inputType === "historyUndo") {
        e.preventDefault();
        performUndo();
        return;
      }

      if (inputType === "historyRedo") {
        e.preventDefault();
        performRedo();
        return;
      }

      if (inputType === "deleteContentBackward") {
        const sel = getSelectionOffsets(el);
        if (sel && sel.collapsed) {
          const targetChip = findChipForBackspace(sel.start, value, segments);
          if (targetChip) {
            e.preventDefault();
            removeChipAt(targetChip);
          }
        }
        return;
      }

      if (inputType === "insertParagraph" || inputType === "insertLineBreak") {
        e.preventDefault();
        if (!isMobile) {
          onSubmit?.();
          return;
        }
        const sel = getSelectionOffsets(el) ?? {
          start: value.length,
          end: value.length,
          collapsed: true,
        };
        const nextDraft = `${value.slice(0, sel.start)}\n${value.slice(sel.end)}`;
        const nextCaret = sel.start + 1;
        applyValueImperatively(nextDraft, nextCaret, "newline", true);
      }
    };

    const handleRootKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
      const mod = e.metaKey || e.ctrlKey;
      const lowerKey = e.key.toLowerCase();
      if (!e.nativeEvent.isComposing && !isComposingRef.current && mod && !e.altKey) {
        if (lowerKey === "z" && !e.shiftKey) {
          e.preventDefault();
          performUndo();
          return;
        }
        if (
          (lowerKey === "z" && e.shiftKey) ||
          (lowerKey === "y" && e.ctrlKey && !e.metaKey && !e.shiftKey)
        ) {
          e.preventDefault();
          performRedo();
          return;
        }
      }

      onKeyDown?.(e);
      if (e.defaultPrevented) return;
      if (e.nativeEvent.isComposing || isComposingRef.current) return;

      const el = editorRef.current;
      if (!el) return;

      if (e.key === "Backspace" || e.key === "Delete") {
        const sel = getSelectionOffsets(el);
        if (sel && sel.collapsed) {
          const targetChip =
            e.key === "Backspace"
              ? findChipForBackspace(sel.start, value, segments)
              : segments.find(
                  (s): s is Extract<DraftSegment, { type: "chip" }> =>
                    s.type === "chip" && s.start === sel.start,
                );
          if (targetChip) {
            e.preventDefault();
            removeChipAt(targetChip);
            return;
          }
        }
      }

      if (e.key === "Enter") {
        if (!e.shiftKey && !isMobile) {
          e.preventDefault();
          onSubmit?.();
          return;
        }
        e.preventDefault();
        const sel = getSelectionOffsets(el) ?? { start: value.length, end: value.length, collapsed: true };
        const nextDraft = `${value.slice(0, sel.start)}\n${value.slice(sel.end)}`;
        const nextCaret = sel.start + 1;
        applyValueImperatively(nextDraft, nextCaret, "newline", true);
      }
    };

    const handleRootPaste = (e: ReactClipboardEvent<HTMLDivElement>) => {
      const dt = e.clipboardData;
      if (!dt) return;

      const pastedFiles: File[] = [];
      if (dt.files && dt.files.length > 0) {
        for (const f of Array.from(dt.files)) {
          pastedFiles.push(f);
        }
      } else if (dt.items) {
        for (const item of Array.from(dt.items)) {
          if (item.kind === "file") {
            const f = item.getAsFile();
            if (f) pastedFiles.push(f);
          }
        }
      }
      if (pastedFiles.length > 0) {
        e.preventDefault();
        onPasteFiles?.(pastedFiles);
        return;
      }

      e.preventDefault();
      const rawText = dt.getData("text/plain");
      if (!rawText) return;
      const text = rawText.replace(/\r\n?/g, "\n");
      const el = editorRef.current;
      const sel = el ? getSelectionOffsets(el) : null;
      const start = sel?.start ?? value.length;
      const end = sel?.end ?? value.length;
      const nextDraft = `${value.slice(0, start)}${text}${value.slice(end)}`;
      const nextCaret = start + text.length;
      applyValueImperatively(nextDraft, nextCaret, "paste", true);
    };

    const showPlaceholder = value.length === 0 && !hasComposingText;

    return (
      <div className={cn("relative overflow-y-auto overscroll-contain [transform:translateZ(0)]", scrollClassName)}>
        {showPlaceholder && (
          <div
            aria-hidden="true"
            className={cn(
              "pointer-events-none select-none absolute inset-0 text-zinc-500 truncate",
              className,
            )}
          >
            {placeholder}
          </div>
        )}
        <div
          ref={editorRef}
          contentEditable
          role={comboboxId ? "combobox" : "textbox"}
          aria-multiline="true"
          aria-label={ariaLabel ?? "Nhập tin nhắn"}
          aria-autocomplete={comboboxId ? "list" : undefined}
          aria-expanded={expanded}
          aria-controls={expanded ? comboboxId : undefined}
          aria-activedescendant={expanded ? activeDescendantId : undefined}
          enterKeyHint={enterKeyHint}
          suppressContentEditableWarning
          onBeforeInput={handleRootBeforeInput}
          onInput={syncFromDom}
          onCompositionStart={() => {
            isComposingRef.current = true;
            if (editorRef.current) editorRef.current.dataset.composing = "true";
          }}
          onCompositionEnd={() => {
            isComposingRef.current = false;
            if (editorRef.current) delete editorRef.current.dataset.composing;
            syncFromDom();
          }}
          onClick={reportSelectionCursor}
          onKeyUp={reportSelectionCursor}
          onKeyDown={handleRootKeyDown}
          onPaste={handleRootPaste}
          onBlur={onBlur}
          className={cn(
            // The outer composer shell owns the :focus-within ring.
            "relative z-[1] whitespace-pre-wrap break-words text-zinc-100 caret-zinc-100 outline-none focus:outline-none",
            className,
          )}
        />
      </div>
    );
  },
);
