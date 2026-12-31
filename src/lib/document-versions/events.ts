// What a replacement does to the rest of an envelope's audit trail. What
// someone did with an earlier document, such as agree to sign
// electronically, says nothing of the one it has now.

/** The events about the document an envelope has now. */
export function sinceLastReplacement<Event extends { event: string }>(
  events: readonly Event[],
): readonly Event[] {
  return events.slice(
    events.findLastIndex(({ event }) => event === "document_replaced") + 1,
  );
}

/** The same in SQL, for a row of audit_events under the name given. */
export function sinceLastReplacementSql(row: string): string {
  return `COALESCE(${row}.sequence, 0) >= COALESCE((
            SELECT max(replaced.sequence) FROM audit_events replaced
            WHERE replaced.envelope_id = ${row}.envelope_id
              AND replaced.event = 'document_replaced'
          ), 0)`;
}

/** Webhooks are about envelopes that were sent, so a draft's is not told. */
export function isReplacementOfDraft(
  event: string,
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  return event === "document_replaced" && metadata?.whileSent !== true;
}
