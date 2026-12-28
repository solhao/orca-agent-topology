import {
  collectLineageIds,
  computeEdgePath,
  formatRelativeTime,
  stateLabel,
  type RectBox,
  type TopologyGraph,
  type TopologyNode
} from '../model.ts'
import { bindTime, button, el, icon, svgEl } from './dom.ts'

export function renderGraphView(
  graph: TopologyGraph,
  selectedId: string | null,
  now: number,
  onSelect: (id: string) => void
): { view: HTMLElement; disconnect: () => void } {
  const view = el('div', 'graph-view')
  const lineage = collectLineageIds(graph, selectedId)
  const nodes = new Map<string, HTMLButtonElement>()
  const headings = el('div', 'graph-headings')
  const kinds = ['project', 'workspace', 'agent'] as const
  const labels = ['项目', '工作区', '分身']

  graph.columns.forEach((column, i) => {
    const count = column.length
    const heading = el('div', 'graph-heading')
    heading.append(icon(kinds[i]!), el('span', undefined, labels[i]), el('span', 'count', String(count)))
    headings.append(heading)
  })

  function renderNode(node: TopologyNode): HTMLButtonElement {
    const selected = selectedId === node.id
    const focused = node.isFocusedSession || (node.kind === 'workspace' && node.focused)
    const status = stateLabel(node.state, node.rawState)
    const relative = (at: number) => node.updatedAt ? formatRelativeTime(node.updatedAt, at) : ''
    const parent = node.parentId ? graph.nodeById.get(node.parentId) : null
    const branch = node.branch === parent?.branch ? null : node.branch
    const tooltip = (at: number) => [node.roleLabel, node.title, status, relative(at), node.subtitle, branch,
      node.engineLabel, node.agent?.modelName, node.hostBadge, node.unread ? '未读' : null,
      node.sharedRepoCount > 1 ? `${node.sharedRepoCount} 个并行工作区` : null].filter(Boolean).join(' · ')
    const btn = button(node.id, 'topo-node', '', () => onSelect(node.id))
    bindTime(btn, now, tooltip, 'title')
    nodes.set(node.id, btn)
    btn.dataset.nodeId = node.id
    btn.dataset.kind = node.kind
    btn.classList.toggle('lineage', lineage.has(node.id))
    btn.classList.toggle('selected', selected)
    btn.classList.toggle('history', node.isHistoryOnly)
    btn.setAttribute('aria-pressed', String(selected))
    btn.setAttribute('aria-label', [labels[node.layer], node.title, status, focused ? '当前' : '', parent?.title].filter(Boolean).join('，'))
    btn.tabIndex = selected ? 0 : -1

    const title = el('span', 'node-name')
    title.append(el('span', 'node-title', node.title))
    if (selected) {
      const mark = el('span', 'selection-mark')
      mark.append(icon('check'))
      btn.append(mark)
    }
    const row = el('span', 'node-state')
    row.append(icon(node.state), el('span', 'state-text', status))
    if (focused) row.append(el('span', 'current-tag', '当前'))
    else if (node.unread) row.append(el('span', 'current-tag', '未读'))
    else if (node.updatedAt && node.agent) {
      const time = el('span', 'node-time')
      bindTime(time, now, relative)
      row.append(time)
    }

    const count = graph.childrenById.get(node.id)?.length ?? 0
    let meta = `${count} 工作区`
    if (node.agent) meta = node.modelLabel ?? node.engineLabel ?? ''
    if (node.workspace) meta = branch && branch !== node.title ? branch : `${count} 分身`
    if (node.project) btn.append(icon('project'))
    btn.append(title, row)
    if (meta) btn.append(el('span', 'node-meta', meta))
    return btn
  }

  // Each parent shares a grid row with its own group. Unlike three independent
  // stacks, a busy branch cannot force the next project's edges to cross it.
  const scroll = el('div', 'topo-scroll')
  const canvas = el('div', 'topo-canvas')
  const svg = svgEl('svg', 'topo-edges')
  svg.setAttribute('aria-hidden', 'true')
  canvas.append(svg)
  for (const project of graph.columns[0]) {
    const lane = el('div', 'project-lane')
    lane.append(renderNode(project))
    const workspaces = el('div', 'workspace-lanes')
    for (const workspace of graph.childrenById.get(project.id) ?? []) {
      const row = el('div', 'workspace-lane')
      const agents = el('div', 'agent-group')
      for (const agent of graph.childrenById.get(workspace.id) ?? []) {
        agents.append(renderNode(agent))
      }
      row.append(renderNode(workspace), agents)
      workspaces.append(row)
    }
    if (workspaces.childElementCount) lane.append(workspaces)
    canvas.append(lane)
  }
  scroll.append(canvas)
  view.append(headings, scroll)

  const defs = svgEl('defs')
  for (const active of [false, true]) {
    const marker = svgEl('marker')
    marker.id = active ? 'arrow-active' : 'arrow-default'
    marker.setAttribute('viewBox', '0 0 8 8')
    marker.setAttribute('markerUnits', 'userSpaceOnUse')
    marker.setAttribute('refX', '8')
    marker.setAttribute('refY', '4')
    marker.setAttribute('markerWidth', active ? '8' : '7')
    marker.setAttribute('markerHeight', active ? '8' : '7')
    const arrow = svgEl('path', active ? 'topo-arrow active' : 'topo-arrow')
    arrow.setAttribute('d', 'M 0 0 L 8 4 L 0 8 z')
    marker.append(arrow)
    defs.append(marker)
  }
  svg.append(defs)
  const activePaths = svgEl('g')
  const paths = graph.edges.map(edge => {
    const active = lineage.has(edge.fromId) && lineage.has(edge.toId)
    const path = svgEl('path', 'topo-edge')
    path.classList.toggle('active', active)
    path.classList.toggle('history', edge.isHistory)
    path.setAttribute('marker-end', active ? 'url(#arrow-active)' : 'url(#arrow-default)')
    const layer = active ? activePaths : svg
    layer.append(path)
    return { edge, path }
  })
  svg.append(activePaths)

  // Only sticky parents move relative to the canvas while scrolling. Cache
  // leaf geometry until the next layout change, even for a large fan-out.
  const boxes = new Map<string, RectBox>()
  const sticky = new Map([...nodes].filter(([id]) => id === selectedId || graph.nodeById.get(id)?.kind !== 'agent'))
  let frame = 0
  let lastWidth = 0
  let lastHeight = 0
  let selectedVisible = false
  function redraw(layoutChanged: boolean): void {
    frame = 0
    const viewport = scroll.getBoundingClientRect()
    const selected = selectedId && nodes.get(selectedId)
    // Resizing can move a previously visible branch by hundreds of pixels.
    // Do not jump back to it if the user had intentionally scrolled away.
    if (selected && selectedVisible && (viewport.width !== lastWidth || viewport.height !== lastHeight)) {
      selected.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
    lastWidth = viewport.width
    lastHeight = viewport.height
    const base = canvas.getBoundingClientRect()
    if (!base.width) return
    const changed = new Set<string>()
    const targets = layoutChanged || !boxes.size ? nodes : sticky
    targets.forEach((btn, id) => {
      const rect = btn.getBoundingClientRect()
      if (id === selectedId) selectedVisible = rect.bottom > viewport.top && rect.top < viewport.bottom
      const y = rect.top - base.top
      if (!layoutChanged && boxes.get(id)?.y === y) return
      boxes.set(id, { x: rect.left - base.left, y, w: rect.width, h: rect.height })
      changed.add(id)
    })
    if (!changed.size) return
    for (const { edge, path } of paths) {
      if (!changed.has(edge.fromId) && !changed.has(edge.toId)) continue
      const from = boxes.get(edge.fromId)!
      const to = boxes.get(edge.toId)!
      const stacked = edge.kind === 'project-workspace' && to.x < from.x + from.w
      const d = computeEdgePath(from, to, stacked)
      if (d !== path.getAttribute('d')) path.setAttribute('d', d)
    }
  }
  const schedule = () => { if (!frame) frame = requestAnimationFrame(() => redraw(false)) }
  // ResizeObserver already runs after layout and before paint. Drawing here
  // prevents a frame of stale connectors when the sidebar changes width.
  const observer = new ResizeObserver(() => {
    cancelAnimationFrame(frame)
    redraw(true)
  })
  observer.observe(canvas)
  observer.observe(scroll)
  scroll.addEventListener('scroll', schedule, { passive: true })
  return {
    view,
    disconnect() {
      cancelAnimationFrame(frame)
      observer.disconnect()
      scroll.removeEventListener('scroll', schedule)
    }
  }
}
