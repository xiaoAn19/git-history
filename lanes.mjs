export const colors = [
  '#e7aa66', '#8aa8eb', '#ca83e3', '#5ebdcd', '#9ac97a',
  '#eabf67', '#ed91ad', '#8ed7ae', '#c3a0ef'
]

export function layoutGraph(commits, filtered) {
  const visible = new Set(commits.map(commit => commit.id))
  const pending = []
  let nextColor = 0

  function newLane(id) {
    return { id, color: nextColor++ % colors.length }
  }

  function freeLane(start = 0) {
    for (let index = start; index < pending.length; index++) {
      if (!pending[index]) return index
    }
    return Math.max(start, pending.length)
  }

  return commits.map(commit => {
    const incoming = pending.findIndex(entry => entry?.id === commit.id)
    const lane = incoming >= 0 ? incoming : freeLane()
    const point = pending[lane] ?? newLane(commit.id)
    const lines = []
    pending.forEach((entry, index) => {
      if (entry) lines.push({
        start: index, end: index, color: entry.color,
        kind: index === incoming ? 'incoming' : 'through'
      })
    })
    pending[lane] = null
    let skipped = false
    commit.parents.forEach((id, parentIndex) => {
      if (filtered && !visible.has(id)) {
        if (parentIndex === 0) skipped = true
        return
      }
      let target = pending.findIndex(entry => entry?.id === id)
      if (parentIndex === 0 && target > lane) {
        // Keep the first-parent line in the left lane when two paths meet.
        const rightLine = lines.find(line => line.kind === 'through' && line.start === target)
        rightLine.kind = 'join'
        rightLine.end = lane
        pending[target] = null
        pending[lane] = { id, color: point.color }
        target = lane
      } else if (target < 0) {
        target = parentIndex === 0 ? lane : freeLane(lane + 1)
        pending[target] = parentIndex === 0 ? { id, color: point.color } : newLane(id)
      }
      lines.push({ start: lane, end: target, kind: 'parent', color: pending[target].color })
    })
    while (pending.length && !pending.at(-1)) pending.pop()
    const lastLane = lines.reduce((max, line) => Math.max(max, line.start, line.end), lane)
    return { lane, color: point.color, lines, lastLane, skipped }
  })
}
