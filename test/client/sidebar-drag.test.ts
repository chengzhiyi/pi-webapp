import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { computeColumns, MOBILE_BREAKPOINT, SIDEBAR_COLLAPSED, sidebarDragAction, sidebarElasticWidth, SIDEBAR_ELASTIC_MAX, SIDEBAR_MIN, SIDEBAR_SNAP_DISTANCE } from '../../src/ui/layout/columns.ts'

test('computeColumns hides collapsed sidebar rail below MOBILE_BREAKPOINT and preserves it on tablet/desktop', () => {
  assert.deepEqual(computeColumns(390, 0, 0), { sidebar: 0, center: 390, rightbar: 0 })
  assert.deepEqual(computeColumns(MOBILE_BREAKPOINT - 1, 0, 0), { sidebar: 0, center: MOBILE_BREAKPOINT - 1, rightbar: 0 })
  assert.deepEqual(computeColumns(MOBILE_BREAKPOINT, 0, 0), { sidebar: SIDEBAR_COLLAPSED, center: MOBILE_BREAKPOINT - SIDEBAR_COLLAPSED, rightbar: 0 })
  assert.deepEqual(computeColumns(1440, 0, 500), { sidebar: SIDEBAR_COLLAPSED, center: 1440 - SIDEBAR_COLLAPSED - 500, rightbar: 500 })
})

test('sidebar drag requires travel past SIDEBAR_MIN to collapse, and dragging back cancels', () => {
  assert.equal(sidebarDragAction(SIDEBAR_MIN), null)
  assert.equal(sidebarDragAction(SIDEBAR_MIN + 10), null)
  assert.equal(sidebarDragAction(SIDEBAR_MIN - SIDEBAR_SNAP_DISTANCE + 1), null)
  assert.equal(sidebarDragAction(SIDEBAR_MIN - SIDEBAR_SNAP_DISTANCE), 'collapse')
  assert.equal(sidebarDragAction(SIDEBAR_MIN - SIDEBAR_SNAP_DISTANCE - 40), 'collapse')

  assert.equal(sidebarElasticWidth(SIDEBAR_MIN), null)
  assert.equal(sidebarElasticWidth(SIDEBAR_MIN + 1), null)
  assert.equal(sidebarElasticWidth(SIDEBAR_MIN - 30), SIDEBAR_MIN - 10)
  assert.equal(sidebarElasticWidth(SIDEBAR_MIN - SIDEBAR_SNAP_DISTANCE), SIDEBAR_MIN - SIDEBAR_ELASTIC_MAX)
  assert.equal(sidebarElasticWidth(SIDEBAR_MIN - SIDEBAR_SNAP_DISTANCE - 60), SIDEBAR_MIN - SIDEBAR_ELASTIC_MAX)
})
