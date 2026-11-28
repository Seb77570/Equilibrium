import { Folder, FileText, SquareTerminal } from 'lucide-react';
import { ProjectAlias, aliasKind } from '@/lib/aliases';

// One icon per alias kind, shared by the dashboard card and the sidebar menu.
export default function AliasIcon({ alias, size, className }: { alias: ProjectAlias; size: number; className?: string }) {
  const kind = aliasKind(alias);
  if (kind === 'command') return <SquareTerminal size={size} className={className} />;
  if (kind === 'folder') return <Folder size={size} className={className} />;
  return <FileText size={size} className={className} />;
}
