import {
  breadcrumbPath,
  buildTopologyGraph,
  collectLineageIds,
  computeEdgePath,
  eventsForNode,
  formatClockTime,
  formatDuration,
  formatRelativeTime,
  formatTokens,
  navigateGraphKey,
  outcomeLabel,
  resolveDefaultSelection,
  resolveFocusSelection,
  shortModelName,
  shortenPath,
  stateLabel,
  type NodeFilter,
  type RectBox,
  type TopologyGraph,
  type TopologyNode
} from '../model.ts'
import type {
  AgentRecord,
  SessionDetailResponse,
  SessionTimelineItem,
  TimelineEvent,
  TopologySnapshot
} from '../protocol.ts'
import '../protocol.ts'

type ViewMode = 'graph' | 'list'
type MobileView = 'list' | 'detail'

interface UiState {
  snapshot: TopologySnapshot | null
  loading: boolean
  refreshing: boolean
  error: string | null
  layout: 'wide' | 'narrow'
  mobileView: MobileView
  viewMode: ViewMode
  userChoseViewMode: boolean
  filter: NodeFilter
  activeOnly: boolean
  includeHistory: boolean
  followFocus: boolean
  lastFocusKey: string | null
  selectedId: string | null
  autoScrollPinned: boolean
  collapsedIds: Set<string>
  expandedMessages: Set<string>
  detailLoadingId: string | null
}

const rootEl = document.getElementById('app') as HTMLDivElement

const state: UiState = {
  snapshot: null,
  loading: true,
  refreshing: false,
  error: null,
  layout: window.innerWidth >= 720 ? 'wide' : 'narrow',
  mobileView: 'list',
  viewMode: window.innerWidth >= 720 ? 'graph' : 'list',
  userChoseViewMode: false,
  filter: 'all',
  activeOnly: true,
  includeHistory: false,
  followFocus: true,
  lastFocusKey: null,
  selectedId: null,
  autoScrollPinned: true,
  collapsedIds: new Set<string>(),
  expandedMessages: new Set<string>(),
  detailLoadingId: null
}

let currentGraph: TopologyGraph | null = null
let canvasResizeObserver: ResizeObserver | null = null
let edgeRafId = 0
let detailRequestSeq = 0

const sessionDetailCache = new Map<string, SessionDetailResponse>()
const sessionDetailSignatures = new Map<string, string>()

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, className?: string): SVGElementTagNameMap[K] {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  if (className) node.setAttribute('class', className)
  return node
}

function hasActiveTextSelection(): boolean {
  const selection = window.getSelection()
  return Boolean(selection && !selection.isCollapsed && selection.toString().trim().length > 0)
}

function makeChevronIcon(expanded: boolean): SVGSVGElement {
  const svg = svgEl('svg', `tree-chevron${expanded ? ' open' : ''}`)
  svg.setAttribute('width', '12')
  svg.setAttribute('height', '12')
  svg.setAttribute('viewBox', '0 0 12 12')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.75')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  const path = svgEl('path')
  path.setAttribute('d', 'M4.25 2.75 L7.75 6 L4.25 9.25')
  svg.append(path)
  return svg
}

function makeRefreshIcon(): SVGSVGElement {
  const svg = svgEl('svg')
  svg.setAttribute('width', '14')
  svg.setAttribute('height', '14')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '2')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  const path1 = svgEl('path')
  path1.setAttribute('d', 'M21 12a9 9 0 1 1-2.64-6.36L21 8')
  const path2 = svgEl('path')
  path2.setAttribute('d', 'M21 3v5h-5')
  svg.append(path1, path2)
  return svg
}

function appendInlineTokens(target: HTMLElement, text: string): void {
  const pattern = /(\[[^\]\n]+\]\([^)\n]+\)|`[^`\n]+`|\*\*[^*\n]+\*\*)/g
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      target.append(document.createTextNode(text.slice(lastIndex, match.index)))
    }
    const token = match[0]
    if (token.startsWith('[')) {
      const linkMatch = token.match(/^\[([^\]\n]+)\]\(([^)\n]+)\)$/)
      if (linkMatch) {
        const label = linkMatch[1]!
        const href = linkMatch[2]!
        const linkChip = el('span', 'inline-ref', label)
        linkChip.title = href
        target.append(linkChip)
      } else {
        target.append(document.createTextNode(token))
      }
    } else if (token.startsWith('`') && token.endsWith('`')) {
      target.append(el('code', 'inline-code', token.slice(1, -1)))
    } else if (token.startsWith('**') && token.endsWith('**')) {
      const strong = el('strong')
      appendInlineTokens(strong, token.slice(2, -2))
      target.append(strong)
    } else {
      target.append(document.createTextNode(token))
    }
    lastIndex = pattern.lastIndex
  }
  if (lastIndex < text.length) {
    target.append(document.createTextNode(text.slice(lastIndex)))
  }
}

function clipMarkdownPreview(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text
  // Prefer breaking at a clean paragraph/line boundary in the last 35% of the window.
  let cut = maxLen
  const windowStart = Math.floor(maxLen * 0.65)
  const lastNewline = text.lastIndexOf('\n', maxLen)
  if (lastNewline >= windowStart) {
    cut = lastNewline
  } else {
    const lastBreak = Math.max(
      text.lastIndexOf('。', maxLen),
      text.lastIndexOf('；', maxLen),
      text.lastIndexOf('. ', maxLen),
      text.lastIndexOf(' ', maxLen)
    )
    if (lastBreak >= windowStart) cut = lastBreak
  }
  let clipped = text.slice(0, cut).trimEnd()
  // Avoid leaving dangling markdown syntax (unclosed **, `, or [link](url) fragment).
  clipped = clipped.replace(/\[[^\]\n]*(\]\([^)\n]*)?$/, '')
  const boldMarkers = clipped.match(/\*\*/g)?.length ?? 0
  if (boldMarkers % 2 === 1) {
    const lastBold = clipped.lastIndexOf('**')
    if (lastBold >= 0) clipped = clipped.slice(0, lastBold) + clipped.slice(lastBold + 2)
  }
  const backticks = clipped.match(/`/g)?.length ?? 0
  if (backticks % 2 === 1) {
    const lastTick = clipped.lastIndexOf('`')
    if (lastTick >= 0) clipped = clipped.slice(0, lastTick) + clipped.slice(lastTick + 1)
  }
  return `${clipped.trimEnd()}…`
}

function appendFormattedProse(target: HTMLElement, text: string): void {
  const lines = text.split('\n')
  lines.forEach((rawLine, index) => {
    if (index > 0) target.append(document.createTextNode('\n'))
    const heading = rawLine.match(/^#{1,4}\s+(.+)$/)
    if (heading) {
      const hSpan = el('span', 'prose-heading')
      appendInlineTokens(hSpan, heading[1]!)
      target.append(hSpan)
      return
    }
    const bullet = rawLine.match(/^(\s*)[-*]\s+(.+)$/)
    if (bullet) {
      const indent = bullet[1] ?? ''
      target.append(document.createTextNode(`${indent}• `))
      appendInlineTokens(target, bullet[2]!)
      return
    }
    appendInlineTokens(target, rawLine)
  })
}

function detailSignature(detail: SessionDetailResponse): string {
  const last = detail.items[detail.items.length - 1]
  return [
    detail.source,
    detail.modelName ?? '',
    detail.effort ?? '',
    detail.items.length,
    last?.id ?? '',
    last?.status ?? '',
    last?.text?.length ?? 0
  ].join('|')
}

function getSelectedAgent(graph: TopologyGraph | null): AgentRecord | null {
  if (!graph || !state.selectedId) return null
  return graph.nodeById.get(state.selectedId)?.agent ?? null
}

function renderDetailOnly(): void {
  if (!state.snapshot || !currentGraph) return
  const existing = rootEl.querySelector<HTMLElement>('.detail-pane')
  if (!existing) {
    render()
    return
  }
  const prevScroll = existing.querySelector<HTMLElement>('.timeline-scroll')
  const savedTop = prevScroll?.scrollTop ?? 0
  const nextPane = renderDetailPane(state.snapshot, currentGraph, Date.now())
  existing.replaceWith(nextPane)
  const nextScroll = nextPane.querySelector<HTMLElement>('.timeline-scroll')
  if (nextScroll) {
    if (state.autoScrollPinned) {
      requestAnimationFrame(() => {
        nextScroll.scrollTop = nextScroll.scrollHeight
        updateJumpButtonVisibility(nextPane, nextScroll)
      })
    } else {
      nextScroll.scrollTop = savedTop
      updateJumpButtonVisibility(nextPane, nextScroll)
    }
  }
}

async function fetchSessionDetail(agent: AgentRecord, force = false): Promise<void> {
  if (!agent.sessionId && !agent.orcaSessionId) return
  const hasCached = sessionDetailCache.has(agent.id)
  if (!hasCached && !force) {
    state.detailLoadingId = agent.id
    renderDetailOnly()
  }
  const seq = ++detailRequestSeq
  try {
    const detail = await orca.plugin.request('session.detail', {
      agentId: agent.id,
      sessionId: agent.sessionId,
      orcaSessionId: agent.orcaSessionId
    })
    const prevSig = sessionDetailSignatures.get(agent.id)
    const nextSig = detailSignature(detail)
    sessionDetailCache.set(agent.id, detail)
    sessionDetailSignatures.set(agent.id, nextSig)
    if (state.detailLoadingId === agent.id) {
      state.detailLoadingId = null
    }
    if (seq !== detailRequestSeq) return
    if (state.selectedId === `agent:${agent.id}` && (prevSig !== nextSig || !hasCached)) {
      if (!hasActiveTextSelection()) {
        renderDetailOnly()
      }
    }
  } catch {
    if (state.detailLoadingId === agent.id) {
      state.detailLoadingId = null
      if (state.selectedId === `agent:${agent.id}` && !hasActiveTextSelection()) {
        renderDetailOnly()
      }
    }
  }
}

function ensureSelectedAgentDetail(force = false): void {
  const agent = getSelectedAgent(currentGraph)
  if (!agent) return
  if (force || !sessionDetailCache.has(agent.id)) {
    void fetchSessionDetail(agent, force)
  }
}

function updateLayoutFromWidth(width: number): void {
  const nextLayout = width >= 720 ? 'wide' : 'narrow'
  if (nextLayout === state.layout) return
  state.layout = nextLayout
  if (!state.userChoseViewMode) {
    state.viewMode = nextLayout === 'wide' ? 'graph' : 'list'
  }
  if (nextLayout === 'wide') {
    state.mobileView = 'list'
  }
  render()
}

function selectNode(id: string, openDetailOnNarrow: boolean, scrollIntoView = false): void {
  const changed = state.selectedId !== id
  state.selectedId = id
  if (changed) {
    state.autoScrollPinned = true
  }
  if (state.layout === 'narrow' && openDetailOnNarrow) {
    state.mobileView = 'detail'
  }
  render(scrollIntoView)
  if (changed) {
    ensureSelectedAgentDetail(true)
  }
}

function jumpToFocusedSession(): void {
  if (!state.snapshot || !currentGraph) return
  const focusTarget = resolveFocusSelection(
    currentGraph,
    state.snapshot.focusedWorkspaceId,
    state.snapshot.focusedAgentId
  )
  if (!focusTarget) return
  expandAncestorsFor(currentGraph, focusTarget)
  selectNode(focusTarget, false, true)
}

function drawTopologyEdges(
  canvas: HTMLDivElement,
  svg: SVGSVGElement,
  graph: TopologyGraph,
  lineage: Set<string>
): void {
  const base = canvas.getBoundingClientRect()
  if (base.width === 0 && base.height === 0) return

  const boxById = new Map<string, RectBox>()
  const buttons = Array.from(canvas.querySelectorAll<HTMLElement>('[data-node-id]'))
  for (const btn of buttons) {
    const id = btn.dataset.nodeId
    if (!id) continue
    const rect = btn.getBoundingClientRect()
    boxById.set(id, {
      x: rect.left - base.left,
      y: rect.top - base.top,
      w: rect.width,
      h: rect.height
    })
  }

  svg.setAttribute('width', String(Math.ceil(canvas.scrollWidth)))
  svg.setAttribute('height', String(Math.ceil(canvas.scrollHeight)))
  svg.replaceChildren()

  const defs = svgEl('defs')
  const makeMarker = (id: string, active: boolean): SVGMarkerElement => {
    const marker = svgEl('marker')
    marker.setAttribute('id', id)
    marker.setAttribute('viewBox', '0 0 8 8')
    marker.setAttribute('markerUnits', 'userSpaceOnUse')
    marker.setAttribute('refX', '7')
    marker.setAttribute('refY', '4')
    marker.setAttribute('markerWidth', active ? '10' : '8')
    marker.setAttribute('markerHeight', active ? '10' : '8')
    marker.setAttribute('orient', 'auto')
    const arrow = svgEl('path', active ? 'topo-arrow active' : 'topo-arrow')
    arrow.setAttribute('d', 'M 0 0.8 L 7.4 4 L 0 7.2 z')
    marker.append(arrow)
    return marker
  }
  defs.append(makeMarker('arrow-default', false), makeMarker('arrow-active', true))
  svg.append(defs)

  const hasSelection = lineage.size > 0
  const orderedEdges = [...graph.edges].sort((a, b) => {
    const aActive = lineage.has(a.fromId) && lineage.has(a.toId) ? 1 : 0
    const bActive = lineage.has(b.fromId) && lineage.has(b.toId) ? 1 : 0
    return aActive - bActive
  })

  for (const edge of orderedEdges) {
    const fromBox = boxById.get(edge.fromId)
    const toBox = boxById.get(edge.toId)
    if (!fromBox || !toBox) continue
    const isActive = lineage.has(edge.fromId) && lineage.has(edge.toId)
    const classes = ['topo-edge']
    if (edge.isHistory) classes.push('history')
    if (isActive) classes.push('active')
    else if (hasSelection) classes.push('dim')

    const path = svgEl('path', classes.join(' '))
    path.setAttribute('d', computeEdgePath(fromBox, toBox))
    path.setAttribute('marker-end', isActive ? 'url(#arrow-active)' : 'url(#arrow-default)')
    svg.append(path)

    if (isActive) {
      const startPort = svgEl('circle', 'topo-port')
      startPort.setAttribute('cx', (fromBox.x + fromBox.w).toFixed(1))
      startPort.setAttribute('cy', (fromBox.y + fromBox.h / 2).toFixed(1))
      startPort.setAttribute('r', '3.8')
      svg.append(startPort)
    }
  }
}

function renderTopBar(snapshot: TopologySnapshot | null): HTMLElement {
  const bar = el('header', 'top-bar')
  const strip = el('div', 'summary-strip')

  const counts = snapshot?.counts ?? {
    working: 0,
    attention: 0,
    done: 0,
    history: 0,
    projects: 0,
    workspaces: 0,
    liveAgents: 0
  }

  const pills: { filter: NodeFilter; dot: string; label: string; count: number }[] = [
    { filter: 'working', dot: 'working', label: '运行中', count: counts.working },
    { filter: 'attention', dot: 'attention', label: '等你处理', count: counts.attention },
    { filter: 'done', dot: 'done', label: '已完成', count: counts.done }
  ]

  for (const item of pills) {
    const isActive = state.filter === item.filter
    const isZero = item.count === 0 && !isActive
    const classes = ['summary-pill']
    if (isActive) classes.push('active')
    if (isZero) classes.push('empty')
    const btn = el('button', classes.join(' '))
    btn.type = 'button'
    btn.disabled = isZero
    btn.title = isZero
      ? `当前没有「${item.label}」分身`
      : isActive
        ? '点击取消状态筛选，显示全部'
        : `仅筛选「${item.label}」分身`
    btn.append(el('span', `status-dot ${item.dot}`))
    btn.append(el('span', undefined, item.label))
    btn.append(el('span', 'count', String(item.count)))
    btn.addEventListener('click', () => {
      state.filter = state.filter === item.filter ? 'all' : item.filter
      render()
    })
    strip.append(btn)
  }

  if (state.filter !== 'all') {
    const clearBtn = el('button', 'filter-reset-btn', '显示全部')
    clearBtn.type = 'button'
    clearBtn.title = '清除当前状态筛选'
    clearBtn.addEventListener('click', () => {
      state.filter = 'all'
      render()
    })
    strip.append(clearBtn)
  }

  const actions = el('div', 'top-actions')
  const refreshBtn = el('button', `icon-btn${state.refreshing ? ' spinning' : ''}`)
  refreshBtn.type = 'button'
  refreshBtn.title = '立即刷新（快捷键 R）'
  refreshBtn.setAttribute('aria-label', '刷新')
  refreshBtn.append(makeRefreshIcon())
  refreshBtn.addEventListener('click', () => {
    void fetchSnapshot(true)
    ensureSelectedAgentDetail(true)
  })
  actions.append(refreshBtn)

  bar.append(strip, actions)
  return bar
}

function makeTogglePill(label: string, on: boolean, title: string, onClick: () => void): HTMLButtonElement {
  const btn = el('button', `toggle-pill${on ? ' on' : ''}`)
  btn.type = 'button'
  btn.title = title
  btn.setAttribute('aria-pressed', String(on))
  btn.append(el('span', 'pill-dot'), el('span', undefined, label))
  btn.addEventListener('click', onClick)
  return btn
}

function renderToolbar(snapshot: TopologySnapshot | null, graph: TopologyGraph | null): HTMLElement {
  const toolbar = el('div', 'topo-toolbar')

  const seg = el('div', 'segmented')
  seg.setAttribute('role', 'radiogroup')
  seg.setAttribute('aria-label', '视图模式')

  const modes: { key: ViewMode; label: string }[] = [
    { key: 'graph', label: '拓扑图' },
    { key: 'list', label: '树状列表' }
  ]
  for (const mode of modes) {
    const btn = el('button', state.viewMode === mode.key ? 'on' : undefined, mode.label)
    btn.type = 'button'
    btn.setAttribute('role', 'radio')
    btn.setAttribute('aria-checked', String(state.viewMode === mode.key))
    btn.addEventListener('click', () => {
      state.viewMode = mode.key
      state.userChoseViewMode = true
      render()
    })
    seg.append(btn)
  }

  const toggles = el('div', 'toolbar-toggles')
  const hiddenCount = graph?.hiddenWorkspaceCount ?? 0
  const totalWorkspaces = snapshot?.counts.workspaces ?? 0
  const activeTip =
    state.activeOnly && hiddenCount > 0
      ? `当前仅显示活跃工作区（已隐藏 ${hiddenCount} 个空闲工作区），点击显示全部 ${totalWorkspaces} 个`
      : '仅显示有会话或活动的工作区'

  const historyCount = snapshot?.counts.history ?? 0
  const historyLabel = historyCount > 0 ? `含历史 (${historyCount})` : '含历史'
  const historySuppressed = state.includeHistory && state.filter !== 'all'
  const historyTip = historySuppressed
    ? '当前已按活跃状态筛选，历史会话暂不显示；清除顶部状态筛选即可查看'
    : historyCount > 0
      ? `包含近期 ${historyCount} 条已结束的历史会话`
      : '包含近期已结束的历史会话'

  const histPill = makeTogglePill(historyLabel, state.includeHistory, historyTip, () => {
    state.includeHistory = !state.includeHistory
    render()
  })
  if (historySuppressed) histPill.classList.add('dim-note')

  toggles.append(
    makeTogglePill('仅看活跃', state.activeOnly, activeTip, () => {
      state.activeOnly = !state.activeOnly
      render()
    }),
    histPill,
    makeTogglePill('跟随焦点', state.followFocus, '切换工作区或会话标签时自动定位并高亮链路', () => {
      state.followFocus = !state.followFocus
      if (state.followFocus) {
        jumpToFocusedSession()
      } else {
        render()
      }
    })
  )

  const focusTarget =
    snapshot && graph
      ? resolveFocusSelection(graph, snapshot.focusedWorkspaceId, snapshot.focusedAgentId)
      : null
  if (focusTarget && focusTarget !== state.selectedId) {
    const locateBtn = el('button', 'locate-btn', '回到当前')
    locateBtn.type = 'button'
    locateBtn.title = '快速定位到当前活跃会话（快捷键 F）'
    locateBtn.addEventListener('click', () => jumpToFocusedSession())
    toggles.append(locateBtn)
  }

  toolbar.append(seg, toggles)
  return toolbar
}

function isLowSignalPrompt(text: string): boolean {
  const clean = text.trim().toLowerCase()
  return clean.length <= 3 || clean === '继续' || clean === 'approve' || clean === 'ok' || clean === 'yes'
}

function renderTopologyCard(
  node: TopologyNode,
  parentNode: TopologyNode | null,
  selectedId: string | null,
  lineage: Set<string>,
  isContext: boolean,
  now: number
): HTMLButtonElement {
  const classes = ['topo-node', `state-${node.state}`]
  if (node.isHistoryOnly) classes.push('history')
  if (isContext) classes.push('context')
  if (lineage.has(node.id)) classes.push('lineage')
  else if (lineage.size > 0) classes.push('dimmed')
  if (selectedId === node.id) classes.push('selected')

  const btn = el('button', classes.join(' '))
  btn.type = 'button'
  btn.dataset.nodeId = node.id
  btn.setAttribute('aria-pressed', String(selectedId === node.id))

  const top = el('div', 'node-top')
  top.append(el('span', 'node-role', node.roleLabel))
  if (node.isFocusedSession) {
    top.append(el('span', 'node-tag focused-session', '当前会话'))
  } else if (node.focused && node.kind === 'workspace') {
    top.append(el('span', 'node-tag', '当前'))
  } else if (node.kind === 'workspace' && node.sharedRepoCount > 1) {
    top.append(el('span', 'node-tag parallel', `并行 ×${node.sharedRepoCount}`))
  } else if (node.unread) {
    top.append(el('span', 'node-tag', '未读'))
  }
  btn.append(top)

  btn.append(el('span', 'node-title', node.title))

  const stateRow = el('span', 'node-state-row')
  stateRow.append(el('span', `status-dot ${node.state}`))
  const statusCopy = stateLabel(node.state, node.rawState)
  const timeSuffix = node.updatedAt ? ` · ${formatRelativeTime(node.updatedAt, now)}` : ''
  stateRow.append(el('span', undefined, `${statusCopy}${timeSuffix}`))
  btn.append(stateRow)

  const showSubtitle =
    node.subtitle &&
    (node.kind !== 'agent' || node.agent?.taskTitle || !isLowSignalPrompt(node.subtitle))
  if (showSubtitle && node.subtitle) {
    const sub = el('span', 'node-subtitle', node.subtitle)
    sub.title = node.subtitle
    btn.append(sub)
  }

  const meta = el('div', 'node-meta')
  // Avoid repeating parent workspace branch on child agent cards when identical.
  const showBranch =
    Boolean(node.branch) && (node.kind !== 'agent' || node.branch !== parentNode?.branch)
  if (showBranch && node.branch) {
    const branchChip = el('span', 'meta-chip mono', node.branch)
    branchChip.title = `分支：${node.branch}`
    meta.append(branchChip)
  }
  const runtimeChipText = node.modelLabel ?? node.engineLabel
  if (runtimeChipText) {
    const runtimeChip = el('span', `meta-chip mono${node.modelLabel ? ' model' : ''}`, runtimeChipText)
    const fullTip = [node.engineLabel, node.agent?.modelName ?? node.modelLabel].filter(Boolean).join(' · ')
    runtimeChip.title = fullTip || runtimeChipText
    meta.append(runtimeChip)
  }
  if (node.hostBadge) {
    meta.append(el('span', 'meta-chip', node.hostBadge))
  }
  if (meta.childElementCount > 0) {
    btn.append(meta)
  }

  btn.addEventListener('click', () => selectNode(node.id, true))
  return btn
}

function renderGraphView(graph: TopologyGraph, now: number): HTMLElement {
  const scroll = el('div', 'topo-scroll')
  const canvas = el('div', 'topo-canvas')
  const svg = svgEl('svg', 'topo-edges')
  svg.setAttribute('aria-hidden', 'true')

  const colsEl = el('div', 'topo-cols')
  const columnTitles = ['项目', '工作区', 'Agent 分身']
  const lineage = collectLineageIds(graph, state.selectedId)

  graph.columns.forEach((groups, layerIndex) => {
    const col = el('div', 'topo-col')
    const count = groups.reduce((acc, group) => acc + group.nodes.length, 0)
    const head = el('div', 'topo-col-head')
    head.append(el('span', undefined, columnTitles[layerIndex] ?? ''))
    head.append(el('span', 'mono', String(count)))
    col.append(head)

    for (const group of groups) {
      const groupEl = el('div', 'topo-group')
      if (groups.length > 1 && group.label) {
        groupEl.append(el('div', 'topo-group-label', group.label))
      }
      for (const node of group.nodes) {
        const parentNode = node.parentId ? (graph.nodeById.get(node.parentId) ?? null) : null
        groupEl.append(
          renderTopologyCard(
            node,
            parentNode,
            state.selectedId,
            lineage,
            graph.contextIds.has(node.id),
            now
          )
        )
      }
      col.append(groupEl)
    }
    colsEl.append(col)
  })

  canvas.append(svg, colsEl)
  scroll.append(canvas)

  const redraw = () => {
    cancelAnimationFrame(edgeRafId)
    edgeRafId = requestAnimationFrame(() => {
      drawTopologyEdges(canvas, svg, graph, lineage)
    })
  }
  redraw()

  if (canvasResizeObserver) {
    canvasResizeObserver.disconnect()
  }
  canvasResizeObserver = new ResizeObserver(redraw)
  canvasResizeObserver.observe(canvas)

  return scroll
}

function renderTreeView(graph: TopologyGraph, now: number): HTMLElement {
  const container = el('div', 'tree-list')
  const lineage = collectLineageIds(graph, state.selectedId)
  const rootProjects = graph.columns[0].flatMap((group) => group.nodes)

  const renderAgentRows = (agents: readonly TopologyNode[], indentLevel: 1 | 2): HTMLElement => {
    const list = el('div', `tree-items level-${indentLevel}`)
    for (const agentNode of agents) {
      const rowClasses = ['tree-item', `state-${agentNode.state}`]
      if (state.selectedId === agentNode.id) rowClasses.push('selected')
      if (agentNode.isHistoryOnly) rowClasses.push('history')
      if (graph.contextIds.has(agentNode.id)) rowClasses.push('context')

      const row = el('button', rowClasses.join(' '))
      row.type = 'button'
      row.dataset.nodeId = agentNode.id

      const line1 = el('div', 'tree-item-top')
      line1.append(
        el('span', `status-dot ${agentNode.state}`),
        el('span', 'tree-item-title', agentNode.title)
      )
      if (agentNode.isFocusedSession) {
        line1.append(el('span', 'tree-focus-dot', '当前'))
      }
      if (agentNode.updatedAt) {
        line1.append(el('span', 'tree-item-time', formatRelativeTime(agentNode.updatedAt, now)))
      }
      row.append(line1)

      const metaParts: string[] = [stateLabel(agentNode.state, agentNode.rawState)]
      const runtime = agentNode.modelLabel ?? agentNode.engineLabel
      if (runtime) metaParts.push(runtime)
      row.append(el('div', 'tree-item-meta', metaParts.join(' · ')))

      row.addEventListener('click', () => selectNode(agentNode.id, true))
      list.append(row)
    }
    return list
  }

  for (const projectNode of rootProjects) {
    const group = el('section', 'tree-group')
    const workspaces = graph.childrenById.get(projectNode.id) ?? []

    // Single-workspace project: merge into one crisp header ("chat" or "agent-harness / mini-agent")
    if (workspaces.length <= 1) {
      const wsNode = workspaces[0] ?? null
      const primaryNode = wsNode ?? projectNode
      const collapsed = state.collapsedIds.has(primaryNode.id)
      const agents = wsNode ? (graph.childrenById.get(wsNode.id) ?? []) : []

      const labelText =
        wsNode && wsNode.title !== projectNode.title
          ? `${projectNode.title} / ${wsNode.title}`
          : projectNode.title

      const headClasses = ['tree-group-head']
      if (state.selectedId === primaryNode.id || state.selectedId === projectNode.id) {
        headClasses.push('selected')
      } else if (lineage.has(primaryNode.id) || lineage.has(projectNode.id)) {
        headClasses.push('lineage')
      }

      const head = el('button', headClasses.join(' '))
      head.type = 'button'
      head.dataset.nodeId = primaryNode.id

      const caret = el('span', 'tree-caret')
      caret.append(makeChevronIcon(!collapsed))
      caret.addEventListener('click', (event) => {
        event.stopPropagation()
        if (state.collapsedIds.has(primaryNode.id)) state.collapsedIds.delete(primaryNode.id)
        else state.collapsedIds.add(primaryNode.id)
        render()
      })

      head.append(caret, el('span', 'tree-group-title', labelText))
      if (agents.length > 0) {
        head.append(el('span', 'tree-group-count', String(agents.length)))
      }
      head.addEventListener('click', () => selectNode(primaryNode.id, true))
      group.append(head)

      if (!collapsed && agents.length > 0) {
        group.append(renderAgentRows(agents, 1))
      }
      container.append(group)
      continue
    }

    // Multi-workspace project: quiet project heading + indented workspace subheaders
    const projCollapsed = state.collapsedIds.has(projectNode.id)
    const projHeadClasses = ['tree-group-head']
    if (state.selectedId === projectNode.id) projHeadClasses.push('selected')
    else if (lineage.has(projectNode.id)) projHeadClasses.push('lineage')

    const projHead = el('button', projHeadClasses.join(' '))
    projHead.type = 'button'
    projHead.dataset.nodeId = projectNode.id

    const projCaret = el('span', 'tree-caret')
    projCaret.append(makeChevronIcon(!projCollapsed))
    projCaret.addEventListener('click', (event) => {
      event.stopPropagation()
      if (state.collapsedIds.has(projectNode.id)) state.collapsedIds.delete(projectNode.id)
      else state.collapsedIds.add(projectNode.id)
      render()
    })
    projHead.append(projCaret, el('span', 'tree-group-title', projectNode.title))
    projHead.addEventListener('click', () => selectNode(projectNode.id, true))
    group.append(projHead)

    if (!projCollapsed) {
      for (const wsNode of workspaces) {
        const wsCollapsed = state.collapsedIds.has(wsNode.id)
        const wsAgents = graph.childrenById.get(wsNode.id) ?? []
        const wsHeadClasses = ['tree-subhead']
        if (state.selectedId === wsNode.id) wsHeadClasses.push('selected')
        else if (lineage.has(wsNode.id)) wsHeadClasses.push('lineage')

        const wsHead = el('button', wsHeadClasses.join(' '))
        wsHead.type = 'button'
        wsHead.dataset.nodeId = wsNode.id

        const wsCaret = el('span', 'tree-caret')
        wsCaret.append(makeChevronIcon(!wsCollapsed))
        wsCaret.addEventListener('click', (event) => {
          event.stopPropagation()
          if (state.collapsedIds.has(wsNode.id)) state.collapsedIds.delete(wsNode.id)
          else state.collapsedIds.add(wsNode.id)
          render()
        })
        wsHead.append(wsCaret, el('span', 'tree-subhead-title', wsNode.title))
        if (wsAgents.length > 0) {
          wsHead.append(el('span', 'tree-group-count', String(wsAgents.length)))
        }
        wsHead.addEventListener('click', () => selectNode(wsNode.id, true))
        group.append(wsHead)

        if (!wsCollapsed && wsAgents.length > 0) {
          group.append(renderAgentRows(wsAgents, 2))
        }
      }
    }

    container.append(group)
  }

  return container
}

function renderMessageCard(item: SessionTimelineItem, now: number): HTMLElement {
  const isUser = item.kind === 'user'
  const card = el('article', isUser ? 'feed-user' : 'feed-assistant')
  const head = el('div', isUser ? 'feed-user-head' : 'feed-assistant-head')
  if (isUser) {
    head.append(
      el('span', 'feed-user-who', '你'),
      el('span', 'timeline-card-time mono', formatClockTime(item.timestamp))
    )
  } else {
    head.append(
      el('span', 'feed-clock mono', formatClockTime(item.timestamp)),
      el('span', 'timeline-card-time', formatRelativeTime(item.timestamp, now))
    )
  }
  card.append(head)

  const rawText = item.text ?? ''
  const maxPreview = isUser ? 300 : 680
  const isLong = rawText.length > maxPreview
  const expanded = state.expandedMessages.has(item.id)
  const displayText = isLong && !expanded ? clipMarkdownPreview(rawText, maxPreview) : rawText

  const prose = el('div', 'feed-prose')
  appendFormattedProse(prose, displayText)
  card.append(prose)

  if (isLong) {
    const toggle = el('button', 'expand-link', expanded ? '收起内容' : `展开全文（共 ${rawText.length} 字）`)
    toggle.type = 'button'
    toggle.addEventListener('click', () => {
      if (state.expandedMessages.has(item.id)) state.expandedMessages.delete(item.id)
      else state.expandedMessages.add(item.id)
      state.autoScrollPinned = false
      renderDetailOnly()
    })
    card.append(toggle)
  }

  return card
}

function dedupeStatusEvents(events: readonly TimelineEvent[]): TimelineEvent[] {
  const result: TimelineEvent[] = []
  for (const evt of events) {
    const prev = result[result.length - 1]
    if (
      prev &&
      prev.agentId === evt.agentId &&
      prev.state === evt.state &&
      prev.rawState === evt.rawState &&
      prev.outcome === evt.outcome
    ) {
      result[result.length - 1] = evt
      continue
    }
    result.push(evt)
  }
  return result
}

function renderStatusEventCards(events: readonly TimelineEvent[], now: number): HTMLElement[] {
  const deduped = dedupeStatusEvents(events)
  return deduped.map((evt) => {
    const card = el('article', `timeline-card ${evt.state}`)
    const head = el('div', 'timeline-card-head')
    const who = el('span', 'timeline-card-who')
    who.append(el('span', `status-dot ${evt.state}`), el('span', undefined, evt.agentTitle))
    const time = el(
      'span',
      'timeline-card-time mono',
      `${formatClockTime(evt.timestamp)} · ${formatRelativeTime(evt.timestamp, now)}`
    )
    head.append(who, time)

    const prevCopy = evt.previousState ? `${stateLabel(evt.previousState)} → ` : ''
    const outcomeCopy = outcomeLabel(evt.outcome)
    const bodyText = `${prevCopy}${stateLabel(evt.state, evt.rawState)}${outcomeCopy ? `（${outcomeCopy}）` : ''}`
    const body = el('div', 'timeline-card-body', bodyText)

    const meta = el('div', 'timeline-card-meta')
    const dur = formatDuration(evt.durationMs)
    if (dur) meta.append(el('span', undefined, `上一阶段耗时 ${dur}`))
    card.append(head, body)
    if (meta.childElementCount > 0) card.append(meta)
    return card
  })
}

function updateJumpButtonVisibility(pane: HTMLElement, scrollEl: HTMLElement): void {
  const btn = pane.querySelector<HTMLButtonElement>('.jump-latest-btn')
  if (!btn) return
  const distFromBottom = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight
  const show = !state.autoScrollPinned && distFromBottom > 64
  btn.classList.toggle('visible', show)
}

function renderDetailPane(snapshot: TopologySnapshot, graph: TopologyGraph, now: number): HTMLElement {
  const pane = el('section', 'detail-pane')
  pane.setAttribute('aria-label', '只读实况详情')

  const backBar = el('div', 'detail-back-bar')
  const backBtn = el('button', 'back-btn', '← 返回拓扑')
  backBtn.type = 'button'
  backBtn.addEventListener('click', () => {
    state.mobileView = 'list'
    render()
  })
  backBar.append(backBtn, el('span', 'node-role', '只读实况'))
  pane.append(backBar)

  const selected = state.selectedId ? graph.nodeById.get(state.selectedId) : undefined
  if (!selected) {
    const empty = el('div', 'empty-state')
    empty.append(
      el('div', 'empty-title', '选择一个项目、工作区或分身'),
      el('div', 'empty-desc', '点击左侧任意节点查看它的工作区归属、实时对话与工具步骤。')
    )
    pane.append(empty)
    return pane
  }

  const cachedDetail = selected.agent ? sessionDetailCache.get(selected.agent.id) ?? null : null
  const isDetailLoading = selected.agent !== undefined && state.detailLoadingId === selected.agent.id
  const hasJournal = Boolean(cachedDetail && cachedDetail.source === 'journal' && cachedDetail.items.length > 0)

  const header = el('div', 'detail-header')

  // Breadcrumb: show only ancestor chain (deduplicated when folder workspace == project name)
  const crumb = el('nav', 'breadcrumb')
  crumb.setAttribute('aria-label', '节点归属路径')
  const ancestors = breadcrumbPath(graph, selected.id).slice(0, -1)
  const dedupedAncestors: TopologyNode[] = []
  for (const item of ancestors) {
    const prev = dedupedAncestors[dedupedAncestors.length - 1]
    if (prev && prev.title === item.title) {
      dedupedAncestors[dedupedAncestors.length - 1] = item
    } else {
      dedupedAncestors.push(item)
    }
  }
  if (dedupedAncestors.length > 0) {
    dedupedAncestors.forEach((item, index) => {
      if (index > 0) crumb.append(el('span', 'crumb-sep', '›'))
      const jump = el('button', undefined, item.title)
      jump.type = 'button'
      jump.addEventListener('click', () => selectNode(item.id, true))
      crumb.append(jump)
    })
    crumb.append(el('span', 'crumb-sep', '›'), el('span', 'crumb-role', selected.roleLabel))
  } else {
    crumb.append(el('span', 'crumb-role', selected.roleLabel))
  }
  header.append(crumb)

  const titleRow = el('div', 'detail-title-row')
  titleRow.append(el('h2', 'detail-title', selected.title))
  const badge = el('span', `state-badge ${selected.state}`)
  badge.append(el('span', `status-dot ${selected.state}`))
  badge.append(el('span', undefined, stateLabel(selected.state, selected.rawState)))
  titleRow.append(badge)
  header.append(titleRow)

  const metaGrid = el('div', 'detail-meta-grid')
  const addChip = (label: string, value: string, monospace = false, titleText?: string) => {
    const chip = el('span', `detail-chip${monospace ? ' mono' : ''}`)
    if (titleText) chip.title = titleText
    if (label) chip.append(el('span', 'label', label))
    chip.append(document.createTextNode(value))
    metaGrid.append(chip)
  }

  const fullModel = cachedDetail?.modelName ?? selected.agent?.modelName ?? null
  const effort = cachedDetail?.effort ?? selected.agent?.effort ?? null
  const displayModel = shortModelName(fullModel)
  if (selected.engineLabel || displayModel) {
    const modelPart = displayModel ? (effort ? `${displayModel} (${effort})` : displayModel) : null
    const combined = [selected.engineLabel, modelPart].filter(Boolean).join(' · ')
    addChip('', combined, true, fullModel ?? combined)
  }
  if (selected.branch) {
    addChip('分支', selected.branch, true)
  }
  if (selected.path) {
    addChip('路径', shortenPath(selected.path), true, selected.path)
  }
  if (selected.hostBadge) {
    addChip('宿主', selected.hostBadge)
  }
  if (selected.agent) {
    const agent = selected.agent
    if ((agent.state === 'working' || agent.state === 'attention') && agent.stateStartedAt) {
      addChip('已持续', formatDuration(now - agent.stateStartedAt) ?? '刚刚')
    }
    const tokenText = formatTokens(agent.totalTokens)
    if (tokenText) {
      addChip('Token', tokenText, true)
    }
    if (agent.outcome && agent.outcome !== 'success') {
      const outcomeText = outcomeLabel(agent.outcome)
      if (outcomeText) addChip('结果', outcomeText)
    }
  } else if (selected.workspace) {
    const childAgents = graph.childrenById.get(selected.id) ?? []
    if (childAgents.length > 0) {
      addChip('分身', String(childAgents.length), true)
    }
    if (selected.workspace.terminalCount > 0) {
      addChip('终端', String(selected.workspace.terminalCount), true)
    }
    if (selected.workspace.lastActivityAt) {
      addChip('最近活动', formatRelativeTime(selected.workspace.lastActivityAt, now))
    }
  } else if (selected.project) {
    const childWorkspaces = graph.childrenById.get(selected.id) ?? []
    if (childWorkspaces.length > 0) {
      addChip('工作区', String(childWorkspaces.length), true)
    }
    const liveTotal = selected.counts.working + selected.counts.attention + selected.counts.done
    if (liveTotal > 0) {
      addChip('活跃分身', String(liveTotal), true)
    }
  }
  if (metaGrid.childElementCount > 0) {
    header.append(metaGrid)
  }

  if (selected.agent?.taskTitle) {
    const taskBox = el('div', 'task-banner')
    taskBox.append(
      el('div', 'task-label', '派发任务'),
      el('div', undefined, selected.agent.taskTitle)
    )
    header.append(taskBox)
  }

  pane.append(header)

  const chatMessages =
    hasJournal && cachedDetail
      ? cachedDetail.items.filter((item) => item.kind === 'user' || item.kind === 'assistant')
      : []

  const scrollWrap = el('div', 'timeline-wrap')
  const timelineScroll = el('div', 'timeline-scroll')

  if (selected.kind === 'agent' && selected.agent) {
    if (isDetailLoading && !cachedDetail) {
      timelineScroll.append(el('div', 'feed-loading', '正在读取会话实况…'))
    } else if (chatMessages.length > 0) {
      const feedMeta = el('div', 'feed-meta-row')
      feedMeta.append(el('span', 'section-caption', `对话实况（${chatMessages.length} 条）`))
      if (selected.state === 'working') {
        const live = el('span', 'timeline-live-note')
        live.append(el('span', 'status-dot working'), el('span', undefined, '实时同步'))
        feedMeta.append(live)
      }
      timelineScroll.append(feedMeta)

      for (const msg of chatMessages) {
        timelineScroll.append(renderMessageCard(msg, now))
      }

      if (selected.state === 'working') {
        const workingStrip = el('div', 'chat-working-strip')
        const left = el('span', 'chat-working-left')
        left.append(el('span', 'status-dot working'), el('span', undefined, '模型正在处理中，稍后输出新回复…'))
        workingStrip.append(left)
        timelineScroll.append(workingStrip)
      }
    } else {
      const empty = el('div', 'empty-state')
      const createdInfo = selected.agent.createdAt
        ? `会话创建于 ${formatRelativeTime(selected.agent.createdAt, now)}。`
        : ''
      const title =
        selected.state === 'working'
          ? '正在等待模型输出回复…'
          : selected.agent.isHistoryOnly
            ? '该历史会话暂无对话记录'
            : '暂无对话记录'
      const desc =
        selected.state === 'working'
          ? '分身正在处理中，模型生成回复后会自动同步到此处。'
          : selected.agent.isHistoryOnly
            ? `${createdInfo}该历史会话未保留本地结构化对话正文。`
            : `${createdInfo}当前会话尚未产生对话记录，或该终端分身未写入结构化日志。`
      empty.append(el('div', 'empty-title', title), el('div', 'empty-desc', desc))
      timelineScroll.append(empty)
    }
  } else {
    const children = graph.childrenById.get(selected.id) ?? []
    if (children.length > 0) {
      const sectionTitle =
        selected.kind === 'project' ? `下属工作区（${children.length}）` : `下属分身（${children.length}）`
      timelineScroll.append(el('div', 'section-caption', sectionTitle))
      const list = el('div', 'child-list')
      for (const child of children) {
        const row = el('button', 'child-row')
        row.type = 'button'
        const left = el('div', 'child-row-left')
        left.append(el('span', `status-dot ${child.state}`))
        const meta = el('div', 'child-row-meta')
        meta.append(el('span', 'child-row-title', child.title))
        const subText = child.subtitle ?? (child.branch ? `分支 ${child.branch}` : null)
        if (subText) {
          meta.append(el('span', 'child-row-sub', subText))
        }
        left.append(meta)
        const rightWrap = el('div', 'child-row-right')
        const rightText = [stateLabel(child.state, child.rawState), child.modelLabel ?? child.engineLabel]
          .filter(Boolean)
          .join(' · ')
        rightWrap.append(el('span', 'node-role', rightText), el('span', 'child-chevron', '›'))
        row.append(left, rightWrap)
        row.addEventListener('click', () => selectNode(child.id, true))
        list.append(row)
      }
      timelineScroll.append(list)
    }

    const deduped = dedupeStatusEvents(eventsForNode(snapshot, selected, 'brief'))
    if (deduped.length > 0) {
      timelineScroll.append(el('div', 'feed-divider', `下属最近动态（${deduped.length}）`))
      for (const card of renderStatusEventCards(deduped.slice(-16), now)) {
        timelineScroll.append(card)
      }
    } else {
      const empty = el('div', 'empty-state')
      empty.append(
        el('div', 'empty-title', '点击上方任意分身查看详细实况'),
        el('div', 'empty-desc', '进入分身节点即可查看真实对话、工具调用与文件改动。')
      )
      timelineScroll.append(empty)
    }
  }

  const jumpBtn = el('button', 'jump-latest-btn', '↓ 回到最新')
  jumpBtn.type = 'button'
  jumpBtn.addEventListener('click', () => {
    state.autoScrollPinned = true
    timelineScroll.scrollTo({ top: timelineScroll.scrollHeight, behavior: 'smooth' })
    jumpBtn.classList.remove('visible')
  })

  timelineScroll.addEventListener(
    'scroll',
    () => {
      const dist = timelineScroll.scrollHeight - timelineScroll.scrollTop - timelineScroll.clientHeight
      state.autoScrollPinned = dist < 44
      updateJumpButtonVisibility(pane, timelineScroll)
    },
    { passive: true }
  )

  scrollWrap.append(timelineScroll, jumpBtn)
  pane.append(scrollWrap)
  return pane
}

function renderFooter(
  snapshot: TopologySnapshot | null,
  graph: TopologyGraph | null,
  now: number
): HTMLElement {
  const footer = el('footer', 'footer-bar')
  const keys = el('div')
  keys.append(
    el('span', 'kbd', '↑↓←→'),
    document.createTextNode(' 导航  '),
    el('span', 'kbd', 'F'),
    document.createTextNode(' 当前  '),
    el('span', 'kbd', 'R'),
    document.createTextNode(' 刷新')
  )
  let meta = '只读视图'
  if (snapshot) {
    const visibleProjects = graph ? graph.columns[0].reduce((sum, g) => sum + g.nodes.length, 0) : snapshot.counts.projects
    const visibleWorkspaces = graph ? graph.columns[1].reduce((sum, g) => sum + g.nodes.length, 0) : snapshot.counts.workspaces
    const projPart =
      visibleProjects < snapshot.counts.projects
        ? `${visibleProjects}/${snapshot.counts.projects} 项目`
        : `${snapshot.counts.projects} 项目`
    const wsPart =
      visibleWorkspaces < snapshot.counts.workspaces
        ? `${visibleWorkspaces}/${snapshot.counts.workspaces} 工作区`
        : `${snapshot.counts.workspaces} 工作区`
    const filterName =
      state.filter === 'working'
        ? '筛选：运行中'
        : state.filter === 'attention'
          ? '筛选：等你处理'
          : state.filter === 'done'
            ? '筛选：已完成'
            : null
    meta = [filterName, `${projPart} · ${wsPart}`, `更新于 ${formatRelativeTime(snapshot.generatedAt, now)}`]
      .filter(Boolean)
      .join(' · ')
  }
  footer.append(keys, el('span', undefined, meta))
  return footer
}

function expandAncestorsFor(graph: TopologyGraph, nodeId: string): void {
  let cursor = graph.nodeById.get(nodeId)?.parentId ?? null
  while (cursor) {
    state.collapsedIds.delete(cursor)
    cursor = graph.nodeById.get(cursor)?.parentId ?? null
  }
}

function applyIncomingSnapshot(snapshot: TopologySnapshot): void {
  state.snapshot = snapshot
  state.loading = false
  state.error = null

  const nextFocusKey = `${snapshot.focusedWorkspaceId ?? ''}|${snapshot.focusedAgentId ?? ''}`
  const focusChanged = nextFocusKey !== '|' && nextFocusKey !== state.lastFocusKey
  if (focusChanged) {
    state.lastFocusKey = nextFocusKey
  }

  let scrollSelectedIntoView = false
  if (state.followFocus && focusChanged) {
    const previewGraph = buildTopologyGraph(snapshot, {
      filter: state.filter,
      activeOnly: state.activeOnly,
      includeHistory: state.includeHistory
    })
    const targetId = resolveFocusSelection(
      previewGraph,
      snapshot.focusedWorkspaceId,
      snapshot.focusedAgentId
    )
    if (targetId) {
      if (state.selectedId !== targetId) {
        state.autoScrollPinned = true
      }
      state.selectedId = targetId
      expandAncestorsFor(previewGraph, targetId)
      scrollSelectedIntoView = true
    }
  }

  render(scrollSelectedIntoView)
  ensureSelectedAgentDetail(true)
}

function render(scrollSelectedIntoView = false): void {
  const now = Date.now()
  const prevTopoScroll = rootEl.querySelector<HTMLElement>('.topo-scroll, .tree-list')
  const savedTopoTop = prevTopoScroll?.scrollTop ?? 0
  const savedTopoLeft = prevTopoScroll?.scrollLeft ?? 0
  const prevTimelineScroll = rootEl.querySelector<HTMLElement>('.timeline-scroll')
  const savedTimelineTop = prevTimelineScroll?.scrollTop ?? 0
  const hadTimeline = prevTimelineScroll !== null
  const prevSelectedId = state.selectedId

  rootEl.dataset.layout = state.layout
  rootEl.dataset.mobileView = state.mobileView

  const snapshot = state.snapshot
  let graph: TopologyGraph | null = null
  if (snapshot) {
    graph = buildTopologyGraph(snapshot, {
      filter: state.filter,
      activeOnly: state.activeOnly,
      includeHistory: state.includeHistory
    })
    state.selectedId = resolveDefaultSelection(
      graph,
      state.selectedId,
      snapshot.focusedWorkspaceId,
      snapshot.focusedAgentId
    )
  }
  currentGraph = graph

  rootEl.replaceChildren()
  rootEl.append(renderTopBar(snapshot))

  const body = el('main', 'workspace-body')
  const topoPane = el('section', 'topo-pane')
  topoPane.setAttribute('aria-label', '项目与分身拓扑')
  topoPane.append(renderToolbar(snapshot, graph))

  if (snapshot && snapshot.warnings.length > 0) {
    topoPane.append(el('div', 'warning-strip', snapshot.warnings.join('；')))
  }

  if (state.loading && !snapshot) {
    const loading = el('div', 'empty-state')
    loading.append(
      el('div', 'empty-title', '正在汇总工作区与分身状态…'),
      el('div', 'empty-desc', '首次加载会枚举各工作区中的活跃 Agent 会话。')
    )
    topoPane.append(loading)
  } else if (state.error && !snapshot) {
    const err = el('div', 'empty-state')
    err.append(
      el('div', 'empty-title', '无法读取分身实况'),
      el('div', 'empty-desc', state.error)
    )
    topoPane.append(err)
  } else if (graph && graph.nodes.length === 0) {
    const empty = el('div', 'empty-state')
    empty.append(
      el('div', 'empty-title', state.filter === 'all' ? '当前没有可展示的工作区或分身' : '该筛选条件下暂无匹配分身'),
      el(
        'div',
        'empty-desc',
        state.filter === 'all'
          ? '可切换显示全部工作区或包含近期历史会话。'
          : '可清除顶部状态筛选以恢复查看全部工作区与分身。'
      )
    )
    if (state.filter !== 'all') {
      const resetBtn = el('button', 'empty-action-btn', '显示全部状态')
      resetBtn.type = 'button'
      resetBtn.addEventListener('click', () => {
        state.filter = 'all'
        render()
      })
      empty.append(resetBtn)
    } else if (state.activeOnly) {
      const showAllBtn = el('button', 'empty-action-btn', '显示全部工作区')
      showAllBtn.type = 'button'
      showAllBtn.addEventListener('click', () => {
        state.activeOnly = false
        render()
      })
      empty.append(showAllBtn)
    }
    topoPane.append(empty)
  } else if (graph) {
    topoPane.append(state.viewMode === 'graph' ? renderGraphView(graph, now) : renderTreeView(graph, now))
  }

  body.append(topoPane)
  let detailPaneEl: HTMLElement | null = null
  if (snapshot && graph) {
    detailPaneEl = renderDetailPane(snapshot, graph, now)
    body.append(detailPaneEl)
  }
  rootEl.append(body)
  rootEl.append(renderFooter(snapshot, graph, now))

  const nextTopoScroll = rootEl.querySelector<HTMLElement>('.topo-scroll, .tree-list')
  if (nextTopoScroll) {
    nextTopoScroll.scrollTop = savedTopoTop
    nextTopoScroll.scrollLeft = savedTopoLeft
  }
  if (scrollSelectedIntoView && state.selectedId) {
    const selectedEl = rootEl.querySelector<HTMLElement>(
      `[data-node-id="${CSS.escape(state.selectedId)}"]`
    )
    selectedEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }

  const nextTimelineScroll = detailPaneEl?.querySelector<HTMLElement>('.timeline-scroll') ?? null
  if (detailPaneEl && nextTimelineScroll) {
    if (state.autoScrollPinned || prevSelectedId !== state.selectedId) {
      requestAnimationFrame(() => {
        nextTimelineScroll.scrollTop = nextTimelineScroll.scrollHeight
        updateJumpButtonVisibility(detailPaneEl!, nextTimelineScroll)
      })
    } else if (hadTimeline) {
      nextTimelineScroll.scrollTop = savedTimelineTop
      updateJumpButtonVisibility(detailPaneEl, nextTimelineScroll)
    }
  }

  if (prevSelectedId !== state.selectedId) {
    ensureSelectedAgentDetail(false)
  }
}

async function fetchSnapshot(isManual = false): Promise<void> {
  if (isManual) state.refreshing = true
  render()
  try {
    const snapshot = await orca.plugin.request('topology.snapshot')
    state.refreshing = false
    applyIncomingSnapshot(snapshot)
    return
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    state.error = message
  } finally {
    state.loading = false
    state.refreshing = false
    if (state.error) render()
  }
}

function setupKeyboardNavigation(): void {
  window.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === 'Escape' && state.layout === 'narrow' && state.mobileView === 'detail') {
      state.mobileView = 'list'
      render()
      return
    }
    if (event.key === 'r' || event.key === 'R') {
      void fetchSnapshot(true)
      ensureSelectedAgentDetail(true)
      return
    }
    if (event.key === 'f' || event.key === 'F') {
      jumpToFocusedSession()
      return
    }
    if (!currentGraph) return
    if (
      event.key === 'ArrowUp' ||
      event.key === 'ArrowDown' ||
      event.key === 'ArrowLeft' ||
      event.key === 'ArrowRight' ||
      event.key === 'Home' ||
      event.key === 'End'
    ) {
      const nextId = navigateGraphKey(currentGraph, state.selectedId, event.key)
      if (nextId) {
        event.preventDefault()
        selectNode(nextId, false)
        const targetEl = rootEl.querySelector<HTMLElement>(`[data-node-id="${CSS.escape(nextId)}"]`)
        targetEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        targetEl?.focus()
      }
    }
  })
}

function bootstrap(): void {
  const shellObserver = new ResizeObserver((entries) => {
    const width = entries[0]?.contentRect.width ?? window.innerWidth
    updateLayoutFromWidth(width)
  })
  shellObserver.observe(rootEl)

  orca.plugin.on('topology.updated', ({ snapshot }) => {
    applyIncomingSnapshot(snapshot)
  })

  orca.on('theme', () => {
    render()
  })

  setupKeyboardNavigation()
  render()
  void fetchSnapshot(false)

  // Live-refresh the selected agent's rich feed while active (only updates detail pane).
  setInterval(() => {
    const selectedAgent = getSelectedAgent(currentGraph)
    if (selectedAgent && (selectedAgent.state === 'working' || selectedAgent.state === 'attention')) {
      void fetchSessionDetail(selectedAgent, true)
    }
  }, 3_500)

  // Gently refresh relative timestamps without disturbing text selection.
  setInterval(() => {
    if (state.snapshot && !hasActiveTextSelection()) {
      render()
    }
  }, 30_000)
}

bootstrap()
