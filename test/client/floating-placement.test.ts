import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PLACEMENT, anchorPoint, computeSafeAreaInsets, effectivePlacement, floatingWidth,
  normalizeSafeAreaInsets, nudgePlacement, parseFloatingPreference, readSafeAreaInsets,
  resolvePlacement, serializeFloatingPreference, settlePlacement,
} from "../../src/client/conversation/composer/floating-placement.ts";

const bounds = { width: 1200, height: 800 };
const bar = { width: 552, height: 44 };

test("the default placement is bottom centre, 16px above the bottom edge", () => {
  assert.deepEqual(resolvePlacement(DEFAULT_PLACEMENT, bounds, bar), { x: 324, y: 740 });
  assert.equal(floatingWidth(1200), 552);
  assert.equal(floatingWidth(2000), 640);
  assert.equal(floatingWidth(500), 320);
  assert.equal(floatingWidth(400), 376);
});

test("a release near an anchor snaps; elsewhere it keeps the offset from the nearest anchor", () => {
  const corner = anchorPoint("tr", bounds, bar);
  assert.deepEqual(settlePlacement({ x: corner.x - 30, y: corner.y + 20 }, bounds, bar), { anchor: "tr", dx: 0, dy: 0 });
  const free = settlePlacement({ x: 100, y: 400 }, bounds, bar);
  assert.equal(free.anchor, "bl");
  assert.deepEqual(resolvePlacement(free, bounds, bar), { x: 100, y: 400 });
});

test("a resize keeps the anchor relationship and never leaves the bounds", () => {
  const placement = { anchor: "br" as const, dx: -40, dy: -20 };
  assert.deepEqual(resolvePlacement(placement, bounds, bar), { x: 596, y: 720 });
  assert.deepEqual(resolvePlacement(placement, { width: 900, height: 500 }, bar), { x: 296, y: 420 });
  // An offset that would push the box outside clamps to the margin.
  assert.deepEqual(resolvePlacement({ anchor: "tl", dx: -500, dy: -500 }, bounds, bar), { x: 12, y: 12 });
});

test("narrow bounds dock only at the top or bottom centre", () => {
  const narrow = { width: 390, height: 700 };
  const full = { width: 366, height: 44 };
  assert.deepEqual(settlePlacement({ x: 0, y: 100 }, narrow, full), { anchor: "tc", dx: 0, dy: 0 });
  assert.deepEqual(settlePlacement({ x: 0, y: 500 }, narrow, full), { anchor: "bc", dx: 0, dy: 0 });
});

test("keyboard nudges move from the resolved box and clamp", () => {
  const moved = nudgePlacement(DEFAULT_PLACEMENT, { x: 16, y: 0 }, bounds, bar);
  assert.deepEqual(moved, { anchor: "bc", dx: 16, dy: 0 });
  assert.deepEqual(nudgePlacement(DEFAULT_PLACEMENT, { x: 0, y: 64 }, bounds, bar), { anchor: "bc", dx: 0, dy: 4 });
});

test("the stored preference round-trips and tolerates junk", () => {
  const value = { placement: { anchor: "tl" as const, dx: 4, dy: 8 }, collapsed: true };
  assert.deepEqual(parseFloatingPreference(serializeFloatingPreference(value)), value);
  const dockedValue = { placement: { anchor: "bc" as const, dx: 0, dy: 0 }, collapsed: false, docked: true };
  assert.deepEqual(parseFloatingPreference(serializeFloatingPreference(dockedValue)), dockedValue);
  assert.deepEqual(parseFloatingPreference("{"), { placement: DEFAULT_PLACEMENT, collapsed: false });
  assert.deepEqual(parseFloatingPreference(JSON.stringify({ anchor: "middle", dx: "x", collapsed: 1, docked: "yes" })), { placement: DEFAULT_PLACEMENT, collapsed: false });
});

test("collapsed floating composer maps centered anchors to right corners on wide screens", () => {
  const bc = { placement: { anchor: "bc" as const, dx: 0, dy: 0 }, collapsed: true };
  const tc = { placement: { anchor: "tc" as const, dx: 0, dy: 0 }, collapsed: true };
  assert.deepEqual(effectivePlacement(bc, { docked: false, narrow: false, collapsed: true }), { anchor: "br", dx: 0, dy: 0 });
  assert.deepEqual(effectivePlacement(tc, { docked: false, narrow: false, collapsed: true }), { anchor: "tr", dx: 0, dy: 0 });
  // Expanded centered anchors stay centered; non-zero manual offsets and left corners are preserved.
  assert.deepEqual(effectivePlacement(bc, { docked: false, narrow: false, collapsed: false }), { anchor: "bc", dx: 0, dy: 0 });
  const offset = { placement: { anchor: "bc" as const, dx: -30, dy: 0 }, collapsed: true };
  assert.deepEqual(effectivePlacement(offset, { docked: false, narrow: false, collapsed: true }), { anchor: "bc", dx: -30, dy: 0 });
  const left = { placement: { anchor: "bl" as const, dx: 0, dy: 0 }, collapsed: true };
  assert.deepEqual(effectivePlacement(left, { docked: false, narrow: false, collapsed: true }), { anchor: "bl", dx: 0, dy: 0 });
  // Docked and narrow modes follow their own footer rules.
  assert.deepEqual(effectivePlacement(tc, { docked: true, narrow: false, collapsed: false }), DEFAULT_PLACEMENT);
  assert.deepEqual(effectivePlacement(tc, { docked: true, narrow: false, collapsed: true }), { anchor: "br", dx: 0, dy: 0 });
  assert.deepEqual(effectivePlacement(tc, { docked: false, narrow: true, collapsed: false }), { anchor: "tc", dx: 0, dy: 0 });
  assert.deepEqual(effectivePlacement(tc, { docked: false, narrow: true, collapsed: true }), { anchor: "br", dx: 0, dy: 0 });
});

test("computeSafeAreaInsets reports floating edge overlaps and zeroes out docked footers", () => {
  const bottomPoint = resolvePlacement(DEFAULT_PLACEMENT, bounds, bar);
  assert.deepEqual(
    computeSafeAreaInsets({ bounds, point: bottomPoint, size: bar, docked: false, narrow: false, top: false }),
    { top: 0, right: 0, bottom: 60, left: 0 },
  );
  // Docked bar reserves --pi-floating-composer-inset on the panel, so overlay inset is 0.
  assert.deepEqual(
    computeSafeAreaInsets({ bounds, point: bottomPoint, size: bar, docked: true, narrow: false, top: false }),
    { top: 0, right: 0, bottom: 0, left: 0 },
  );
  // Narrow bottom bar also reserves footer inset; narrow top bar floats at the top edge.
  const topPoint = resolvePlacement({ anchor: "tc", dx: 0, dy: 0 }, bounds, bar);
  assert.deepEqual(
    computeSafeAreaInsets({ bounds, point: bottomPoint, size: bar, docked: false, narrow: true, top: false }),
    { top: 0, right: 0, bottom: 0, left: 0 },
  );
  assert.deepEqual(
    computeSafeAreaInsets({ bounds, point: topPoint, size: bar, docked: false, narrow: false, top: true }),
    { top: 56, right: 0, bottom: 0, left: 0 },
  );
  // Dragged mid-screen beyond inset reach reports 0.
  assert.deepEqual(
    computeSafeAreaInsets({ bounds, point: { x: 324, y: 360 }, size: bar, docked: false, narrow: false, top: false }),
    { top: 0, right: 0, bottom: 0, left: 0 },
  );
  // Collapsed 40x40 corner icon reports its compact 56px bottom clearance.
  const icon = { width: 40, height: 40 };
  const iconPoint = resolvePlacement({ anchor: "br", dx: 0, dy: 0 }, bounds, icon);
  assert.deepEqual(
    computeSafeAreaInsets({ bounds, point: iconPoint, size: icon, docked: false, narrow: false, top: false }),
    { top: 0, right: 0, bottom: 56, left: 0 },
  );
});

test("readSafeAreaInsets and normalizeSafeAreaInsets sanitize DOM attributes", () => {
  const attrs: Record<string, string> = {
    "data-pi-safe-inset-top": "12.4",
    "data-pi-safe-inset-right": "-5",
    "data-pi-safe-inset-bottom": "72",
    "data-pi-safe-inset-left": "nan",
  };
  assert.deepEqual(
    readSafeAreaInsets({ getAttribute: (name: string) => attrs[name] ?? null }),
    { top: 12, right: 0, bottom: 72, left: 0 },
  );
  assert.deepEqual(readSafeAreaInsets(null), { top: 0, right: 0, bottom: 0, left: 0 });
  assert.deepEqual(normalizeSafeAreaInsets({ bottom: 64.6, top: Number.POSITIVE_INFINITY }), { top: 0, right: 0, bottom: 65, left: 0 });
});
