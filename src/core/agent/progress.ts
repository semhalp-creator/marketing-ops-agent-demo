/**
 * Human-readable progress labels for tool calls ("Querying CAC by ad set, last 14 days…"),
 * shared by the CLI and the web UI.
 */
export function describeCall(name: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  const p = i.period as { preset?: string; n?: number; month?: string; from?: string; to?: string } | undefined;
  const period = p
    ? p.preset === 'custom'
      ? `${p.from}–${p.to}`
      : `${p.preset?.replace(/_/g, ' ')}${p.n ? ` ${p.n}` : ''}${p.month ? ` ${p.month}` : ''}`
    : '';
  const filters = i.filters && typeof i.filters === 'object' ? Object.values(i.filters as Record<string, unknown>).flat().join(', ') : '';
  switch (name) {
    case 'get_metrics':
      return `Querying ${(i.metrics as string[] | undefined)?.join(', ') ?? 'metrics'}${i.groupBy ? ` by ${(i.groupBy as string[]).join(' × ')}` : ''}${filters ? ` (${filters})` : ''}${period ? `, ${period}` : ''}…`;
    case 'explain_change':
      return i.mode === 'between_groups'
        ? `Comparing ${(i.groups as { a?: string; b?: string } | undefined)?.a ?? 'A'} vs ${(i.groups as { b?: string } | undefined)?.b ?? 'B'} on ${i.metric}…`
        : `Explaining the change in ${i.metric}${period ? ` (${period})` : ''}…`;
    case 'creative_scorecard':
      return `Scoring creatives${i.ad ? ` (${i.ad})` : i.country ? ` (${i.country})` : i.channel ? ` (${i.channel})` : ''}…`;
    case 'list_entities':
      return `Looking up ${i.kind}…`;
    case 'run_sql':
      return 'Running a custom query…';
    case 'teach_term':
      return `Saving "${i.term}" to team vocabulary…`;
    case 'escalate_to_analyst':
      return 'Sending to the analyst…';
    default:
      return `${name}…`;
  }
}
