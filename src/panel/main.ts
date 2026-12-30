import {
  breadcrumbPath,
  nodeStatus,
  nodeIcon,
  childKeys,
  distinctTask,
  summarizeChildren,
  buildTopologyGraph,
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
  type TopologyGraph,
  type TopologyNode
} from '../model.ts'
import type {
  AgentRecord,
  SessionTimelineItem,
  TimelineEvent,
  TopologySnapshot
} from '../protocol.ts'
import '../protocol.ts'

import { bindTime, button, el, icon, refreshTimes } from './dom.ts'
import { renderGraphView } from './graph.ts'
import { createDetailFeed, createSnapshotFeed } from './refresh.ts'

const rootEl = document.getElementById('app') as HTMLDivElement
const split = window.matchMedia('(min-width: 720px)')
const state = {
  snapshot: null as TopologySnapshot | null,
  refreshing: false,
  error: null as string | null,
  detailOpen: false,
  filter: 'all' as NodeFilter,
  activeOnly: true,
  execution: false,
  includeHistory: false,
  followFocus: true,
  explicitWorkspace: false,
  selectedId: null as string | null,
  autoScrollPinned: true,
  expandedTitle: false,
  metadataOpen: false,
  openStates: new Set<TopologyNode['state']>(['working']),
  expandedGroups: new Set<string>(),
  expandedMessages: new Set<string>()
}

let currentGraph: TopologyGraph | null = null
let disconnectGraph: (() => void) | undefined
let lastSelection: string | null = null
let topologyTop = 0
let timelineTop = 0
let readingAnchors: { id: string; offset: number }[] = []
let headerTop = 0
let deferredDetail = false
let lastContact = performance.now()
const snapshots = createSnapshotFeed(
  () => orca.plugin.request('topology.snapshot'),
  applyIncomingSnapshot,
  change => hasActiveTextSelection() &&
    (change instanceof Error || !state.followFocus || !focusChanged(change)),
  busy => {
    state.refreshing = busy
    rootEl.querySelector('[data-key="refresh"]')?.setAttribute('aria-busy', String(busy))
  }
)
const details = createDetailFeed(
  input => orca.plugin.request('session.detail', input),
  () => {
    if (hasActiveTextSelection()) deferredDetail = true
    else renderDetailOnly()
  },
  () => Boolean(rootEl.querySelector('.detail-pane'))
)

function hasActiveTextSelection(): boolean {
  const selection = window.getSelection()
  return Boolean(selection && !selection.isCollapsed && selection.toString().trim().length > 0)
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

function selectedAgent(): AgentRecord | null {
  if (!state.selectedId || !currentGraph) return null
  return currentGraph.nodeById.get(state.selectedId)?.agent ?? null
}

function saveScroll(): void {
  topologyTop = rootEl.querySelector('.topo-scroll')?.scrollTop ?? topologyTop
  headerTop = rootEl.querySelector('.detail-header')?.scrollTop ?? headerTop
  const scroll = rootEl.querySelector<HTMLElement>('.timeline-scroll')
  if (!scroll) return
  timelineTop = scroll.scrollTop
  readingAnchors = []
  // A push may arrive before the scroll event from a user gesture.
  if (state.autoScrollPinned && !scroll.dataset.jumping && !nearBottom(scroll)) {
    state.autoScrollPinned = false
  }
  // Keep all visible anchors in case the first leaves the journal window.
  if (!state.autoScrollPinned) {
    const viewport = scroll.getBoundingClientRect()
    for (const message of Array.from(scroll.querySelectorAll<HTMLElement>('[data-message-id]'))) {
      const rect = message.getBoundingClientRect()
      if (rect.top >= viewport.bottom) break
      if (rect.bottom > viewport.top) {
        readingAnchors.push({ id: message.dataset.messageId!, offset: rect.top - viewport.top })
      }
    }
  }
}

function restoreDetailScroll(): void {
  const header = rootEl.querySelector('.detail-header')
  const scroll = rootEl.querySelector<HTMLElement>('.timeline-scroll')
  if (header) header.scrollTop = headerTop
  if (!scroll) return
  if (state.autoScrollPinned) scroll.scrollTop = scroll.scrollHeight
  else {
    let top = timelineTop
    for (const { id, offset } of readingAnchors) {
      const anchor = scroll.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
      if (!anchor) continue
      top = anchor.getBoundingClientRect().top - scroll.getBoundingClientRect().top - offset
      break
    }
    scroll.scrollTop = top
  }
  updateJumpButtonVisibility(scroll)
}

function activeKey(): string | undefined {
  return document.activeElement instanceof HTMLElement ? document.activeElement.dataset.key : undefined
}

function visibleControl(key: string): HTMLElement | undefined {
  const escaped = CSS.escape(key)
  const target = rootEl.querySelector<HTMLElement>(`[data-key="${escaped}"]`)
  if (target?.offsetWidth) return target
  // Narrow branched graphs expose the same ancestors as breadcrumb buttons.
  return rootEl.querySelector<HTMLElement>(`.scope-label[data-node-id="${escaped}"]`) ?? undefined
}

function restoreFocus(key?: string): void {
  if (!key) return
  visibleControl(key)?.focus({ preventScroll: true })
}

function renderDetailOnly(): void {
  const pane = rootEl.querySelector('.detail-pane')
  if (!pane || !state.snapshot || !currentGraph) return
  const key = activeKey()
  saveScroll()
  pane.replaceWith(renderDetailPane(state.snapshot, currentGraph, Date.now()))
  restoreDetailScroll()
  restoreFocus(key)
}

function selectNode(id: string, inspect: boolean, explicit = true): void {
  const node = currentGraph?.nodeById.get(id)
  if (node && !node.agent) state.execution = false
  if (state.execution && node?.agent) state.openStates.add(node.agent.state)
  state.explicitWorkspace = explicit && (node?.kind === 'workspace' || node?.project?.threadGroup === true)
  state.selectedId = id
  if (inspect && !split.matches) state.detailOpen = true
  render({ reveal: true, focusKey: state.detailOpen ? 'back' : id, sync: inspect })
}

function backToGraph(): void {
  state.detailOpen = false
  render({ reveal: true, focusKey: state.selectedId ?? undefined })
}

// An explicit jump should not silently land on a different agent just
// because the focused one is outside the current status filter.
function filteredFocus(snapshot: TopologySnapshot, graph: TopologyGraph): boolean {
  if (state.filter === 'all') return false
  if (snapshot.focusedAgentId) return !graph.nodeById.has('agent:' + snapshot.focusedAgentId)
  return Boolean(snapshot.focusedWorkspaceId && !graph.nodeById.has('workspace:' + snapshot.focusedWorkspaceId))
}

function jumpToFocusedSession(): void {
  const snapshot = state.snapshot
  if (!snapshot || !currentGraph) return
  if (filteredFocus(snapshot, currentGraph)) {
    const target = snapshot.agents.find(a => a.id === snapshot.focusedAgentId)
    if (state.execution && target) state.openStates.add(target.state)
    state.filter = 'all'
    render({ follow: true, reveal: true })
    return
  }
  const target = resolveFocusSelection(currentGraph, snapshot.focusedWorkspaceId, snapshot.focusedAgentId)
  if (target) selectNode(target, false, false)
  else render()
}

function renderTopBar(snapshot: TopologySnapshot | null, graph: TopologyGraph | null): HTMLElement {
  const bar = el('header', 'top-bar')
  const filters = el('div', 'filters')
  filters.setAttribute('role', 'group')
  filters.setAttribute('aria-label', '按状态筛选')
  const labels = { working: '运行中', attention: '待处理', done: '已结束' }
  for (const kind of ['working', 'attention', 'done'] as const) {
    const count = snapshot?.counts[kind] ?? 0
    if (count >= 100) filters.classList.add('dense')
    const active = state.filter === kind
    const label = labels[kind]
    const btn = button(kind, 'filter', active ? '取消筛选，显示全部状态' : `仅显示${label} agent`, () => {
      state.filter = active ? 'all' : kind
      if (state.execution && !active) state.openStates.add(kind)
      render({ reveal: true, follow: active && state.followFocus })
    })
    btn.setAttribute('aria-pressed', String(active))
    btn.disabled = !active && !count
    btn.append(icon(active ? 'close' : kind), el('span', undefined, label), el('span', 'count', String(count)))
    filters.append(btn)
  }

  function toggle(key: string, label: string, on: boolean, tip: string, action: () => void): HTMLButtonElement {
    const btn = button(key, 'toggle', tip, action)
    btn.setAttribute('aria-pressed', String(on))
    const box = el('span', 'checkbox')
    box.append(icon('check'))
    btn.append(box, el('span', undefined, label))
    return btn
  }
  const controls = el('div', 'controls')
  const activeTip = state.activeOnly
    ? '显示全部已打开会话和工作区'
    : '隐藏空闲会话和空工作区，保留当前、未读和有活动的分支'
  const active = toggle('active', '仅看活跃', state.activeOnly, activeTip, () => {
    state.activeOnly = !state.activeOnly
    render({ reveal: true })
  })
  const historyTip = state.filter !== 'all' ? '取消状态筛选后可显示历史会话'
    : `显示 ${snapshot?.counts.history ?? 0} 条历史会话，含 subagent 工作记录`
  const history = toggle('history', '含历史', state.includeHistory && state.filter === 'all', historyTip, () => {
    state.includeHistory = !state.includeHistory
    render({ reveal: true })
  })
  history.disabled = state.filter !== 'all'
  const follow = toggle('follow', '跟随焦点', state.followFocus, '切换工作区或标签时自动定位当前会话', () => {
    state.followFocus = !state.followFocus
    if (state.followFocus) jumpToFocusedSession()
    else render()
  })
  const locate = button('locate', 'icon-btn', '回到当前会话（F）', jumpToFocusedSession)
  locate.setAttribute('aria-label', '回到当前会话')
  if (snapshot && graph && filteredFocus(snapshot, graph)) {
    locate.title = '清除筛选并回到当前会话（F）'
  } else {
    locate.disabled = !snapshot || !graph || !resolveFocusSelection(graph, snapshot.focusedWorkspaceId, snapshot.focusedAgentId)
  }
  locate.append(icon('locate'))
  if (!state.execution) controls.append(active)
  controls.append(history, follow)
  const refresh = button('refresh', 'icon-btn', '立即刷新（R）', () => void snapshots.refresh(true))
  if (snapshot) refresh.title += ` · 上次更新 ${formatClockTime(snapshot.generatedAt)}`
  refresh.setAttribute('aria-label', '刷新')
  refresh.setAttribute('aria-busy', String(state.refreshing))
  refresh.append(icon('refresh'))
  if (state.detailOpen) {
    const label = state.execution ? '返回全局执行' : '返回拓扑'
    const back = button('back', 'back-btn', label + '（Esc）', backToGraph)
    back.append(icon('back'), el('span', undefined, label))
    bar.append(back, refresh)
  } else {
    bar.append(filters, controls, locate, refresh)
  }
  return bar
}

function renderMessageCard(item: SessionTimelineItem, now: number): HTMLElement {
  if (item.kind === 'tool') {
    const row = el('div', 'tool-step')
    row.dataset.messageId = item.id
    row.append(icon('agent'), el('span', 'tool-label', item.text),
      el('span', 'timeline-card-time', item.timestamp ? formatClockTime(item.timestamp) : '—'))
    return row
  }
  const isUser = item.kind === 'user'
  const card = el('article', isUser ? 'feed-user' : 'feed-assistant')
  card.dataset.messageId = item.id
  const head = el('div', 'message-head')
  const clock = el('span', 'timeline-card-time', item.timestamp > 0 ? formatClockTime(item.timestamp) : '—')
  if (item.timestamp > 0) bindTime(clock, now, at => formatRelativeTime(item.timestamp, at), 'title')
  if (item.kind === 'failure') {
    card.classList.add('failure-reason')
    head.append(el('span', 'message-role', '失败原因'))
  } else if (item.kind === 'summary' || (isUser && details.current?.request.child)) {
    head.append(el('span', 'message-role', isUser ? '任务' : '结果摘要'))
  }
  head.append(clock)
  card.append(head)

  const rawText = item.text
  const maxPreview = isUser ? 300 : 680
  const isLong = rawText.length > maxPreview
  const expanded = state.expandedMessages.has(item.id)
  const displayText = isLong && !expanded ? clipMarkdownPreview(rawText, maxPreview) : rawText

  const prose = el('div', 'feed-prose')
  appendFormattedProse(prose, displayText)
  card.append(prose)

  if (isLong) {
    const label = item.truncated ? '展开预览（内容已截断）' : `展开全文（共 ${rawText.length} 字）`
    const toggle = el('button', 'expand-link', expanded ? '收起内容' : label)
    toggle.type = 'button'
    toggle.dataset.key = 'expand:' + item.id
    toggle.setAttribute('aria-expanded', String(expanded))
    toggle.addEventListener('click', () => {
      if (state.expandedMessages.has(item.id)) state.expandedMessages.delete(item.id)
      else state.expandedMessages.add(item.id)
      state.autoScrollPinned = false
      renderDetailOnly()
    })
    card.append(toggle)
  }
  if (item.truncated && (!isLong || expanded)) {
    card.append(el('span', 'timeline-card-time', '内容已截断，仅显示部分消息'))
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
  return events.map((evt) => {
    const card = el('article', `timeline-card ${evt.state}`)
    const head = el('div', 'timeline-card-head')
    const who = el('span', 'timeline-card-who')
    who.append(icon(evt.state), el('span', undefined, evt.agentTitle))
    const time = el('span', 'timeline-card-time mono')
    const clock = formatClockTime(evt.timestamp)
    bindTime(time, now, at => `${clock} · ${formatRelativeTime(evt.timestamp, at)}`)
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

function nearBottom(scroll: HTMLElement): boolean {
  return scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight < 44
}

function updateJumpButtonVisibility(scroll: HTMLElement): void {
  const btn = scroll.parentElement?.querySelector<HTMLButtonElement>('.jump-latest-btn')
  if (btn) btn.hidden = state.autoScrollPinned || nearBottom(scroll)
}

function emptyState(title: string, explanation: string, label?: string, action?: () => void): HTMLElement {
  const empty = el('div', 'empty-state')
  empty.setAttribute('role', 'status')
  empty.append(icon('network'), el('div', 'empty-title', title), el('div', 'empty-desc', explanation))
  if (label && action) {
    const btn = button('recover', 'empty-action', label, action)
    btn.textContent = label
    empty.append(btn)
  }
  return empty
}

function renderDetailHeader(graph: TopologyGraph, selected: TopologyNode, now: number): HTMLElement {
  const child = selected.child
  const detail = details.current?.detail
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
      if (index > 0) crumb.append(icon('next'))
      const jump = el('button', undefined, item.title)
      jump.title = item.title
      jump.dataset.key = 'crumb:' + item.id
      jump.type = 'button'
      jump.addEventListener('click', () => selectNode(item.id, true))
      crumb.append(jump)
    })
    if (child) crumb.append(icon('next'), el('span', 'crumb-role', selected.roleLabel))
    header.append(crumb)
  }

  const titleRow = el('div', 'detail-title-row')
  const title = el('h2', 'detail-title')
  title.title = selected.title
  if (selected.title.length > 20) {
    const expand = button('title', '', state.expandedTitle ? '收起名称' : '显示完整名称', () => {
      state.expandedTitle = !state.expandedTitle
      renderDetailOnly()
    })
    expand.setAttribute('aria-expanded', String(state.expandedTitle))
    expand.append(el('span', undefined, selected.title), icon('down'))
    title.append(expand)
  } else {
    title.textContent = selected.title
  }
  titleRow.append(title)
  const badge = el('span', `state-badge ${selected.state}`)
  const status = nodeStatus(selected)
  badge.classList.toggle('failed', status === '失败')
  badge.append(icon(nodeIcon(selected)), el('span', undefined, status))
  titleRow.append(badge)
  header.append(titleRow)

  const metaGrid = el('div', 'detail-meta-grid')
  const extra = el('div', 'extra-meta')
  const addChip = (label: string, value: string | ((at: number) => string), monospace = false,
    titleText?: string, target = metaGrid) => {
    const chip = el('span', `detail-chip${monospace ? ' mono' : ''}`)
    if (label) chip.append(el('span', 'label', label))
    const text = el('span', 'chip-value')
    if (typeof value === 'string') {
      chip.title = titleText ?? value
      text.textContent = value
    } else {
      bindTime(text, now, value)
      bindTime(chip, now, value, 'title')
    }
    chip.append(text)
    target.append(chip)
  }

  const fullModel = detail?.modelName ?? (child ? child.model : selected.agent?.modelName) ?? null
  const effort = detail?.effort ?? (child ? child.effort : selected.agent?.effort) ?? null
  const displayModel = shortModelName(fullModel)
  if (selected.engineLabel || displayModel) {
    const modelPart = displayModel ? (effort ? `${displayModel} (${effort})` : displayModel) : null
    const combined = [selected.engineLabel, modelPart].filter(Boolean).join(' · ')
    addChip('', combined, true, fullModel ?? combined)
  }
  if (selected.branch) {
    addChip('分支', selected.branch, true, undefined, extra)
  }
  if (selected.path) {
    addChip('路径', shortenPath(selected.path), true, selected.path, extra)
  }
  if (selected.hostBadge) {
    addChip('宿主', selected.hostBadge)
  }
  if (child) {
    if (child.startedAt) {
      addChip('开始', formatClockTime(child.startedAt), true, new Date(child.startedAt).toLocaleString())
      if (child.settledAt) addChip('耗时', formatDuration(child.settledAt - child.startedAt) ?? '—')
      else if (child.state === 'working') addChip('已持续', at => formatDuration(at - child.startedAt) ?? '刚刚')
    }
  } else if (selected.agent) {
    const agent = selected.agent
    const started = agent.state === 'working' && agent.turn?.endedAt === null
      ? agent.turn.startedAt : agent.stateStartedAt
    if ((agent.state === 'done' || agent.isHistoryOnly) && agent.turn?.durationMs != null) {
      addChip('本轮耗时', formatDuration(agent.turn.durationMs) ?? '—')
    }
    if ((agent.state === 'working' || agent.state === 'attention') && started) {
      addChip('已持续', at => formatDuration(at - started) ?? '刚刚')
    }
    if (agent.state === 'working' && agent.turn?.tool) addChip('当前工具', agent.turn.tool, true)
    const outcome = agent.outcome ?? agent.turn?.outcome
    if (outcome && outcome !== 'success' && (agent.isHistoryOnly || agent.state === 'done')) {
      const outcomeText = outcomeLabel(outcome)
      if (outcomeText && outcomeText !== status) addChip('结果', outcomeText)
    }
  } else if (selected.workspace) {
    if (selected.workspace.terminalCount > 0) {
      addChip('终端', String(selected.workspace.terminalCount), true)
    }
    const lastActivity = selected.workspace.lastActivityAt
    if (lastActivity) {
      addChip('最近活动', at => formatRelativeTime(lastActivity, at))
    }
  }
  const tokens = formatTokens(child ? child.tokens : selected.agent?.totalTokens ?? null)
  if (tokens) addChip('Token', tokens, true, undefined, extra)
  if (extra.childElementCount) {
    const label = state.metadataOpen ? '收起详情' : '更多详情'
    const toggle = button('metadata', 'metadata-toggle', label, () => {
      state.metadataOpen = !state.metadataOpen
      renderDetailOnly()
    })
    toggle.setAttribute('aria-expanded', String(state.metadataOpen))
    toggle.setAttribute('aria-controls', 'extra-meta')
    toggle.append(el('span', undefined, state.metadataOpen ? '收起' : '更多'), icon('next'))
    metaGrid.append(toggle)
    extra.id = 'extra-meta'
    extra.hidden = !state.metadataOpen
  }
  if (metaGrid.childElementCount) header.append(metaGrid)
  if (extra.childElementCount) header.append(extra)

  if (!child && selected.agent?.subagents?.length) {
    const children = selected.agent.subagents
    const stats = summarizeChildren(children)
    const line = el('div', 'run-summary')
    line.append(el('strong', undefined, children.length + ' subagent'))
    for (const [key, label] of [['working', '运行中'], ['waiting', '待处理'], ['ended', '已结束'], ['idle', '空闲'], ['unknown', '未确认']] as const) {
      if (stats[key]) line.append(el('span', key, label + ' ' + stats[key]))
    }
    if (stats.failed) {
      const last = graph.childrenById.get(selected.id)?.filter(n => n.child?.state === 'failed').at(-1)
      if (last) {
        const jump = button('failed-child', 'failed text-btn', '查看最近启动的失败 subagent', () => selectNode(last.id, true))
        jump.textContent = '失败 ' + stats.failed
        line.append(jump)
      }
    }
    if (stats.peak !== null && stats.peak > 1) {
      const peak = el('span', 'peak', '并发峰值 ' + stats.peak)
      peak.title = '按当前会话中 subagent 的起止时间计算，含等待时间'
      line.append(peak)
    }
    header.append(line)
  }
  const task = !child && selected.agent ? distinctTask(selected.agent) : null
  if (task) {
    const taskBox = el('div', 'task-banner')
    taskBox.title = task
    taskBox.append(
      el('span', 'task-label', '任务'),
      el('div', undefined, task)
    )
    header.append(taskBox)
  }

  return header
}

function renderDetailPane(snapshot: TopologySnapshot, graph: TopologyGraph, now: number): HTMLElement {
  const pane = el('section', 'detail-pane')
  pane.setAttribute('aria-label', '只读实况详情')
  const selected = graph.nodeById.get(state.selectedId!)!
  const child = selected.child
  const detail = details.current?.detail
  const detailFailed = details.current?.failed
  pane.append(renderDetailHeader(graph, selected, now))

  const scrollWrap = el('div', 'timeline-wrap')
  const timelineScroll = el('div', 'timeline-scroll')
  timelineScroll.tabIndex = 0
  timelineScroll.dataset.key = 'timeline'
  timelineScroll.setAttribute('role', 'region')
  timelineScroll.setAttribute('aria-label', selected.agent ? '对话实况' : '下属节点与动态')

  if (selected.agent) {
    // Orca renders these standalone assistant directives as UI events, not replies.
    // Leave user text, inline examples and diagnostic messages untouched.
    const messages = (detail?.items ?? []).filter(item => item.kind !== 'assistant' ||
      !/^::browser-complete\{title="(?:[^"\\\r\n]|\\.)*"\}$/.test(item.text.trim()))
    if (child && detail?.before !== undefined) {
      const older = button('earlier', 'load-earlier', '加载更早的工作记录', () => {
        state.autoScrollPinned = false
        older.disabled = true
        void details.refresh(false, true).finally(() => { older.disabled = false })
      })
      older.textContent = '查看更早记录'
      timelineScroll.append(older)
    }
    if (detailFailed) {
      const warning = el('div', 'warning-strip', detail ? '实况更新失败，保留上次内容。' : '暂时无法读取对话实况。')
      const retry = button('retry-detail', 'text-btn', '重新读取会话', () => void details.refresh())
      retry.textContent = '重试'
      warning.append(retry)
      pane.append(warning)
    }
    if (messages.length) {
      const feedMeta = el('div', 'feed-meta-row')
      feedMeta.append(el('span', 'section-caption', child ? '工作历史' : '对话实况'))
      pane.append(feedMeta)
      for (const msg of messages) timelineScroll.append(renderMessageCard(msg, now))
      if (child?.state === 'failed' && !messages.some(m => m.kind === 'failure')) {
        timelineScroll.append(el('div', 'section-caption', 'Orca 未记录可见的失败原因。'))
      }
    } else if (details.current && !detail && !detailFailed) {
      timelineScroll.append(el('div', 'feed-loading', '正在读取会话实况…'))
    } else if (!detailFailed) {
      const waiting = selected.state === 'working' && details.current
      const hint = child?.state === 'failed' ? 'Orca 未记录可见的失败原因。'
        : child && !waiting ? 'Orca 未保留这个 subagent 的可见回复或工具记录。'
        : selected.isHistoryOnly ? '这条历史会话没有保留本地对话正文。'
        : waiting ? '有新回复时会自动显示在这里。' : '会话尚未产生消息，或本地没有可读取的对话记录。'
      timelineScroll.append(emptyState(waiting ? '等待回复' : '暂无对话记录', hint))
    }
  } else {
    const children = graph.childrenById.get(selected.id) ?? []
    if (children.length > 0) {
      const kind = selected.kind === 'project' && !selected.project?.threadGroup ? '下属工作区' : '下属 agent'
      const sectionTitle = children.length > 1 ? `${kind}（${children.length}）` : kind
      timelineScroll.append(el('div', 'section-caption', sectionTitle))
      const list = el('div', 'child-list')
      for (const child of children) {
        const row = el('button', 'child-row')
        row.type = 'button'
        row.dataset.key = 'child:' + child.id
        row.title = child.title
        const left = el('div', 'child-row-left')
        left.append(icon(child.state))
        const meta = el('div', 'child-row-meta')
        meta.append(el('span', 'child-row-title', child.title))
        const subText = child.subtitle ?? (child.branch ? `分支 ${child.branch}` : null)
        if (subText) {
          meta.append(el('span', 'child-row-sub', subText))
        }
        left.append(meta)
        const rightWrap = el('div', 'child-row-right')
        const rightText = [nodeStatus(child), child.modelLabel ?? child.engineLabel]
          .filter(Boolean)
          .join(' · ')
        rightWrap.append(el('span', 'node-role', rightText), icon('next'))
        row.append(left, rightWrap)
        row.addEventListener('click', () => selectNode(child.id, true))
        list.append(row)
      }
      timelineScroll.append(list)
    }

    const deduped = dedupeStatusEvents(eventsForNode(snapshot, selected)).slice(-16)
    if (deduped.length > 0) {
      timelineScroll.append(el('div', 'feed-divider', '下属最近动态'))
      for (const card of renderStatusEventCards(deduped, now)) {
        timelineScroll.append(card)
      }
    } else if (!children.length) {
      timelineScroll.append(emptyState(
        selected.project ? '暂无工作区' : '暂无 agent',
        selected.project ? '在此项目中创建工作区后，将在这里显示。' : '在此工作区开启会话后，将在这里显示。'
      ))
    }
  }

  scrollWrap.append(timelineScroll)
  if (selected.agent) {
    const jump = button('latest', 'jump-latest-btn', '回到最新消息', () => {
      state.autoScrollPinned = true
      timelineScroll.dataset.jumping = 'true'
      timelineScroll.scrollTo({
        top: timelineScroll.scrollHeight,
        behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'
      })
      timelineScroll.focus({ preventScroll: true })
      jump.hidden = true
    })
    jump.hidden = true
    jump.append(icon('down'), el('span', undefined, '回到最新'))
    scrollWrap.append(jump)
    const trackScroll = () => {
      if (!timelineScroll.isConnected || timelineScroll.dataset.jumping) return
      state.autoScrollPinned = nearBottom(timelineScroll)
      updateJumpButtonVisibility(timelineScroll)
    }
    timelineScroll.addEventListener('scroll', trackScroll, { passive: true })
    timelineScroll.addEventListener('scrollend', () => {
      delete timelineScroll.dataset.jumping
      trackScroll()
    })
  }
  pane.append(scrollWrap)
  return pane
}

// A disclosure near the bottom of the viewport must reveal more than
// its chevron. Keep the trigger in view even for very large histories.
function revealDisclosure(key: string, open: boolean): void {
  const trigger = visibleControl(key)
  const scroll = trigger?.closest('.topo-scroll')
  if (!trigger || !scroll) return
  const branch = trigger.closest('.agent-branch')
  if (!open || !branch) {
    trigger.scrollIntoView({ block: 'nearest' })
    return
  }
  const outer = trigger.classList.contains('branch-toggle')
  const start = outer ? branch : trigger
  const trail = outer ? branch.previousElementSibling : null
  const top = trail?.matches('.scope-trail') && trail.clientHeight
    ? trail.getBoundingClientRect().top : start.getBoundingClientRect().top
  const viewport = scroll.getBoundingClientRect()
  const room = top - viewport.top - parseFloat(getComputedStyle(scroll).scrollPaddingTop)
  const clipped = branch.getBoundingClientRect().bottom - viewport.bottom + 10
  scroll.scrollTop += Math.min(room, Math.max(0, clipped))
  if (outer && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    // Reveal from the port without transforming any of the SVG endpoints.
    branch.querySelector('.child-rail')?.animate(
      [{ clipPath: 'inset(0 100% 0 0)', opacity: 0 }, { clipPath: 'inset(0)', opacity: 1 }],
      { duration: 165, easing: 'ease-out' }
    )
  }
}

function renderTopology(graph: TopologyGraph | null, now: number): HTMLElement {
  const pane = el('section', 'topo-pane')
  pane.setAttribute('aria-label', state.execution ? '全局执行' : '项目与 agent 拓扑')
  const modes = el('div', 'view-bar')
  const switcher = el('div', 'view-switch')
  switcher.setAttribute('role', 'group')
  switcher.setAttribute('aria-label', '查看方式')
  for (const [key, label] of [['topology','拓扑'],['execution','全局执行']] as const) {
    const execution = key === 'execution'
    const option = button(key, 'view-option', execution ? '按执行状态跨项目查看会话' : '按项目与工作区查看会话', () => {
      if (state.execution === execution) return
      state.execution = execution
      render({ reveal: true, focusKey: key })
    })
    option.setAttribute('aria-pressed', String(state.execution === execution))
    option.append(icon(execution ? 'list' : 'network'), el('span', undefined, label))
    switcher.append(option)
  }
  modes.append(switcher)
  pane.append(modes)
  if (!graph) {
    pane.append(state.error
      ? emptyState('无法读取 agent 实况', state.error, '重新加载', () => void snapshots.refresh(true))
      : emptyState('正在汇总工作区与 agent 状态…', '首次加载需要读取各工作区的会话信息。'))
  } else if (!graph.nodes.length || (state.execution && !graph.columns[2].length)) {
    if (state.filter !== 'all') {
      pane.append(emptyState('没有匹配的 agent', '当前状态下没有可显示的 agent。', '清除筛选', () => {
        state.filter = 'all'
        render({ reveal: true, follow: state.followFocus })
      }))
    } else if (state.execution) {
      pane.append(emptyState('暂无执行记录', '发起一次聊天，或开启「含历史」查看过往会话。'))
    } else if (state.activeOnly && (graph.hiddenWorkspaceCount || state.snapshot?.projects.some(project => !project.hidden))) {
      pane.append(emptyState('暂无活跃会话', '空闲会话与空工作区已隐藏。', '显示全部', () => {
        state.activeOnly = false
        render({ reveal: true })
      }))
    } else {
      pane.append(emptyState('暂无会话', '在 Orca 中发起聊天或打开工作区后，agent 会自动出现在这里。'))
    }
  } else {
    const { view, disconnect } = renderGraphView(graph, state.selectedId, now, id => selectNode(id, true),
      state.expandedGroups, (key, open, parent, selected, reset) => {
        if (open) state.expandedGroups.add(key)
        else state.expandedGroups.delete(key)
        if (!open && reset) for (const nested of reset) state.expandedGroups.delete(nested)
        if (!open && selected) state.selectedId = parent
        render({ focusKey: key })
        revealDisclosure(key, open)
      }, state.explicitWorkspace, state.openStates, (status, key) => {
        if (state.openStates.has(status)) state.openStates.delete(status)
        else state.openStates.add(status)
        render({ focusKey: key })
        rootEl.querySelector(`[data-key="${key}"]`)?.scrollIntoView({ block: 'nearest' })
      }, id => currentGraph?.nodeById.get(id)?.updatedAt ?? null)
    disconnectGraph = disconnect
    pane.append(view)
    if (view.classList.contains('branched')) {
      const close = button('collapse-branches', 'close-all', '收起全部子任务', () => {
        const selected = graph.nodeById.get(state.selectedId ?? '')
        if (selected?.child) state.selectedId = selected.parentId
        state.expandedGroups.clear()
        render({ reveal: true, focusKey: state.selectedId ?? 'topology' })
      })
      close.append(icon('back'), el('span', undefined, '收起分支'))
      modes.append(close)
    }
  }
  return pane
}

interface RenderOptions {
  reveal?: boolean
  focusKey?: string
  sync?: boolean
  follow?: boolean
}

function render({ reveal, focusKey = activeKey(), sync, follow }: RenderOptions = {}): void {
  saveScroll()
  disconnectGraph?.()
  disconnectGraph = undefined
  const now = Date.now()
  const snapshot = state.snapshot
  const graph = snapshot ? buildTopologyGraph(snapshot, state) : null
  currentGraph = graph
  if (snapshot && graph) {
    if (follow && !filteredFocus(snapshot, graph)) {
      const target = resolveFocusSelection(graph, snapshot.focusedWorkspaceId, snapshot.focusedAgentId)
      if (target) {
        state.selectedId = target
        state.explicitWorkspace = false
      }
    }
    const next = resolveDefaultSelection(graph, state.selectedId, snapshot.focusedWorkspaceId, snapshot.focusedAgentId)
    if (next !== state.selectedId) state.explicitWorkspace = false
    state.selectedId = next
  }
  if (!state.selectedId || split.matches) state.detailOpen = false
  const agent = selectedAgent()
  const child = graph?.nodeById.get(state.selectedId ?? '')?.child
  const changed = details.select(agent, child) || state.selectedId !== lastSelection
  if (changed) {
    if (focusKey === lastSelection) focusKey = state.selectedId ?? undefined
    lastSelection = state.selectedId
    deferredDetail = false
    readingAnchors = []
    headerTop = timelineTop = 0
    state.autoScrollPinned = Boolean(agent)
    state.expandedTitle = false
    state.metadataOpen = false
    state.expandedMessages.clear()
  }

  const body = el('main', 'workspace-body')
  const showDetail = snapshot && graph && state.selectedId && (split.matches || state.detailOpen)
  if (!state.detailOpen) body.append(renderTopology(graph, now))
  if (showDetail) body.append(renderDetailPane(snapshot, graph, now))
  body.classList.toggle('split', Boolean(showDetail && split.matches))
  rootEl.replaceChildren(renderTopBar(snapshot, graph))
  if (snapshot) {
    const warnings = [...snapshot.warnings]
    if (state.error) warnings.unshift(`${state.error}，显示 ${formatClockTime(snapshot.generatedAt)} 的数据。`)
    if (warnings.length) {
      const warning = el('div', 'warning-strip', warnings.join('；'))
      warning.setAttribute('role', 'status')
      if (state.error) {
        const retry = button('retry-sync', 'text-btn', '重新读取实况', () => void snapshots.refresh(true))
        retry.textContent = '重试'
        warning.append(retry)
      }
      rootEl.append(warning)
    }
  }
  rootEl.append(body)

  const scroll = rootEl.querySelector('.topo-scroll')
  if (scroll) {
    scroll.scrollTop = topologyTop
    if (reveal || changed) {
      const target = (state.selectedId && visibleControl(state.selectedId)) ||
        (state.execution && agent ? scroll.querySelector(`[data-key="execution:${agent.state}"]`) : null)
      target?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    }
  }
  restoreDetailScroll()
  restoreFocus(focusKey)
  if (showDetail && (changed || sync || (!details.current?.detail && !details.current?.failed))) {
    void details.refresh(sync)
  }
}

function focusChanged(snapshot: TopologySnapshot): boolean {
  return snapshot.focusedAgentId !== state.snapshot?.focusedAgentId ||
    snapshot.focusedWorkspaceId !== state.snapshot?.focusedWorkspaceId
}

// Status events and periodic scans produce new timestamps even with no
// visible changes. Compare only graph inputs, not the 240-event timeline
// or detail-only counters. A tool change matters on execution cards only.
function topologyKey(snapshot: TopologySnapshot): string {
  return JSON.stringify([
    snapshot.focusedWorkspaceId, snapshot.focusedAgentId, snapshot.counts, snapshot.warnings,
    snapshot.projects, snapshot.workspaces.map(({ lastActivityAt, ...ws }) => ws),
    snapshot.agents.map(a => [
      a.id, a.workspaceId, a.projectId, a.sessionId, a.orcaSessionId, a.isFocusedSession,
      a.title, a.agentKind, a.modelName, a.latestSummary, a.branch, a.taskTitle,
      a.state, a.rawState, a.outcome, a.firstSeenAt, a.isLive, a.isHistoryOnly,
      a.turn?.outcome, a.subagents, state.execution
        ? [a.updatedAt, a.turn, a.stateStartedAt] : Boolean(a.updatedAt ?? a.stateStartedAt)
    ])
  ])
}

function updateStableView(previous: TopologySnapshot, snapshot: TopologySnapshot): void {
  const before = selectedAgent()
  const oldActivity = currentGraph?.nodeById.get(state.selectedId ?? '')?.workspace?.lastActivityAt
  // Keep the mounted controls, SVG, scroll position and keyboard focus.
  // Later clicks must still see the latest metadata and event timeline.
  currentGraph = buildTopologyGraph(snapshot, state)
  const refresh = rootEl.querySelector<HTMLButtonElement>('[data-key="refresh"]')
  if (refresh) refresh.title = `立即刷新（R） · 上次更新 ${formatClockTime(snapshot.generatedAt)}`
  if (!rootEl.querySelector('.detail-pane')) return
  const agent = selectedAgent()
  if (!agent) {
    if (oldActivity !== currentGraph.nodeById.get(state.selectedId ?? '')?.workspace?.lastActivityAt ||
        JSON.stringify(previous.timeline) !== JSON.stringify(snapshot.timeline)) renderDetailOnly()
    return
  }
  const updated = before?.totalTokens !== agent.totalTokens || before?.effort !== agent.effort ||
    before?.stateStartedAt !== agent.stateStartedAt || JSON.stringify(before?.turn) !== JSON.stringify(agent.turn)
  const header = rootEl.querySelector('.detail-header')
  const selected = currentGraph.nodeById.get(state.selectedId!)
  if (updated && header && selected && !selected.child) {
    const key = header.contains(document.activeElement) ? activeKey() : undefined
    const top = header.scrollTop
    const replacement = renderDetailHeader(currentGraph, selected, Date.now())
    header.replaceWith(replacement)
    replacement.scrollTop = top
    restoreFocus(key)
  }
  if (state.refreshing || details.current?.failed || before?.messageCount !== agent.messageCount ||
      before?.turn?.endedAt !== agent.turn?.endedAt) void details.refresh(state.refreshing)
}

function applyIncomingSnapshot(snapshot: TopologySnapshot | Error): void {
  if (snapshot instanceof Error) {
    state.error = state.snapshot ? '更新失败' : '暂时无法读取拓扑，请稍后重试。'
    render()
    return
  }
  lastContact = performance.now()
  const previous = state.snapshot
  const follow = state.followFocus && focusChanged(snapshot)
  state.snapshot = snapshot
  if (previous && currentGraph && !follow && !state.error && topologyKey(previous) === topologyKey(snapshot)) {
    updateStableView(previous, snapshot)
    return
  }
  // Keep expansion through filtering and refreshes, but never carry it
  // over to a reused terminal, removed agent or a new journal epoch.
  if (state.expandedGroups.size) {
    const valid = new Set<string>()
    for (const agent of snapshot.agents) {
      if (!agent.subagents?.length) continue
      for (const key of Object.values(childKeys(agent))) valid.add(key)
    }
    for (const key of state.expandedGroups) if (!valid.has(key)) state.expandedGroups.delete(key)
  }
  state.error = null
  render({ follow, reveal: follow, sync: true })
}

function setupKeyboardNavigation(): void {
  window.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return
    const inDetail = event.target instanceof Element && event.target.closest('.detail-pane')
    if (event.key === 'Escape' && (state.detailOpen || inDetail)) {
      backToGraph()
    } else if (event.target instanceof HTMLElement && event.target.matches('.timeline-scroll') &&
      (event.key === 'Home' || event.key === 'End')) {
      // Do not let the webview route these keys to the outer panel. Update
      // pinning immediately so an incoming snapshot cannot undo the jump.
      event.preventDefault()
      const scroll = event.target
      scroll.scrollTop = event.key === 'Home' ? 0 : scroll.scrollHeight
      state.autoScrollPinned = Boolean(selectedAgent()) && event.key === 'End'
      updateJumpButtonVisibility(scroll)
    } else if (event.key.toLowerCase() === 'r') {
      void snapshots.refresh(true)
    } else if (event.key.toLowerCase() === 'f') {
      jumpToFocusedSession()
    } else if (currentGraph && !state.detailOpen && !inDetail) {
      if (event.key === 'Enter' && event.target instanceof HTMLButtonElement && !event.target.dataset.nodeId) return
      const node = event.target instanceof HTMLButtonElement ? event.target.dataset.nodeId : state.selectedId
      if (event.key === 'Enter' && node) {
        event.preventDefault()
        selectNode(node, true)
        if (split.matches) restoreFocus('timeline')
      } else if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) {
        event.preventDefault()
        const graph = currentGraph
        // Keyboard traversal must follow the displayed order, never reveal
        // a different agent's collapsed branch by selecting a hidden child.
        const rendered = Array.from(rootEl.querySelectorAll<HTMLElement>('.child-rail [data-node-id]'),
          element => graph.nodeById.get(element.dataset.nodeId!)!)
        const next = navigateGraphKey(graph, state.selectedId, event.key, state.openStates, rendered)
        if (next) selectNode(next, false)
      }
    }
  })
}

function bootstrap(): void {
  split.addEventListener('change', () => render({ reveal: true, sync: true }))
  const observer = new ResizeObserver(() => {
    const scroll = rootEl.querySelector<HTMLElement>('.timeline-scroll')
    if (scroll && state.autoScrollPinned) scroll.scrollTop = scroll.scrollHeight
    if (scroll) updateJumpButtonVisibility(scroll)
  })
  observer.observe(rootEl)
  orca.plugin.on('topology.updated', ({ snapshot }) => snapshots.push(snapshot))
  document.addEventListener('selectionchange', () => {
    if (hasActiveTextSelection()) return
    if (!snapshots.flush() && deferredDetail) renderDetailOnly()
    deferredDetail = false
  })
  orca.on('theme', () => {
    if (!hasActiveTextSelection()) render()
  })
  setupKeyboardNavigation()
  render()
  void snapshots.refresh()

  // A kept iframe can miss a push or outlive an idle-reaped worker.
  // Probe only while visible; workspace and status events remain the main path.
  let intersecting = true
  function visible(): boolean {
    return intersecting && !document.hidden && rootEl.getClientRects().length > 0
  }
  function reconcile(): void {
    if (!visible()) return
    void snapshots.reconcile(async since => {
      const next = await orca.plugin.request('topology.sync', { since })
      // An unchanged snapshot still proves that the worker is reachable.
      lastContact = performance.now()
      if (!next && state.error && state.snapshot && !hasActiveTextSelection()) {
        state.error = null
        render()
      }
      return next
    })
  }
  orca.plugin.on('topology.invalidated', reconcile)
  new IntersectionObserver(([entry]) => {
    const wasVisible = intersecting
    intersecting = Boolean(entry?.isIntersecting)
    if (!wasVisible && intersecting) reconcile()
  }).observe(rootEl)
  document.addEventListener('visibilitychange', reconcile)
  window.addEventListener('pageshow', reconcile)
  setInterval(reconcile, 1_500)

  setInterval(() => {
    const node = currentGraph?.nodeById.get(state.selectedId ?? '')
    if (visible() && node?.agent && (node.state === 'working' || node.state === 'attention')) {
      void details.refresh()
    }
  }, 3_500)
  // A last reply may reach the journal after the final status update.
  setInterval(() => {
    const node = currentGraph?.nodeById.get(state.selectedId ?? '')
    if (visible() && node?.agent && node.state !== 'working' && node.state !== 'attention') {
      void details.refresh()
    }
  }, 15_000)
  setInterval(() => {
    if (!visible() || !state.snapshot || hasActiveTextSelection()) return
    // Two missed full scans: warn only while data cannot be confirmed.
    if (!state.error && performance.now() - lastContact > 30_000) {
      state.error = '同步延迟'
      render()
    } else refreshTimes(rootEl, Date.now())
  }, 5_000)
}

bootstrap()
