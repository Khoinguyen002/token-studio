import type { StoredTurn, TurnWidget, TurnWidgetOptionItem } from "@studio/protocol";

export function extractTurnWidgets(turn: Pick<StoredTurn, "blocks">): TurnWidget[] {
  const seen = new Set<string>();
  const widgets: TurnWidget[] = [];
  for (const block of turn.blocks ?? []) {
    if (block.type !== "widget" || seen.has(block.widget.id)) continue;
    seen.add(block.widget.id);
    widgets.push(block.widget);
  }
  return widgets;
}

export function sanitizeWidgetUrl(url?: string): string | null {
  if (!url) return null;
  try {
    const { protocol } = new URL(url);
    return protocol === "https:" || protocol === "http:" ? url.trim() : null;
  } catch {
    return null;
  }
}

export function findPickedOptionIndex(options: TurnWidgetOptionItem[], nextTurnPrompt?: string): number {
  const prompt = nextTurnPrompt?.trim();
  return prompt ? options.findIndex((o) => (o.prompt ?? o.label).trim() === prompt) : -1;
}
