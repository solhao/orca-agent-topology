export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

export function svgEl<K extends keyof SVGElementTagNameMap>(tag: K, className?: string): SVGElementTagNameMap[K] {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  if (className) node.setAttribute('class', className)
  return node
}

const paths = {
  project: 'M3 7V5a2 2 0 0 1 2-2h5l2 3h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7Z M3 10h18',
  workspace: 'M6 3v12 M6 15a3 3 0 1 0 0 6 3 3 0 1 0 0-6 M18 3a3 3 0 1 0 0 6 3 3 0 1 0 0-6 M18 9c0 6-9 3-9 9',
  agent: 'M8 4H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6a2 2 0 0 0-2-2H8Z M7 9l3 3-3 3 M13 15h4',
  working: 'M2 12h5l3-9 4 18 3-9h5',
  attention: 'M12 3a9 9 0 1 1 0 18 9 9 0 1 1 0-18 M12 7.5V13 M12 16.5v.1',
  done: 'M12 3a9 9 0 1 1 0 18 9 9 0 1 1 0-18 M8 12l3 3 5-6',
  idle: 'M5 12h14',
  stopped: 'M5 5h14v14H5Z',
  unverifiable: 'M3 12a9 9 0 1 0 18 0 9 9 0 0 0-18 0 M9 9a3 3 0 1 1 4 2.83Q12 12 12 14 M12 17v.1',
  history: 'M3 10a9 9 0 1 1 1 7 M3 5v5h5 M12 7v5l3 2',
  check: 'M5 12l4.5 4.5L19 7',
  close: 'M6 6l12 12M6 18 18 6',
  refresh: 'M21 12a9 9 0 1 1-2.64-6.36L21 8 M21 3v5h-5',
  locate: 'M12 4a8 8 0 1 1 0 16 8 8 0 1 1 0-16 M12 10a2 2 0 1 1 0 4 2 2 0 1 1 0-4 M12 2v3m0 14v3 M2 12h3m14 0h3',
  back: 'M20 12H4m7-7-7 7 7 7',
  next: 'M9 5l7 7-7 7',
  down: 'M12 4v16m-7-7 7 7 7-7',
  list: 'M4 6h1m4 0h11M4 12h1m4 0h11M4 18h1m4 0h11',
  network: 'M5 4a3 3 0 1 1 0 6 3 3 0 1 1 0-6 M19 4a3 3 0 1 1 0 6 3 3 0 1 1 0-6 M19 15a3 3 0 1 1 0 6 3 3 0 1 1 0-6 M8 7h8 M5 10v4q0 4 4 4h7'
}

export function icon(name: keyof typeof paths): SVGSVGElement {
  const svg = svgEl('svg', `icon icon-${name}`)
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  if (name === 'working') {
    for (const x of [4, 12, 20]) {
      const dot = svgEl('circle')
      dot.setAttribute('cx', String(x))
      dot.setAttribute('cy', '12')
      dot.setAttribute('r', '3')
      svg.append(dot)
    }
    return svg
  }
  const path = svgEl('path')
  path.setAttribute('d', paths[name])
  svg.append(path)
  return svg
}

// Stable keys let a live panel update preserve keyboard focus without scrolling.
export function button(key: string, className: string, title: string, action: () => void): HTMLButtonElement {
  const btn = el('button', className)
  btn.type = 'button'
  btn.dataset.key = key
  btn.title = title
  btn.addEventListener('click', action)
  return btn
}

// Only update the time-bearing leaf or tooltip; replacing its ancestors would
// discard text selections, focus and smooth scroll animations every tick.
const clocks = new WeakMap<HTMLElement, (now: number) => void>()

export function bindTime(
  node: HTMLElement,
  now: number,
  format: (now: number) => string,
  field: 'textContent' | 'title' = 'textContent'
): void {
  const update = (at: number) => {
    const value = format(at)
    if (node[field] !== value) node[field] = value
  }
  update(now)
  node.dataset.clock = ''
  clocks.set(node, update)
}

export function refreshTimes(root: HTMLElement, now: number): void {
  root.querySelectorAll<HTMLElement>('[data-clock]').forEach(node => clocks.get(node)?.(now))
}
