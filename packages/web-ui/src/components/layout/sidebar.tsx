'use client';

import { useRouter, usePathname } from 'next/navigation';
import { type MouseEvent } from 'react';
import Image from 'next/image';
import { useQuery } from '@tanstack/react-query';
import { Sidebar as DSSidebar, NavItem, NavSection } from '@ship-it-ui/ui';
import { type GlyphName, IconGlyph } from '@ship-it-ui/icons';
import { useUIStore } from '@/stores/ui-store';
import { hasCapability, useCurrentUser } from '@/lib/current-user';
import { useAiStatus, useApprovals } from '@/lib/hooks/use-agents';
import { fetchReconciliationStats, type ReconciliationStats } from '@/lib/api';

interface NavLink {
  label: string;
  href: string;
  glyph: GlyphName;
  /** Optional trailing badge — e.g., 'P2' for Phase 2. */
  badge?: string;
  /** Other path prefixes this entry is active for (pages with no entry of their own). */
  also?: ReadonlyArray<string>;
  /** Only render for admins. Cosmetic — the routes are server-gated too. */
  adminOnly?: boolean;
}

interface NavGroup {
  label?: string;
  items: NavLink[];
}

export const NAV_GROUPS: ReadonlyArray<NavGroup> = [
  {
    items: [{ label: 'Home', href: '/', glyph: 'home' }],
  },
  {
    label: 'Explore',
    items: [
      { label: 'Graph Explorer', href: '/explore', glyph: 'graph' },
      // Raw Cypher reads everything in the graph; POST /api/query is admin-only.
      { label: 'Query Playground', href: '/explore/query', glyph: 'cmd', adminOnly: true },
    ],
  },
  {
    // Everything AI lives here: our own agents (Ask, Agents, Workflows,
    // Activity, Tools) and the surface for other people's (MCP Access).
    // 'Soon' marks entries whose page is still a placeholder.
    label: 'AI',
    items: [
      { label: 'Ask', href: '/ai/ask', glyph: 'ask' },
      { label: 'Agents', href: '/ai/agents', glyph: 'bot' },
      { label: 'Workflows', href: '/ai/workflows', glyph: 'workflow', badge: 'Soon' },
      // A run's page (/ai/runs/<id>) belongs to Activity.
      {
        label: 'Activity',
        href: '/ai/activity',
        glyph: 'activity',
        also: ['/ai/runs'],
      },
      { label: 'Tools', href: '/ai/tools', glyph: 'package', badge: 'Soon' },
      // 'server', not 'sparkle': 'ask' and 'sparkle' are the same icon, and a
      // collapsed group must show distinct icons.
      { label: 'MCP Access', href: '/ai/mcp', glyph: 'server' },
    ],
  },
  {
    label: 'Catalog',
    items: [
      { label: 'Entities', href: '/catalog', glyph: 'document' },
      { label: 'Team Dashboard', href: '/catalog/teams', glyph: 'person' },
    ],
  },
  {
    label: 'Configure',
    items: [
      { label: 'Connector Hub', href: '/connectors', glyph: 'bolt' },
      { label: 'Schema Editor', href: '/configure/schema', glyph: 'schema' },
    ],
  },
  {
    label: 'Operations',
    items: [
      { label: 'Incident Mode', href: '/incidents', glyph: 'incident' },
      { label: 'Claim Explorer', href: '/operations/claims', glyph: 'check' },
      {
        label: 'Reconciliation',
        href: '/operations/reconciliation',
        glyph: 'graph',
      },
    ],
  },
  {
    label: 'Admin',
    items: [
      { label: 'Audit Log', href: '/admin/audit', glyph: 'file' },
      { label: 'Access Control', href: '/admin/access', glyph: 'shield' },
      { label: 'Settings', href: '/admin/settings', glyph: 'settings', adminOnly: true },
    ],
  },
];

/**
 * Pick the single nav entry that should be highlighted for the current path.
 *
 * Strategy: longest-prefix wins. For `/explore/query`, both `/explore` and
 * `/explore/query` match (one by prefix, one exactly), but the longer href —
 * `/explore/query` — beats the shorter so only Query Playground highlights.
 * `/` is special-cased: it only matches when the path is exactly `/`.
 *
 * Returns the matching href, or `null` if nothing matches.
 */
function pickActiveHref(
  pathname: string,
  links: ReadonlyArray<Pick<NavLink, 'href' | 'also'>>,
): string | null {
  const under = (prefix: string) => pathname === prefix || pathname.startsWith(prefix + '/');
  let best: { href: string; length: number } | null = null;
  for (const link of links) {
    const prefixes = link.href === '/' ? [] : [link.href, ...(link.also ?? [])];
    const matched = link.href === '/' && pathname === '/' ? ['/'] : prefixes.filter(under);
    for (const prefix of matched) {
      if (!best || prefix.length > best.length) best = { href: link.href, length: prefix.length };
    }
  }
  return best?.href ?? null;
}

function SidebarNavItem({
  href,
  label,
  glyph,
  badge,
  collapsed,
  active,
}: {
  href: string;
  label: string;
  glyph: GlyphName;
  badge?: string;
  collapsed: boolean;
  active: boolean;
}) {
  const router = useRouter();

  const handleClick = (e: MouseEvent<HTMLAnchorElement>) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
    e.preventDefault();
    router.push(href);
  };

  if (collapsed) {
    return (
      <a
        href={href}
        onClick={handleClick}
        aria-current={active ? 'page' : undefined}
        aria-label={label}
        title={label}
        className={
          'focus-visible:ring-accent-dim grid h-10 w-10 cursor-pointer place-items-center rounded-sm transition-colors duration-(--duration-micro) outline-none focus-visible:ring-[3px] ' +
          (active
            ? 'bg-accent-dim text-accent'
            : 'text-text-muted hover:text-text hover:bg-panel-2')
        }
      >
        <IconGlyph name={glyph} size={20} />
      </a>
    );
  }

  return (
    <NavItem
      href={href}
      icon={<IconGlyph name={glyph} size={14} />}
      label={label}
      active={active}
      badge={badge}
      onClick={handleClick}
      aria-label={label}
    />
  );
}

export function Sidebar() {
  const { sidebarCollapsed, toggleSidebar } = useUIStore();
  const pathname = usePathname();
  // Fails closed: while identity loads `role` is '' so admin-only items stay
  // hidden until we know the user is an admin.
  const user = useCurrentUser();
  const isAdmin = user.role === 'admin';
  // Approvals waiting for a person show on Activity. Only asked for by someone
  // who can read agents, and once agent definitions are available.
  const canReadAgents = hasCapability(user, 'agents:read');
  const aiStatus = useAiStatus(canReadAgents);
  const waiting = useApprovals({
    status: 'pending',
    limit: 1,
    enabled: canReadAgents && aiStatus.data?.definitionsAvailable === true,
    refetchInterval: 30_000,
  });
  const waitingCount = canReadAgents ? (waiting.data?.total ?? 0) : 0;
  const width = sidebarCollapsed ? 64 : 240;

  const { data: reconStats } = useQuery<ReconciliationStats>({
    queryKey: ['reconciliation-stats'],
    queryFn: fetchReconciliationStats,
    // 30s polling: the queue grows organically as connectors sync; a stale
    // count for 30s is fine, but a stale count for hours misleads operators.
    refetchInterval: 30_000,
    staleTime: 30_000,
  });
  const pendingCount = reconStats?.pending ?? 0;

  // Drop admin-only entries for non-admins, then override the Reconciliation
  // nav entry's badge with the pending count when it's non-zero — otherwise
  // keep the static "P2" so users know it's gated.
  const decoratedGroups = NAV_GROUPS.map((g) => ({
    ...g,
    items: g.items
      .filter((item) => !item.adminOnly || isAdmin)
      .map((item) =>
        item.href === '/operations/reconciliation' && pendingCount > 0
          ? { ...item, badge: String(pendingCount) }
          : item.href === '/ai/activity' && waitingCount > 0
            ? { ...item, badge: String(waitingCount) }
            : item,
      ),
  }))
    // A group whose items all got filtered out shouldn't render a bare label.
    .filter((g) => g.items.length > 0);

  const activeHref = pickActiveHref(
    pathname,
    decoratedGroups.flatMap((g) => g.items),
  );

  const labeledGroups = decoratedGroups.filter((g) => g.label);

  return (
    <DSSidebar width={width} className="gap-3">
      <BrandHeader collapsed={sidebarCollapsed} />
      <nav
        className={
          sidebarCollapsed
            ? 'flex flex-1 flex-col items-center gap-2 overflow-y-auto'
            : 'flex flex-1 flex-col gap-3 overflow-y-auto'
        }
      >
        {decoratedGroups.map((group, i) => {
          const isLastLabeled = group.label === labeledGroups[labeledGroups.length - 1]?.label;
          return (
            <GroupBlock
              key={i}
              group={group}
              collapsed={sidebarCollapsed}
              activeHref={activeHref}
              showDivider={sidebarCollapsed && !!group.label && !isLastLabeled}
            />
          );
        })}
      </nav>
      <CollapseButton collapsed={sidebarCollapsed} onToggle={toggleSidebar} />
    </DSSidebar>
  );
}

function BrandHeader({ collapsed }: { collapsed: boolean }) {
  return (
    <div
      className={
        collapsed
          ? 'border-border flex items-center justify-center border-b pb-3'
          : 'border-border flex items-center gap-2 border-b pb-3'
      }
    >
      <Image
        src="/ShipItLogo.png"
        alt="ShipIt-AI"
        width={32}
        height={32}
        priority
        className="h-8 w-8 shrink-0 rounded-md object-cover"
      />
      {!collapsed && (
        <span className="text-text text-[14px] font-semibold tracking-tight">ShipIt-AI</span>
      )}
    </div>
  );
}

function GroupBlock({
  group,
  collapsed,
  activeHref,
  showDivider,
}: {
  group: NavGroup;
  collapsed: boolean;
  activeHref: string | null;
  showDivider: boolean;
}) {
  const renderItem = (item: NavLink) => (
    <SidebarNavItem
      key={item.href}
      href={item.href}
      label={item.label}
      glyph={item.glyph}
      badge={item.badge}
      collapsed={collapsed}
      active={item.href === activeHref}
    />
  );

  if (collapsed) {
    return (
      <div className="flex w-full flex-col items-center gap-1">
        {group.items.map(renderItem)}
        {showDivider && (
          <span aria-hidden className="bg-border my-1 h-px w-6 rounded-full opacity-70" />
        )}
      </div>
    );
  }
  if (!group.label) {
    return <div className="flex flex-col gap-[2px]">{group.items.map(renderItem)}</div>;
  }
  return <NavSection label={group.label}>{group.items.map(renderItem)}</NavSection>;
}

function CollapseButton({ collapsed, onToggle }: { collapsed: boolean; onToggle: () => void }) {
  return (
    <div className="border-border border-t pt-2">
      <button
        type="button"
        onClick={onToggle}
        aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
        className="text-text-muted hover:text-text hover:bg-panel-2 focus-visible:ring-accent-dim flex w-full items-center justify-center gap-2 rounded-xs px-2 py-[6px] text-[12px] outline-none focus-visible:ring-[3px]"
      >
        <span aria-hidden className="font-mono text-[11px]">
          {collapsed ? '›' : '‹'}
        </span>
        {!collapsed && <span>Collapse</span>}
      </button>
    </div>
  );
}
