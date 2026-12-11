import { colors, layoutGraph } from './lanes.mjs'
import { messages } from './i18n.mjs'

const api = window.orca
const locale = /^zh(?:-|$)/i.test(api?.locale || navigator.language) ? 'zh-CN' : 'en'
const copy = messages[locale]
const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
const numberFormat = new Intl.NumberFormat(locale)

document.documentElement.lang = locale
for (const node of document.querySelectorAll('[data-i18n]')) {
  node.textContent = copy[node.dataset.i18n]
}
for (const attribute of ['aria-label', 'placeholder', 'title']) {
  const keyAttribute = 'data-i18n-' + attribute
  for (const node of document.querySelectorAll('[' + keyAttribute + ']')) {
    node.setAttribute(attribute, copy[node.getAttribute(keyAttribute)])
  }
}

const byId = id => document.getElementById(id)
const preview = byId('preview')
const scopePicker = byId('branch-filter')
const mergeFilter = byId('merge-filter')
const search = byId('search')
const historyGrid = byId('history-grid')
const graphScroll = byId('graph-scroll')
const graphStage = byId('graph-stage')
const commitList = byId('commit-list')
const lanes = byId('lanes')
const details = byId('detail')
const detailResizer = byId('detail-resizer')
const detailScroll = byId('detail-scroll')
const fileList = byId('file-list')
const diff = byId('diff')
const moreButton = byId('load-more')
const stateAction = byId('history-state-action')
const rowHeight = parseFloat(getComputedStyle(preview).getPropertyValue('--row-height'))
const lastWorkspaceKey = 'last-git-workspace'
const detailWidthKey = 'commit-detail-width'

let workspaceContext
let history
let commits = []
let visible = []
let rowButtons = new Map()
let layout = []
let activeRow
let selected
let onlyMerges = false
let historyController
let detailController
let patchController
let moreLoading = false
let stateCallback
let detailDrag

try {
  const fraction = Number(localStorage.getItem(detailWidthKey))
  if (fraction > 0 && fraction < 1) historyGrid.style.setProperty('--detail-width', fraction * 100 + '%')
} catch {
  // The divider still works in frames without persistent storage.
}

function detailWidthLimits() {
  if (!detailResizer.offsetWidth) return null
  const style = getComputedStyle(historyGrid)
  return {
    available: historyGrid.clientWidth,
    min: parseFloat(style.getPropertyValue('--detail-min-width')),
    max: historyGrid.clientWidth - detailResizer.offsetWidth
      - parseFloat(style.getPropertyValue('--history-min-width'))
  }
}

function setDetailWidth(width, { available, min, max }) {
  const fraction = Math.max(min, Math.min(width, max)) / available
  historyGrid.style.setProperty('--detail-width', fraction * 100 + '%')
  return fraction
}

function saveDetailWidth(fraction) {
  try {
    localStorage.setItem(detailWidthKey, String(fraction))
  } catch {
    // Keep the current width even when the frame cannot save it.
  }
}

function stopDetailDrag() {
  if (!detailDrag) return
  const { pointerId, fraction } = detailDrag
  detailDrag = undefined
  historyGrid.classList.remove('is-resizing')
  if (detailResizer.hasPointerCapture(pointerId)) detailResizer.releasePointerCapture(pointerId)
  if (fraction !== undefined) saveDetailWidth(fraction)
}

detailResizer.addEventListener('pointerdown', event => {
  if (event.button !== 0 || !event.isPrimary || detailDrag) return
  event.preventDefault()
  detailResizer.focus({ preventScroll: true })
  detailDrag = {
    pointerId: event.pointerId,
    startX: event.clientX,
    width: details.getBoundingClientRect().width
  }
  detailResizer.setPointerCapture(event.pointerId)
  historyGrid.classList.add('is-resizing')
})

detailResizer.addEventListener('pointermove', event => {
  if (detailDrag?.pointerId !== event.pointerId) return
  const limits = detailWidthLimits()
  if (limits) detailDrag.fraction = setDetailWidth(detailDrag.width + detailDrag.startX - event.clientX, limits)
})

for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
  detailResizer.addEventListener(type, event => {
    if (detailDrag?.pointerId === event.pointerId) stopDetailDrag()
  })
}

detailResizer.addEventListener('keydown', event => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
  const limits = detailWidthLimits()
  if (!limits) return
  event.preventDefault()
  const step = event.key === 'ArrowLeft' ? 24 : -24
  saveDetailWidth(setDetailWidth(details.getBoundingClientRect().width + step, limits))
})

function el(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function vector(tag, attributes) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
  return node
}

async function request(name, input, signal) {
  const response = await api.plugin.request(name, input, { signal, timeoutMs: 25_000 })
  if (!response.ok) {
    const message = copy.errors[response.messageKey ?? response.code] ?? copy.errors.unavailable
    throw Object.assign(new Error(message), { code: response.code })
  }
  return response.data
}

function rememberedWorkspace() {
  try {
    return localStorage.getItem(lastWorkspaceKey)
  } catch {
    return null
  }
}

function rememberWorkspace(id) {
  if (!id) return
  try {
    localStorage.setItem(lastWorkspaceKey, id)
  } catch {
    // An isolated browser session may not expose persistent storage.
  }
}

function historyStatus(title, message = '', action, callback) {
  byId('empty-state').hidden = !title
  byId('history-state-title').textContent = title ?? ''
  byId('history-state-message').textContent = message
  stateAction.hidden = !action
  stateAction.textContent = action ?? ''
  stateCallback = callback
  graphStage.hidden = Boolean(title)
}

function setWorkspaceLabel(name, branch, botName) {
  const nameEl = byId('workspace-name')
  const branchEl = byId('workspace-branch')
  nameEl.textContent = name
  nameEl.title = name
  branchEl.textContent = branch
  branchEl.title = branch
  branchEl.hidden = !branch
  byId('branch-separator').hidden = !branch
  const note = byId('source-note')
  note.hidden = !botName
  note.title = botName ? copy.currentBot(botName) : ''
}

function populateScopes(branches, scope) {
  const locals = el('optgroup')
  locals.label = copy.localBranches
  const remotes = el('optgroup')
  remotes.label = copy.remoteBranches
  for (const branch of branches) {
    const group = branch.kind === 'remote' ? remotes : locals
    group.append(new Option(branch.label, branch.name))
  }
  scopePicker.replaceChildren(new Option(copy.currentBranch, 'head'), new Option(copy.allBranches, 'all'))
  for (const group of [locals, remotes]) {
    if (group.children.length) scopePicker.append(group)
  }
  scopePicker.value = scope
}

function clearSearchAndMerges() {
  search.value = ''
  onlyMerges = false
  mergeFilter.setAttribute('aria-pressed', 'false')
}

function drawGraph() {
  const maxLane = layout.reduce((max, row) => Math.max(max, row.lastLane), 0)
  const ideal = Math.floor(graphScroll.clientWidth * 0.42)
  const spacing = maxLane ? Math.max(8, Math.min(15, (ideal - 15) / maxLane)) : 15
  const x = lane => 13 + lane * spacing
  const graphWidth = x(maxLane) + 8
  graphStage.style.minWidth = maxLane > 0 ? (graphWidth + Math.min(168, Math.floor(graphScroll.clientWidth * 0.5))) + 'px' : ''
  lanes.setAttribute('width', String(Math.ceil(graphWidth)))
  lanes.setAttribute('height', String(visible.length * rowHeight))

  const strokes = colors.map(() => [])
  const nodes = document.createDocumentFragment()
  layout.forEach((row, index) => {
    const top = index * rowHeight
    const mid = top + rowHeight / 2
    const bottom = top + rowHeight
    for (const line of row.lines) {
      const start = x(line.start)
      const end = x(line.end)
      if (line.kind === 'incoming') strokes[line.color].push('M', start, top, 'V', mid)
      else if (line.kind === 'through') strokes[line.color].push('M', start, top, 'V', bottom)
      else if (line.kind === 'join') strokes[line.color].push('M', start, top, 'V', mid, 'C', start, mid + 8, end, mid + 4, end, bottom)
      else if (start === end) strokes[line.color].push('M', start, mid, 'V', bottom)
      else strokes[line.color].push('M', start, mid, 'C', start, mid + 8, end, mid + 4, end, bottom)
    }
    const merge = visible[index].parents.length > 1
    const color = colors[row.color]
    const cx = x(row.lane)
    if (row.skipped) nodes.append(vector('path', {
      d: 'M ' + cx + ' ' + (mid + 4) + ' v 7', stroke: color,
      'stroke-width': 1.25, 'stroke-dasharray': '2 2'
    }))
    nodes.append(vector('circle', {
      cx, cy: mid, r: Math.min(merge ? 5.3 : 4.1, spacing * 0.43),
      fill: merge ? 'var(--panel)' : color, stroke: merge ? color : 'var(--panel)',
      'stroke-width': merge ? 1.35 : 1
    }))
    if (merge) nodes.append(vector('circle', { cx, cy: mid, r: 1.65, fill: color }))
    rowButtons.get(visible[index].id).style.setProperty('--message-indent', (x(row.lastLane) + 12) + 'px')
  })
  const paths = strokes.flatMap((commands, index) => commands.length ? [vector('path', {
    d: commands.join(' '), stroke: colors[index], fill: 'none', 'stroke-width': 1.35, 'stroke-opacity': 0.85
  })] : [])
  lanes.replaceChildren(...paths, nodes)
}

function highlighted(node, text, pattern) {
  if (!pattern) {
    node.textContent = text
    return
  }
  let offset = 0
  for (const match of text.matchAll(pattern)) {
    node.append(text.slice(offset, match.index), el('mark', '', match[0]))
    offset = match.index + match[0].length
  }
  node.append(text.slice(offset))
}

function displayDate(date) {
  const value = new Date(date)
  return Number.isNaN(value.valueOf()) ? '' : dateFormat.format(value)
}

function countLabel(count, unit, total) {
  const countText = numberFormat.format(count)
  const counts = total === undefined ? countText : countText + ' / ' + numberFormat.format(total)
  return counts + ' ' + unit(total ?? count)
}

function makeRow(commit, index, pattern) {
  const subject = commit.subject || copy.noSubject
  const row = el('button', 'commit-row')
  row.type = 'button'
  row.dataset.commit = commit.id
  row.tabIndex = commit.id === activeRow ? 0 : -1
  row.setAttribute('aria-pressed', String(selected?.id === commit.id))
  row.setAttribute('aria-controls', 'detail')
  row.title = [subject, commit.author, displayDate(commit.date), commit.id].join('\n')
  const content = el('span', 'row-text')
  const text = el('span', 'subject')
  const author = el('span', 'author')
  highlighted(text, subject, pattern)
  highlighted(author, commit.author, pattern)
  content.append(text, author)
  row.append(content)
  if (commit.refs.length) {
    const refs = el('span', 'row-refs')
    for (const ref of commit.refs.slice(0, 2)) {
      const badge = el('span', ref.kind === 'head' ? 'ref is-head' : 'ref', ref.label)
      badge.title = ref.label
      badge.style.setProperty('--ref-color', colors[layout[index].color])
      refs.append(badge)
    }
    row.append(refs)
  }
  rowButtons.set(commit.id, row)
  const item = el('li')
  item.append(row)
  return item
}

function renderRows(resetScroll = false) {
  const words = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const filtered = Boolean(words.length || onlyMerges)
  visible = commits.filter(commit => {
    if (onlyMerges && commit.parents.length < 2) return false
    const text = [commit.subject, commit.author, commit.id, ...commit.refs.map(ref => ref.label)].join(' ').toLowerCase()
    return words.every(word => text.includes(word))
  })
  if (selected && !visible.some(commit => commit.id === selected.id)) closeDetail()
  if (!visible.some(commit => commit.id === activeRow)) activeRow = visible[0]?.id
  const pattern = words.length
    ? new RegExp(words.map(word => word.replace(/[.*+?^$(){}|[\]\\]/g, '\\$&')).join('|'), 'gi')
    : null
  layout = layoutGraph(visible, filtered)
  rowButtons = new Map()
  commitList.replaceChildren(...visible.map((commit, index) => makeRow(commit, index, pattern)))
  if (visible.length) {
    historyStatus(null)
    drawGraph()
  } else if (commits.length) {
    historyStatus(copy.noMatches, copy.searchHint, copy.clearFilters, () => {
      clearSearchAndMerges()
      renderRows(true)
      search.focus()
    })
  } else {
    historyStatus(copy.emptyBranch, copy.switchBranchHint)
  }
  byId('history-count').textContent = countLabel(visible.length, copy.commitUnit, filtered ? commits.length : undefined)
  byId('filter-note').hidden = !filtered || visible.length === 0
  byId('clear-search').hidden = !search.value
  if (resetScroll) graphScroll.scrollTop = 0
}

function resetPane() {
  history = undefined
  commits = []
  visible = []
  layout = []
  moreLoading = false
  commitList.replaceChildren()
  lanes.replaceChildren()
  rowButtons.clear()
  moreButton.hidden = true
  moreButton.disabled = false
  moreButton.textContent = copy.loadOlder
  byId('history-count').textContent = ''
  byId('history-error').hidden = true
  byId('filter-note').hidden = true
  byId('clear-search').hidden = !search.value
  closeDetail()
}

async function startHistory(locate = false) {
  historyController?.abort()
  const controller = new AbortController()
  historyController = controller
  resetPane()
  if (!workspaceContext?.workspaceId) {
    historyStatus(copy.noWorkspace, copy.openWorkspace)
    return
  }
  historyStatus(copy.readingHistory)
  const scope = scopePicker.value || 'head'
  try {
    const result = await request('graph.start', {
      workspaceId: workspaceContext.workspaceId,
      lastWorkspaceId: rememberedWorkspace(),
      scope
    }, controller.signal)
    if (controller.signal.aborted) return
    history = result
    commits = result.commits
    populateScopes(result.branches, scope)
    rememberWorkspace(result.workspaceId)
    setWorkspaceLabel(result.workspaceName, result.detached ? copy.detached : result.branch, result.botName)
    moreButton.hidden = !result.more
    renderRows(true)
    if (locate && result.headId) await openCommit(result.headId, { focus: true })
  } catch (error) {
    if (controller.signal.aborted) return
    if (['no_previous_workspace', 'previous_workspace_unavailable'].includes(error.code)) {
      setWorkspaceLabel(workspaceContext.displayName || 'Bot', '')
      historyStatus(copy.noWorkspaceHistory, error.message)
      return
    }
    historyStatus(copy.historyFailed, error.message, copy.retry, () => startHistory())
  }
}

async function loadOlder() {
  if (!history?.more || moreLoading) return
  const controller = historyController
  moreLoading = true
  moreButton.disabled = true
  moreButton.textContent = copy.loading
  byId('history-error').hidden = true
  try {
    const page = await request('graph.more', { token: history.token, offset: commits.length }, controller.signal)
    if (controller.signal.aborted) return
    commits = commits.concat(page.commits)
    history.more = page.more
    moreButton.hidden = !page.more
    renderRows()
    if (selected) renderSummary(selected)
  } catch (error) {
    if (controller.signal.aborted) return
    byId('history-error').hidden = false
    byId('history-error').textContent = error.message
  } finally {
    if (!controller.signal.aborted) {
      moreLoading = false
      moreButton.disabled = false
      moreButton.textContent = copy.loadOlder
    }
  }
}

function detailStatus(message) {
  byId('detail-state').hidden = !message
  byId('detail-state').textContent = message ?? ''
}

function closeDetail(restoreFocus = false) {
  stopDetailDrag()
  detailController?.abort()
  patchController?.abort()
  const row = rowButtons.get(selected?.id)
  row?.setAttribute('aria-pressed', 'false')
  selected = undefined
  details.hidden = true
  historyGrid.classList.remove('has-detail')
  if (restoreFocus) row?.focus({ preventScroll: true })
}

function renderSummary(commit) {
  const meta = el('p', 'commit-meta')
  const hash = el('code', '', commit.id.slice(0, 8))
  hash.title = commit.id
  meta.append(hash, el('span', '', commit.author), el('time', '', displayDate(commit.date)))
  const parents = el('p', 'parents')
  parents.append(el('span', '', commit.parents.length ? copy.parentCommits : copy.initialCommit))
  for (const id of commit.parents) {
    const parent = el('button', 'parent-link', id.slice(0, 8))
    parent.type = 'button'
    parent.disabled = !commits.some(item => item.id === id)
    parent.title = parent.disabled ? copy.loadParent : id
    parent.addEventListener('click', () => {
      if (!rowButtons.has(id)) {
        clearSearchAndMerges()
        renderRows()
      }
      void openCommit(id, { focus: true })
    })
    parents.append(parent)
  }
  const refs = el('p', 'detail-refs', commit.refs.map(ref => ref.label).join(' / '))
  refs.hidden = !commit.refs.length
  const comparison = el('p', 'detail-refs', copy.mergeComparison)
  comparison.hidden = commit.parents.length < 2
  byId('commit-summary').replaceChildren(el('h3', '', commit.subject || copy.noSubject), meta, parents, refs, comparison)
}

function renderPatch(file, patch, reveal) {
  const header = el('div', 'diff-header', file.path)
  diff.hidden = false
  diff.replaceChildren(header)
  if (patch.binary || !patch.lines.length) {
    diff.append(el('p', 'detail-state', patch.binary ? copy.binaryFile : copy.noTextDiff))
  } else {
    const content = el('div', 'diff-lines')
    content.tabIndex = 0
    content.setAttribute('aria-label', copy.fileDiff)
    for (const line of patch.lines) {
      const row = el('div', 'diff-line ' + line.kind)
      if (line.kind === 'hunk') {
        row.append(el('code', 'diff-code', line.text))
      } else {
        const sign = line.kind === 'addition' ? '+' : line.kind === 'deletion' ? '−' : ' '
        row.append(el('span', 'diff-number', line.before ?? ''),
          el('span', 'diff-number', line.after ?? ''),
          el('span', 'diff-sign', sign), el('code', 'diff-code', line.text))
      }
      content.append(row)
    }
    diff.append(content)
  }
  if (patch.truncated) diff.append(el('p', 'detail-state', copy.diffTruncated))
  if (reveal) {
    const area = detailScroll.getBoundingClientRect()
    const block = diff.getBoundingClientRect()
    const bottom = Math.min(block.bottom, block.top + area.height)
    if (bottom > area.bottom) detailScroll.scrollTop += bottom - area.bottom
  }
}

async function openFile(file, index, reveal) {
  patchController?.abort()
  const controller = new AbortController()
  patchController = controller
  fileList.querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false')
  fileList.querySelectorAll('button')[index]?.setAttribute('aria-pressed', 'true')
  diff.hidden = false
  diff.replaceChildren(el('p', 'detail-state', copy.readingDiff))
  try {
    const data = await request('graph.patch', { token: history.token, id: selected.id, index }, controller.signal)
    if (!controller.signal.aborted) renderPatch(file, data, reveal)
  } catch (error) {
    if (!controller.signal.aborted) diff.replaceChildren(el('p', 'detail-state', error.message))
  }
}

function setFiles(files, total) {
  byId('file-count').textContent = countLabel(files.length, copy.fileUnit, files.length === total ? undefined : total)
  detailStatus(files.length ? null : copy.noChangedFiles)
  files.forEach((file, index) => {
    const button = el('button', 'file-button')
    button.type = 'button'
    button.title = file.path
    button.setAttribute('aria-pressed', 'false')
    button.append(el('span', 'file-name', file.path))
    const stats = el('span', 'file-stat')
    if (file.added === null) stats.textContent = copy.binary
    else stats.append(el('span', 'addition', '+' + file.added), el('span', 'deletion', '−' + file.removed))
    button.append(stats)
    button.addEventListener('click', () => openFile(file, index, true))
    const item = el('li')
    item.append(button)
    fileList.append(item)
  })
  if (files.length) void openFile(files[0], 0, false)
}

function revealRow(row) {
  const viewport = graphScroll.getBoundingClientRect()
  const position = row.getBoundingClientRect()
  if (position.top < viewport.top) graphScroll.scrollTop += position.top - viewport.top
  if (position.bottom > viewport.bottom) graphScroll.scrollTop += position.bottom - viewport.bottom
}

function setActiveRow(id) {
  const previous = rowButtons.get(activeRow)
  if (previous) previous.tabIndex = -1
  activeRow = id
  rowButtons.get(id).tabIndex = 0
}

async function openCommit(id, { toggle = false, focus = false } = {}) {
  if (toggle && selected?.id === id) {
    closeDetail()
    return
  }
  const row = rowButtons.get(id)
  const commit = visible.find(item => item.id === id)
  if (!row || !commit) return
  closeDetail()
  const controller = new AbortController()
  detailController = controller
  selected = commit
  setActiveRow(id)
  row.setAttribute('aria-pressed', 'true')
  details.hidden = false
  historyGrid.classList.add('has-detail')
  renderSummary(commit)
  fileList.replaceChildren()
  diff.hidden = true
  byId('file-count').textContent = ''
  detailStatus(copy.readingFiles)
  detailScroll.scrollTop = 0
  revealRow(row)
  if (focus) row.focus({ preventScroll: true })
  try {
    const data = await request('graph.files', { token: history.token, id }, controller.signal)
    if (!controller.signal.aborted) setFiles(data.files, data.total)
  } catch (error) {
    if (!controller.signal.aborted) detailStatus(error.message)
  }
}

function changeContext(context) {
  if (workspaceContext !== undefined && workspaceContext?.workspaceId === context?.workspaceId
    && workspaceContext?.branch === context?.branch) return
  workspaceContext = context ?? null
  clearSearchAndMerges()
  populateScopes([], 'head')
  setWorkspaceLabel(context?.displayName || copy.noWorkspaceName, context?.branch || '')
  void startHistory()
}

stateAction.addEventListener('click', () => stateCallback?.())
byId('refresh').addEventListener('click', () => startHistory())
scopePicker.addEventListener('change', () => startHistory())
moreButton.addEventListener('click', loadOlder)
search.addEventListener('input', () => { if (history) renderRows(true) })
byId('clear-search').addEventListener('click', () => {
  search.value = ''
  renderRows(true)
  search.focus()
})
mergeFilter.addEventListener('click', () => {
  if (!history) return
  onlyMerges = !onlyMerges
  mergeFilter.setAttribute('aria-pressed', String(onlyMerges))
  renderRows(true)
})
byId('locate-head').addEventListener('click', () => {
  clearSearchAndMerges()
  if (history?.headId && commits.some(commit => commit.id === history.headId)) {
    renderRows(true)
    void openCommit(history.headId, { focus: true })
  } else {
    scopePicker.value = 'head'
    void startHistory(true)
  }
})
byId('close-detail').addEventListener('click', () => closeDetail(true))
commitList.addEventListener('click', event => {
  const row = event.target.closest('[data-commit]')
  if (row) void openCommit(row.dataset.commit, { toggle: true })
})
commitList.addEventListener('keydown', event => {
  const row = event.target.closest('[data-commit]')
  if (!row || !['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
  event.preventDefault()
  const index = visible.findIndex(commit => commit.id === row.dataset.commit)
  const destinations = {
    ArrowUp: Math.max(0, index - 1), ArrowDown: Math.min(visible.length - 1, index + 1),
    Home: 0, End: visible.length - 1
  }
  const id = visible[destinations[event.key]].id
  setActiveRow(id)
  const next = rowButtons.get(id)
  next.focus({ preventScroll: true })
  revealRow(next)
})
preview.addEventListener('keydown', event => {
  if (event.key === 'Escape' && event.target === search && search.value && history) {
    event.preventDefault()
    search.value = ''
    renderRows(true)
  } else if (event.key === 'Escape' && selected) {
    event.preventDefault()
    closeDetail(true)
  } else if (event.key === '/' && !event.ctrlKey && !event.metaKey
    && !['INPUT', 'SELECT', 'TEXTAREA'].includes(event.target.tagName)) {
    event.preventDefault()
    search.focus()
  }
})

let lastWidth
const resize = new ResizeObserver(() => {
  const limits = detailWidthLimits()
  if (limits) {
    detailResizer.setAttribute('aria-valuemin', String(limits.min))
    detailResizer.setAttribute('aria-valuemax', String(limits.max))
    const width = Math.round(details.getBoundingClientRect().width)
    detailResizer.setAttribute('aria-valuenow', String(width))
    detailResizer.setAttribute('aria-valuetext', copy.pixels(numberFormat.format(width)))
  }
  const width = graphScroll.clientWidth
  if (!width || width === lastWidth || !visible.length) return
  lastWidth = width
  drawGraph()
})
resize.observe(graphScroll)

if (api?.plugin?.request) {
  api.on('workspace.changed', ({ context }) => changeContext(context))
  void api.host.call('workspace.readContext', {}).then(context => {
    if (workspaceContext === undefined) changeContext(context)
  }).catch(error => {
    if (workspaceContext === undefined) historyStatus(copy.workspaceFailed, error.message)
  })
} else {
  setWorkspaceLabel(copy.orcaPlugin, '')
  historyStatus(copy.openInOrca, copy.openInOrcaHint)
}
