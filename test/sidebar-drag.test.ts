import { test } from 'node:test'
import { strict as assert } from 'node:assert'
import { sidebarDragAction, sidebarElasticWidth, SIDEBAR_ELASTIC_MAX, SIDEBAR_MIN, SIDEBAR_SNAP_DISTANCE } from '../web/src/ui/layout/columns.ts'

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
