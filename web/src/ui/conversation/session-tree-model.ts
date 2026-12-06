import type { SessionTreeNodeView } from "../../../../src/contracts/bridge-contract.ts";

export type TreeFilterMode = "default" | "no-tools" | "user-only" | "labeled-only" | "all";

export const TREE_FILTER_MODES: readonly TreeFilterMode[] = [
  "default",
  "no-tools",
  "user-only",
  "labeled-only",
  "all",
];

export interface TreeGutter {
  position: number;
  show: boolean;
}

export interface FlatTreeRow {
  node: SessionTreeNodeView;
  indent: number;
  showConnector: boolean;
  isLast: boolean;
  gutters: TreeGutter[];
  isActivePath: boolean;
  isLeaf: boolean;
  hasChildren: boolean;
  folded: boolean;
  hiddenCount: number;
}

export function buildActivePath(roots: readonly SessionTreeNodeView[], currentLeafId: string | null): Set<string> {
  const active = new Set<string>();
  if (!currentLeafId) return active;
  const parentMap = new Map<string, string | null>();
  const stack: SessionTreeNodeView[] = [...roots];
  while (stack.length > 0) {
    const node = stack.pop()!;
    parentMap.set(node.id, node.parentId);
    for (const child of node.children) stack.push(child);
  }
  let cursor: string | null = currentLeafId;
  while (cursor !== null) {
    active.add(cursor);
    cursor = parentMap.get(cursor) ?? null;
  }
  return active;
}

export function countTreeLeaves(roots: readonly SessionTreeNodeView[]): number {
  let count = 0;
  const stack: SessionTreeNodeView[] = [...roots];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.children.length === 0) count++;
    else for (const child of node.children) stack.push(child);
  }
  return count;
}

export function findNearestVisibleId(
  roots: readonly SessionTreeNodeView[],
  targetId: string | null,
  visibleRows: readonly FlatTreeRow[],
): string | null {
  if (visibleRows.length === 0) return null;
  if (!targetId) return visibleRows.at(-1)?.node.id ?? null;
  const visibleSet = new Set(visibleRows.map((row) => row.node.id));
  if (visibleSet.has(targetId)) return targetId;

  const parentMap = new Map<string, string | null>();
  const stack: SessionTreeNodeView[] = [...roots];
  while (stack.length > 0) {
    const node = stack.pop()!;
    parentMap.set(node.id, node.parentId);
    for (const child of node.children) stack.push(child);
  }
  let cursor: string | null = targetId;
  while (cursor !== null) {
    if (visibleSet.has(cursor)) return cursor;
    cursor = parentMap.get(cursor) ?? null;
  }
  return visibleRows.at(-1)?.node.id ?? null;
}

function matchesFilter(node: SessionTreeNodeView, filterMode: TreeFilterMode, currentLeafId: string | null): boolean {
  if (filterMode === "all") return true;
  if (filterMode === "user-only") return node.kind === "user";
  if (filterMode === "labeled-only") return node.label !== undefined;
  if (node.id === currentLeafId && !node.settingsOnly) return true;
  if (filterMode === "no-tools") return !node.settingsOnly && node.kind !== "tool";
  return !node.settingsOnly;
}

function searchableText(node: SessionTreeNodeView): string {
  const parts: string[] = [node.kind, node.text];
  if (node.fullText) parts.push(node.fullText);
  if (node.toolName) parts.push(node.toolName);
  if (node.label) parts.push(node.label);
  return parts.join(" ").toLocaleLowerCase();
}

function matchesSearch(node: SessionTreeNodeView, tokens: readonly string[]): boolean {
  if (tokens.length === 0) return true;
  const text = searchableText(node);
  return tokens.every((token) => text.includes(token));
}

interface VisibleNode {
  node: SessionTreeNodeView;
  children: VisibleNode[];
  hasActiveLeaf: boolean;
  totalDescendants: number;
}

function buildVisibleForest(
  nodes: readonly SessionTreeNodeView[],
  filterMode: TreeFilterMode,
  tokens: readonly string[],
  currentLeafId: string | null,
  activeSet: ReadonlySet<string>,
): VisibleNode[] {
  const out: VisibleNode[] = [];
  for (const node of nodes) {
    const children = buildVisibleForest(node.children, filterMode, tokens, currentLeafId, activeSet);
    if (matchesFilter(node, filterMode, currentLeafId) && matchesSearch(node, tokens)) {
      const hasActiveLeaf = activeSet.has(node.id) || children.some((child) => child.hasActiveLeaf);
      const totalDescendants = children.reduce((sum, child) => sum + 1 + child.totalDescendants, 0);
      out.push({ node, children, hasActiveLeaf, totalDescendants });
    } else {
      out.push(...children);
    }
  }
  return out;
}

function prioritizeActive(nodes: readonly VisibleNode[]): VisibleNode[] {
  const prioritized: VisibleNode[] = [];
  const rest: VisibleNode[] = [];
  for (const item of nodes) {
    if (item.hasActiveLeaf) prioritized.push(item);
    else rest.push(item);
  }
  return [...prioritized, ...rest];
}

/**
 * Flatten the visible session tree using Pi CLI's compressed indentation rules:
 * - Single-child chains stay flat so deep conversations do not drift right.
 * - Only real branch points (multiple visible children) indent and show connectors.
 * - Branches containing the current leaf are prioritized first at every fork.
 */
export function flattenSessionTree(
  roots: readonly SessionTreeNodeView[],
  currentLeafId: string | null,
  options: {
    filterMode: TreeFilterMode;
    searchQuery: string;
    foldedIds: ReadonlySet<string>;
  },
): FlatTreeRow[] {
  const tokens = options.searchQuery.trim().toLocaleLowerCase().split(/\s+/u).filter(Boolean);
  const activeSet = buildActivePath(roots, currentLeafId);
  const visibleRoots = prioritizeActive(buildVisibleForest(roots, options.filterMode, tokens, currentLeafId, activeSet));
  if (visibleRoots.length === 0) return [];
  const rows: FlatTreeRow[] = [];
  const multipleRoots = visibleRoots.length > 1;

  function walk(
    item: VisibleNode,
    indent: number,
    justBranched: boolean,
    showConnector: boolean,
    isLast: boolean,
    gutters: TreeGutter[],
    isVirtualRootChild: boolean,
  ): void {
    const folded = options.foldedIds.has(item.node.id);
    const hasChildren = item.children.length > 0;
    const connectorDisplayed = showConnector && !isVirtualRootChild;

    rows.push({
      node: item.node,
      indent: multipleRoots ? Math.max(0, indent - 1) : indent,
      showConnector: connectorDisplayed,
      isLast,
      gutters,
      isActivePath: activeSet.has(item.node.id),
      isLeaf: item.node.id === currentLeafId,
      hasChildren,
      folded,
      hiddenCount: folded ? item.totalDescendants : 0,
    });

    if (folded || !hasChildren) return;

    const orderedChildren = prioritizeActive(item.children);
    const multipleChildren = orderedChildren.length > 1;
    let childIndent: number;
    if (multipleChildren) childIndent = indent + 1;
    else if (justBranched && indent > 0) childIndent = indent + 1;
    else childIndent = indent;

    const displayIndent = multipleRoots ? Math.max(0, indent - 1) : indent;
    const connectorPosition = Math.max(0, displayIndent - 1);
    const childGutters = connectorDisplayed
      ? [...gutters, { position: connectorPosition, show: !isLast }]
      : gutters;

    orderedChildren.forEach((child, index) => {
      walk(
        child,
        childIndent,
        multipleChildren,
        multipleChildren,
        index === orderedChildren.length - 1,
        childGutters,
        false,
      );
    });
  }

  visibleRoots.forEach((root, index) => {
    walk(
      root,
      multipleRoots ? 1 : 0,
      multipleRoots,
      multipleRoots,
      index === visibleRoots.length - 1,
      [],
      multipleRoots,
    );
  });

  return rows;
}
