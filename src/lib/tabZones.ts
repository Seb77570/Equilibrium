import type { TabConfig } from '@/app/store/workspaceStore';

// A pane's tab strip is split into zones by tab kind: AI conversations (the
// Claude terminals we launched, plus the AI dashboard) on the left, plain
// terminals in the middle, browsers on the right. The zone is derived from the
// tab itself — never from where it was dropped — so an AI tab cannot end up in
// the terminal zone: the "lock" holds by construction.
export type TabZone = 'ai' | 'term' | 'web';

export const ZONE_ORDER: TabZone[] = ['ai', 'term', 'web'];

export function tabZone(tab: Pick<TabConfig, 'type' | 'agentSessionId'>): TabZone {
  if (tab.type === 'ai-dashboard' || (tab.type === 'terminal' && tab.agentSessionId)) return 'ai';
  if (tab.type === 'terminal') return 'term';
  return 'web';
}

/** `tabIds` in the order the strip shows them: zone by zone, each tab keeping
 *  its relative order inside its zone. */
export function zoneOrdered(tabIds: string[], allTabs: Record<string, TabConfig>): string[] {
  return ZONE_ORDER.flatMap((z) => tabIds.filter((id) => allTabs[id] && tabZone(allTabs[id]) === z));
}
