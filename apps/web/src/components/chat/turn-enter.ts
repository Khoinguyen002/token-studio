export interface TurnEnterTrackerState {
  sessionId: string | null;
  turnIds: string[];
}

/**
 * Decide which turns should play the "expand in" animation on this render.
 *
 * Only turns appended at the end of the *same* session (i.e. a live submit or
 * a queued turn that starts running) are animated. History hydration, session
 * switches, "load older turns" prepends and optimistic->server id reconciliation
 * all return an empty list so old messages never animate again.
 */
export function resolveLiveEnterTurnIds(
  prev: TurnEnterTrackerState,
  next: TurnEnterTrackerState,
  draftSessionId: string,
): string[] {
  const nextSessionId = next.sessionId;
  if (!nextSessionId) return [];
  const nextIds = next.turnIds;

  if (prev.sessionId === nextSessionId) {
    if (nextIds.length <= prev.turnIds.length) return [];
    // Prepended older turns shift the list, so the previous ids are not a prefix.
    const appended = prev.turnIds.every((id, index) => nextIds[index] === id);
    if (!appended) return [];
    const known = new Set(prev.turnIds);
    return nextIds.slice(prev.turnIds.length).filter((id) => !known.has(id));
  }

  // First message sent from the draft composer turns the draft into a real
  // session holding one optimistic turn (`opt-...`) — that one is live.
  if (
    prev.sessionId === draftSessionId &&
    prev.turnIds.length === 0 &&
    nextIds.length === 1 &&
    nextIds[0]!.startsWith("opt-")
  ) {
    return [nextIds[0]!];
  }

  return [];
}
