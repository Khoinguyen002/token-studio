export function museRemainingPct(percentUsed: number): number {
  return Math.max(0, Math.min(100, Math.round(100 - percentUsed)));
}

export function formatMuseRemaining(remainingPct: number, topupLabel?: string | null): string {
  const tokens = topupLabel?.match(/\(\d[\d.,]*\s*[KMBT]?\s+tokens? left\)\s*$/i)?.[0].trim();
  return `${remainingPct}% còn${tokens ? " " + tokens : ""}`;
}
