import {
  formatClockTime,
  formatDuration,
  timelineGroups,
  collectLineageIds,
  computeEdgePath,
  formatRelativeTime,
  nodeStatus,
  distinctTask,
  breadcrumbPath,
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
  onSelect: (id: string) => void,
  expanded: Set<string>,
  onToggle: (group: string, open: boolean, parent: string, selected: boolean) => void,
  explicitWorkspace: boolean,
  openStates: ReadonlySet<TopologyNode['state']>,
  toggleState: (status: TopologyNode['state'], key: string) => void,
  latestActivity: (id: string) => number | null
): { view: HTMLElement; disconnect: () => void } {
  const view = el('div', 'graph-view')
  // Automatic workspace focus is not a request to select all of its agents.
  const workspaceFallback = !explicitWorkspace && !!selectedId && (graph.nodeById.get(selectedId)?.kind === 'workspace' ||
    graph.nodeById.get(selectedId)?.project?.threadGroup === true)
  const lineage = collectLineageIds(graph, selectedId, !workspaceFallback)
  const nodes = new Map<string, HTMLButtonElement>()
  const branches: { fromId: string; toId: string; kind: 'child'; isHistory: boolean }[] = []
  const headings = el('div', 'graph-headings')
  const hasChildren = graph.columns[3].length > 0
  view.classList.toggle('with-children', hasChildren && !graph.execution)
  view.classList.toggle('execution-view', !!graph.execution)
  const kinds = ['project', 'workspace', 'agent', 'network'] as const
  const hasHomes = graph.columns[0].some(n => n.project?.threadGroup)
  const labels = [hasHomes ? '分组' : '项目', '工作区', 'agent', 'subagent']

  if (!graph.execution) graph.columns.forEach((column, i) => {
    if (i === 3 && !hasChildren) return
    const count = column.length
    const heading = el('div', 'graph-heading')
    heading.append(icon(kinds[i]!), el('span', undefined, labels[i]), el('span', 'count', String(count)))
    headings.append(heading)
  })

  const hasFocusedSession = graph.columns[2].some(a => a.isFocusedSession)

  function renderNode(node: TopologyNode): HTMLButtonElement {
    const selected = selectedId === node.id
    const focused = node.isFocusedSession || (node.kind === 'workspace' && node.focused && !hasFocusedSession)
    const descendants = graph.childrenById.get(node.id) ?? []
    const count = descendants.length
    const status = nodeStatus(node)
    const relative = (at: number) => {
      const updated = latestActivity(node.id)
      return updated ? formatRelativeTime(updated, at) : ''
    }
    const parent = node.parentId ? graph.nodeById.get(node.parentId) : null
    const branch = node.branch === parent?.branch ? null : node.branch
    const tooltip = (at: number) => [node.roleLabel, node.title, status, relative(at), node.subtitle, branch,
      node.engineLabel, node.child ? node.child.model : node.agent?.modelName, node.hostBadge, node.unread ? '未读' : null,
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
    btn.setAttribute('aria-label', [labels[node.layer], node.title, status, focused ? '当前' : '', node.unread ? '未读' : '', parent?.title].filter(Boolean).join('，'))
    btn.tabIndex = selected ? 0 : -1

    const title = el('span', 'node-name')
    title.append(el('span', 'node-title', node.title))
    if (selected) {
      const mark = el('span', 'selection-mark')
      mark.append(icon('check'))
      btn.append(mark)
    }
    const row = el('span', 'node-state')
    // In execution mode the group already labels ordinary states. Keep
    // the actual status in the accessible name and tooltip in either mode.
    const grouped = graph.execution && node.kind === 'agent'
    const summary = node.project || node.workspace
    const urgent = node.state === 'working' || node.state === 'attention'
    if (summary && urgent && count === 1 && descendants[0]?.state === node.state) {
      // On a single branch the child already names the same status.
      title.prepend(icon(node.state))
    } else if (summary ? urgent : !grouped || node.state === 'attention' || status !== stateLabel(node.state)) {
      row.append(icon(status === '失败' ? 'attention' : node.state), el('span', 'state-text', status))
    }
    if (node.child) {
      const child = node.child
      const elapsed = el('span', 'child-elapsed')
      if (child.startedAt && (child.settledAt || node.state === 'working')) {
        bindTime(elapsed, now, at => formatDuration((child.settledAt ?? at) - child.startedAt) ?? '')
      }
      row.append(elapsed)
    } else if (focused) {
      row.append(el('span', 'current-tag', '当前'))
    } else if (node.unread) row.append(el('span', 'current-tag', '未读'))
    else if (node.updatedAt && node.agent && !graph.execution) {
      const time = el('span', 'node-time')
      bindTime(time, now, relative)
      row.append(time)
    }

    let meta = ''
    if (node.project && count > 1) meta = node.project.threadGroup ? `${count} agent` : `${count} 工作区`
    if (node.workspace) {
      if (branch && branch !== node.title) meta = branch
      else if (count > 1) meta = `${count} agent`
    }
    if (node.agent) {
      const model = node.modelLabel ?? node.engineLabel
      if (model && node.title !== model && node.title !== model + ' Chat') meta = model
    }
    if (node.kind === 'agent' && count) {
      const children = node.agent?.subagents ?? []
      const running = children.filter(c => c.state === 'working').length
      meta = [running ? running + '/' + count + ' 运行中' : count + ' subagent', meta].filter(Boolean).join(' · ')
    }
    if (node.child) {
      const time = node.child.startedAt ? formatClockTime(node.child.startedAt).slice(0, 5) : ''
      meta = [time, node.modelLabel].filter(Boolean).join(' · ')
    }
    if (node.project) btn.append(icon(node.project.threadGroup ? 'agent' : 'project'))
    btn.append(title)
    if (row.childElementCount) btn.append(row)
    if (graph.execution && node.kind === 'agent' && node.agent) {
      const agent = node.agent
      const path = breadcrumbPath(graph, node.id).slice(0, -1).map(n => n.title)
        .filter((title, i, all) => title !== all[i - 1]).join(' / ')
      const origin = [node.hostBadge, path].filter(Boolean).join(' · ')
      const context = el('span', 'node-origin', origin)
      context.title = origin
      btn.append(context)
      const elapsed = el('span', 'run-time')
      const turn = agent.turn
      const started = agent.state === 'working' && turn?.endedAt === null ? turn.startedAt : agent.stateStartedAt
      if (started && (agent.state === 'working' || agent.state === 'attention')) {
        bindTime(elapsed, now, at => formatDuration(at - started) ?? '')
        elapsed.title = agent.state === 'working' ? '已持续' : '已等待'
      } else if (turn?.durationMs != null) {
        elapsed.textContent = formatDuration(turn.durationMs) ?? ''
        elapsed.title = '本轮耗时'
      } else if (node.updatedAt) bindTime(elapsed, now, relative)
      btn.append(elapsed)
      const activity = agent.state === 'working' && turn?.tool ? '当前工具 · ' + turn.tool : distinctTask(agent)
      meta = [activity, meta].filter(Boolean).join(' · ')
    }
    if (meta) {
      const text = el('span', 'node-meta', meta)
      text.title = meta
      btn.append(text)
    }
    return btn
  }

  function renderBranch(agent: TopologyNode): HTMLElement {
    const branch = el('div', 'agent-branch')
    branch.append(renderNode(agent))
    const children = graph.childrenById.get(agent.id)
    if (!children?.length) return branch
    const rail = el('div', 'child-rail')
    rail.setAttribute('aria-label', 'subagent 时间线')
    rail.classList.toggle('linked', lineage.has(agent.id))
    for (const group of timelineGroups(children)) {
      if (!group.live) {
        const key = 'fold:' + group.nodes[0]!.id
        const selected = group.nodes.some(node => node.id === selectedId)
        const open = expanded.has(key) || selected
        const errors = group.nodes.filter(node => node.child!.state === 'failed').length
        const other = group.nodes.filter(node => node.child!.state === 'stopped' || node.child!.state === 'unverifiable').length
        const fold = button(key, 'child-fold', open ? '收起已结束的 subagent' : '展开已结束的 subagent',
          () => onToggle(key, !open, agent.id, selected))
        fold.setAttribute('aria-expanded', String(open))
        fold.append(icon(open ? 'down' : 'next'), el('span', undefined, '已结束 · ' + group.nodes.length))
        if (errors) fold.append(el('span', 'child-error', errors + ' 失败'))
        if (other) fold.append(el('span', 'child-error', other + ' 停止或未知'))
        nodes.set(key, fold)
        branches.push({ fromId: agent.id, toId: key, kind: 'child', isHistory: true })
        rail.append(fold)
        if (!open) continue
      }
      for (const node of group.nodes) {
        branches.push({ fromId: agent.id, toId: node.id, kind: 'child', isHistory: !group.live })
        rail.append(renderNode(node))
      }
    }
    branch.append(rail)
    return branch
  }

  // Each parent shares a grid row with its own group. Unlike three independent
  // stacks, a busy branch cannot force the next project's edges to cross it.
  const scroll = el('div', 'topo-scroll')
  if (graph.execution) {
    const list = el('div', 'execution-list')
    const groups = new Map<TopologyNode['state'], TopologyNode[]>()
    for (const agent of graph.columns[2]) {
      const group = groups.get(agent.state) ?? []
      group.push(agent)
      groups.set(agent.state, group)
    }
    for (const [state, group] of groups) {
      const open = openStates.has(state)
      const key = 'execution:' + state
      const label = state === 'attention' ? '待处理' : stateLabel(state)
      const section = el('section', 'execution-group')
      const heading = el('h3', 'execution-heading')
      const toggle = button(key, 'execution-toggle', (open ? '收起' : '展开') + label, () => toggleState(state, key))
      toggle.setAttribute('aria-expanded', String(open))
      toggle.append(icon(state), el('span', undefined, label), el('span', 'count', String(group.length)))
      if (!open) {
        const failures = group.filter(n => nodeStatus(n) === '失败').length
        const childFailures = group.reduce((sum, n) =>
          sum + (n.agent?.subagents?.filter(c => c.state === 'failed').length ?? 0), 0)
        if (failures) toggle.append(el('span', 'child-error', failures + ' 失败'))
        if (childFailures) toggle.append(el('span', 'child-error', childFailures + ' 子任务失败'))
      }
      if (!open && group.some(agent => agent.isFocusedSession)) {
        toggle.append(el('span', 'current-tag', '当前'))
      }
      toggle.append(icon('next'))
      heading.append(toggle)
      section.append(heading)
      if (open) for (const agent of group) section.append(renderBranch(agent))
      list.append(section)
    }
    scroll.append(list)
    view.append(scroll)
    return { view, disconnect() {} }
  }
  const canvas = el('div', 'topo-canvas')
  const svg = svgEl('svg', 'topo-edges')
  svg.setAttribute('aria-hidden', 'true')
  canvas.append(svg)
  for (const project of graph.columns[0]) {
    const lane = el('div', 'project-lane')
    lane.append(renderNode(project))
    const workspaces = el('div', 'workspace-lanes')
    const children = graph.childrenById.get(project.id) ?? []
    if (project.project?.threadGroup) {
      const direct = el('div', 'agent-group direct-chats')
      for (const agent of children) direct.append(renderBranch(agent))
      if (children.length) workspaces.append(direct)
    } else for (const workspace of children) {
      const row = el('div', 'workspace-lane')
      const agents = el('div', 'agent-group')
      for (const agent of graph.childrenById.get(workspace.id) ?? []) {
        agents.append(renderBranch(agent))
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
  const paths = [...graph.edges, ...branches].map(edge => {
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
  const sticky = new Map([...nodes].filter(([id]) =>
    id === selectedId || graph.childrenById.has(id) || (graph.nodeById.get(id)?.layer ?? 3) < 2))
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
      const stacked = (edge.kind === 'project-workspace' || edge.kind === 'project-agent') && to.x < from.x + from.w
      // In stacked mode CSS draws a vertical time rail below the agent.
      const d = edge.kind === 'child' && to.x < from.x + from.w ? '' : computeEdgePath(from, to, stacked)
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
