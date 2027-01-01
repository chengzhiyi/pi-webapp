import { expect, type Page } from "@playwright/test";

export interface DomIdentityTarget {
  /** Human-readable label shown in failure messages. */
  label: string;
  /** CSS selector matching the live node(s) to preserve across the window. */
  selector: string;
  /** Require at least this many matching elements when capturing (default: 1). */
  minCount?: number;
}

export interface DomStabilityReport {
  capturedCount: number;
  disconnected: Array<{ label: string; selector: string; index: number }>;
  replaced: Array<{ label: string; selector: string; index: number }>;
  removedTargetEvents: Array<{ label: string; tag: string; detail: string }>;
  stylesheetRemovals: string[];
  stylesheetAdditions: string[];
}

export interface DomIdentityGuard {
  /** Inspect current stability without disconnecting the MutationObserver. */
  inspect(): Promise<DomStabilityReport>;
  /** Assert every captured node remained connected, unreplaced, and free of stylesheet churn. */
  assertStable(context?: string): Promise<DomStabilityReport>;
  /** Disconnect observers and clean up page-side references. */
  dispose(): Promise<void>;
}

interface PageGuardRecord {
  targets: Array<{ label: string; selector: string; nodes: Element[] }>;
  removedTargetEvents: Array<{ label: string; tag: string; detail: string }>;
  stylesheetRemovals: string[];
  stylesheetAdditions: string[];
  observers: MutationObserver[];
}

type GuardRegistry = Map<string, PageGuardRecord>;

declare global {
  interface Window {
    __piQuiescenceGuards?: GuardRegistry;
  }
}

/**
 * Captures live DOM node references + installs MutationObservers on `document.head`
 * and `document.body` so even a 20–50ms transient unmount/remount or stylesheet
 * pull-and-reinsert is deterministically detected.
 */
export async function createDomIdentityGuard(
  page: Page,
  targets: readonly DomIdentityTarget[],
  options: { watchStylesheets?: boolean } = {},
): Promise<DomIdentityGuard> {
  const watchStylesheets = options.watchStylesheets ?? true;
  const guardId = `guard-${Date.now()}-${Math.random().toString(36).slice(2)}`;

  const capturedCount = await page.evaluate(
    ({ id, targetSpecs, monitorStyles }) => {
      const registry: GuardRegistry = window.__piQuiescenceGuards ?? new Map();
      window.__piQuiescenceGuards = registry;

      const captured: Array<{ label: string; selector: string; nodes: Element[] }> = [];
      const trackedNodes = new Map<Node, string>();

      for (const spec of targetSpecs) {
        const nodes = Array.from(document.querySelectorAll(spec.selector));
        const minCount = spec.minCount ?? 1;
        if (nodes.length < minCount) {
          throw new Error(
            `DomIdentityGuard(${spec.label}): expected at least ${minCount} node(s) for "${spec.selector}", found ${nodes.length}`,
          );
        }
        captured.push({ label: spec.label, selector: spec.selector, nodes });
        for (const node of nodes) {
          trackedNodes.set(node, spec.label);
        }
      }

      if (monitorStyles) {
        const styleLinks = Array.from(document.head.querySelectorAll('link[rel="stylesheet"]'));
        captured.push({ label: "head:stylesheets", selector: 'head > link[rel="stylesheet"]', nodes: styleLinks });
        for (const link of styleLinks) {
          trackedNodes.set(link, "head:stylesheets");
        }
      }

      const record: PageGuardRecord = {
        targets: captured,
        removedTargetEvents: [],
        stylesheetRemovals: [],
        stylesheetAdditions: [],
        observers: [],
      };

      const checkRemovedSubtree = (removed: Node) => {
        const directLabel = trackedNodes.get(removed);
        if (directLabel) {
          const el = removed instanceof Element ? removed : null;
          record.removedTargetEvents.push({
            label: directLabel,
            tag: el?.tagName ?? removed.nodeName,
            detail: el?.getAttribute("href") ?? el?.getAttribute("data-plugin-package") ?? el?.getAttribute("aria-label") ?? "",
          });
          return;
        }
        if (removed instanceof Element) {
          for (const [tracked, label] of trackedNodes) {
            if (removed.contains(tracked)) {
              const el = tracked instanceof Element ? tracked : null;
              record.removedTargetEvents.push({
                label,
                tag: el?.tagName ?? tracked.nodeName,
                detail: `ancestor <${removed.tagName.toLowerCase()}> removed`,
              });
            }
          }
        }
      };

      const bodyObserver = new MutationObserver((mutations) => {
        for (const mutation of mutations) {
          for (const node of mutation.removedNodes) {
            checkRemovedSubtree(node);
          }
        }
      });
      bodyObserver.observe(document.body, { childList: true, subtree: true });
      record.observers.push(bodyObserver);

      if (monitorStyles) {
        const headObserver = new MutationObserver((mutations) => {
          for (const mutation of mutations) {
            for (const node of mutation.removedNodes) {
              checkRemovedSubtree(node);
              if (node instanceof HTMLLinkElement && node.rel.toLowerCase() === "stylesheet") {
                record.stylesheetRemovals.push(node.getAttribute("href") ?? node.href);
              }
            }
            for (const node of mutation.addedNodes) {
              if (node instanceof HTMLLinkElement && node.rel.toLowerCase() === "stylesheet") {
                record.stylesheetAdditions.push(node.getAttribute("href") ?? node.href);
              }
            }
          }
        });
        headObserver.observe(document.head, { childList: true, subtree: true });
        record.observers.push(headObserver);
      }

      registry.set(id, record);
      return trackedNodes.size;
    },
    { id: guardId, targetSpecs: targets, monitorStyles: watchStylesheets },
  );

  const inspect = async (): Promise<DomStabilityReport> => {
    return page.evaluate((id) => {
      const record = window.__piQuiescenceGuards?.get(id);
      if (!record) throw new Error(`DomIdentityGuard ${id} has already been disposed`);
      const disconnected: DomStabilityReport["disconnected"] = [];
      const replaced: DomStabilityReport["replaced"] = [];
      let total = 0;
      for (const entry of record.targets) {
        const current = Array.from(document.querySelectorAll(entry.selector));
        for (let index = 0; index < entry.nodes.length; index += 1) {
          total += 1;
          const node = entry.nodes[index]!;
          if (!node.isConnected) {
            disconnected.push({ label: entry.label, selector: entry.selector, index });
          } else if (!current.includes(node)) {
            replaced.push({ label: entry.label, selector: entry.selector, index });
          }
        }
      }
      return {
        capturedCount: total,
        disconnected,
        replaced,
        removedTargetEvents: [...record.removedTargetEvents],
        stylesheetRemovals: [...record.stylesheetRemovals],
        stylesheetAdditions: [...record.stylesheetAdditions],
      };
    }, guardId);
  };

  const assertStable = async (context = "DOM stability"): Promise<DomStabilityReport> => {
    const report = await inspect();
    expect(report.capturedCount, `${context}: guard must capture at least one node`).toBeGreaterThan(0);
    expect(report.disconnected, `${context}: captured nodes disconnected`).toEqual([]);
    expect(report.replaced, `${context}: captured nodes were replaced/remounted`).toEqual([]);
    expect(report.removedTargetEvents, `${context}: transient DOM removal observed`).toEqual([]);
    expect(report.stylesheetRemovals, `${context}: stylesheet <link> removed`).toEqual([]);
    expect(report.stylesheetAdditions, `${context}: stylesheet <link> re-inserted`).toEqual([]);
    return report;
  };

  const dispose = async (): Promise<void> => {
    await page
      .evaluate((id) => {
        const record = window.__piQuiescenceGuards?.get(id);
        if (!record) return;
        for (const observer of record.observers) observer.disconnect();
        window.__piQuiescenceGuards?.delete(id);
      }, guardId)
      .catch(() => {});
  };

  void capturedCount;
  return { inspect, assertStable, dispose };
}

export interface QuiescenceBudget {
  /** Max allowed requests per exact pathname (e.g. `{ "/api/plugins": 0, "/api/hosted-plugins": 0 }`). */
  maxRequestsByPath?: Record<string, number>;
  /** Optional cap on total `/api/*` requests during the window. */
  maxTotalApiRequests?: number;
  /** Optional cap on SSE events during the window (requires `getSseEventCount`). */
  maxSseEvents?: number;
  /** Optional DOM identity guard to verify remained completely stable during the window. */
  domGuard?: DomIdentityGuard;
}

export interface QuiescenceSnapshot {
  totalApiRequests: number;
  requestsByPath: Record<string, number>;
  sseEvents: number | null;
}

export interface QuiescenceMonitor {
  /** Reset request counters and SSE baseline to zero for a fresh observation window. */
  reset(): Promise<void>;
  /** Read counts since the last `reset()`. */
  snapshot(): Promise<QuiescenceSnapshot>;
  /** Wait `durationMs`, then assert request counts, SSE events, and optional DOM guard stay within budget. */
  observe(durationMs: number, budget: QuiescenceBudget, label?: string): Promise<QuiescenceSnapshot>;
  /** Detach the Playwright request listener. */
  dispose(): void;
}

/**
 * Tracks network requests by pathname (and optional SSE event count) across a quiet
 * observation window to catch polling/broadcast storms.
 */
export function createQuiescenceMonitor(
  page: Page,
  options: {
    getSseEventCount?: () => number | Promise<number>;
    ignorePaths?: readonly string[];
  } = {},
): QuiescenceMonitor {
  const ignore = new Set(options.ignorePaths ?? ["/api/runtime/perf"]);
  const counts = new Map<string, number>();
  let totalApiRequests = 0;
  let sseBaseline: number | null = null;

  const onRequest = (request: { url(): string }) => {
    let pathname: string;
    try {
      pathname = new URL(request.url()).pathname;
    } catch {
      return;
    }
    if (!pathname.startsWith("/api/") || ignore.has(pathname)) return;
    totalApiRequests += 1;
    counts.set(pathname, (counts.get(pathname) ?? 0) + 1);
  };

  page.on("request", onRequest);

  const reset = async () => {
    counts.clear();
    totalApiRequests = 0;
    sseBaseline = options.getSseEventCount ? await options.getSseEventCount() : null;
  };

  const snapshot = async (): Promise<QuiescenceSnapshot> => {
    const requestsByPath: Record<string, number> = {};
    for (const [path, count] of counts) requestsByPath[path] = count;
    let sseEvents: number | null = null;
    if (options.getSseEventCount) {
      const current = await options.getSseEventCount();
      sseEvents = sseBaseline === null ? current : Math.max(0, current - sseBaseline);
    }
    return { totalApiRequests, requestsByPath, sseEvents };
  };

  const observe = async (
    durationMs: number,
    budget: QuiescenceBudget,
    label = "quiescence window",
  ): Promise<QuiescenceSnapshot> => {
    await reset();
    await page.waitForTimeout(durationMs);
    const snap = await snapshot();

    for (const [pathname, maxAllowed] of Object.entries(budget.maxRequestsByPath ?? {})) {
      const actual = snap.requestsByPath[pathname] ?? 0;
      expect(
        actual,
        `${label}: ${pathname} received ${actual} request(s) in ${durationMs}ms (budget <= ${maxAllowed}); all=${JSON.stringify(snap.requestsByPath)}`,
      ).toBeLessThanOrEqual(maxAllowed);
    }
    if (budget.maxTotalApiRequests !== undefined) {
      expect(
        snap.totalApiRequests,
        `${label}: total /api/* requests=${snap.totalApiRequests} exceeded budget ${budget.maxTotalApiRequests}; breakdown=${JSON.stringify(snap.requestsByPath)}`,
      ).toBeLessThanOrEqual(budget.maxTotalApiRequests);
    }
    if (budget.maxSseEvents !== undefined) {
      expect(snap.sseEvents, `${label}: getSseEventCount must be configured when maxSseEvents is set`).not.toBeNull();
      expect(
        snap.sseEvents!,
        `${label}: SSE events=${snap.sseEvents} exceeded budget ${budget.maxSseEvents} in ${durationMs}ms`,
      ).toBeLessThanOrEqual(budget.maxSseEvents);
    }
    if (budget.domGuard) {
      await budget.domGuard.assertStable(label);
    }
    return snap;
  };

  const dispose = () => {
    page.off("request", onRequest);
  };

  return { reset, snapshot, observe, dispose };
}
