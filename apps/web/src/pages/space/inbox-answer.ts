/**
 * Fork (FORK.md 1.60): whether a card takes an answer typed in his own words. A change of
 * direction or a parked workstream maps his words to no action: they go to the asking agent's
 * chat, so without an agent only the options can answer it. Every other card takes them.
 */
export function cardTakesTypedAnswer(item: {
  kind: string;
  blockKind?: string | null | undefined;
  askers: ReadonlyArray<{ botId?: string | null | undefined }>;
}): boolean {
  if (item.kind === "chat") return false;
  if (item.askers.some((asker) => asker.botId)) return true;
  return !(item.kind === "direction" || item.blockKind === "parked_workstream");
}
