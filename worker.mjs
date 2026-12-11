import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { access, lstat, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, normalize, resolve } from 'node:path'

const PAGE_SIZE = 150
const MAX_FILES = 250
const MAX_DIFF_LINES = 500
const OBJECT_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const WINDOWS = process.platform === 'win32'
const BRANCH_PREFIXES = ['refs/heads/', 'refs/remotes/']

class ReadError extends Error {
  constructor(code, messageKey = code) {
    super(messageKey)
    this.code = code
  }
}

function pathKey(path) {
  const normalized = normalize(path)
  return WINDOWS ? normalized.toLowerCase() : normalized
}

const botsRoot = pathKey(join(homedir(), '.orca', 'bots'))

function isBotWorkspace(item) {
  return item?.kind === 'folder' && typeof item.path === 'string'
    && pathKey(dirname(item.path)) === botsRoot
}

function isLocalWorkspace(item) {
  const local = item?.hostId === 'local' || (item?.kind === 'folder' && item.hostId === null)
  return local && typeof item.path === 'string' && isAbsolute(item.path) && !/^[/\\]{2}/.test(item.path)
}

function shorten(value, limit) {
  return value.length <= limit ? value : value.slice(0, limit - 1) + '…'
}

async function findGit() {
  const path = Object.entries(process.env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? ''
  for (const entry of path.split(delimiter)) {
    const directory = entry.replace(/^"|"$/g, '')
    if (!isAbsolute(directory) || /^[/\\]{2}/.test(directory)) continue
    const file = join(directory, WINDOWS ? 'git.exe' : 'git')
    try {
      await access(file, constants.X_OK)
      return file
    } catch {
      // Check the next absolute PATH entry.
    }
  }
  throw new ReadError('git_missing')
}

let gitExecutable

async function readGit(root, args, { signal, stdin, allowMissing = false, partial = false } = {}) {
  gitExecutable ??= findGit()
  const executable = await gitExecutable
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  Object.assign(env, {
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_LAZY_FETCH: '1',
    GIT_ALLOW_PROTOCOL: '',
    GIT_TERMINAL_PROMPT: '0',
    LC_ALL: 'C'
  })

  return new Promise((resolve, reject) => {
    const child = execFile(executable, [
      '--no-pager', '--literal-pathspecs', '--no-replace-objects',
      '-c', 'core.fsmonitor=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0',
      ...args
    ], {
      cwd: root, env, signal, windowsHide: true,
      encoding: 'utf8', timeout: 10_000, maxBuffer: 2 * 1024 * 1024
    }, (error, stdout, stderr) => {
      if (!error) return resolve({ text: stdout, truncated: false })
      if (signal?.aborted) return reject(signal.reason)
      if (allowMissing && error.code === 1) return resolve({ text: '', truncated: false })
      if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        if (partial) return resolve({ text: stdout, truncated: true })
        return reject(new ReadError('too_large'))
      }
      if (error.killed) return reject(new ReadError('timeout'))
      if (/not a git repository/i.test(stderr)) {
        return reject(new ReadError('not_repo'))
      }
      if (/dubious ownership/i.test(stderr)) {
        return reject(new ReadError('unsafe_repository'))
      }
      reject(new ReadError('git_read_failed'))
    })
    child.stdin?.on('error', () => {})
    child.stdin?.end(stdin)
  })
}

async function workspace(orca, expectedId, previousWorkspaceId) {
  const focused = await orca.host.call('workspace.readContext', {})
  if (!focused?.workspaceId) throw new ReadError('no_workspace')
  if (expectedId !== undefined && focused.workspaceId !== expectedId) {
    throw new ReadError('workspace_changed')
  }
  const { workspaces } = await orca.host.call('workspace.list', {})
  const focusedItem = workspaces.find(entry => entry.id === focused.workspaceId)
  if (!focusedItem) throw new ReadError('no_workspace', 'workspace_path_missing')
  const bot = isBotWorkspace(focusedItem)
  let item = focusedItem
  if (bot) {
    if (!previousWorkspaceId) {
      throw new ReadError('no_previous_workspace')
    }
    item = workspaces.find(entry => entry.id === previousWorkspaceId)
    if (!isLocalWorkspace(item) || isBotWorkspace(item)) {
      throw new ReadError('previous_workspace_unavailable')
    }
  }
  if (!isLocalWorkspace(item)) {
    throw new ReadError('not_local')
  }
  let root
  try {
    root = await realpath(item.path)
  } catch {
    if (bot) throw new ReadError('previous_workspace_unavailable', 'previous_workspace_inaccessible')
    throw new ReadError('workspace_unavailable')
  }
  return {
    id: item.id,
    focusId: focused.workspaceId,
    root,
    name: bot ? item.name : focused.displayName || item.name,
    botName: bot ? focused.displayName || focusedItem.name : null
  }
}

async function repositoryMetadata(root, signal) {
  const { text } = await readGit(root, ['rev-parse', '--show-toplevel', '--git-common-dir'], { signal })
  const [topLevel, commonDirectory] = text.split(/\r?\n/)
  const repository = await realpath(topLevel)
  if (pathKey(root) !== pathKey(repository)) {
    throw new ReadError('not_repo_root')
  }
  return commonDirectory ? resolve(root, commonDirectory) : null
}

function parseRefs(text) {
  return text.split('\n').flatMap(line => {
    const [name, object, peeled, symbolic, committerDate] = line.replace(/\r$/, '').split('\0')
    if (!name || symbolic) return []
    const id = peeled || object
    if (!OBJECT_ID.test(id)) return []
    const kind = name.startsWith('refs/heads/') ? 'local'
      : name.startsWith('refs/remotes/') ? 'remote' : 'tag'
    return [{
      name, id, kind, label: name.replace(/^refs\/(?:heads|remotes|tags)\//, ''),
      committedAt: Number(committerDate) || 0
    }]
  })
}

async function branchCreatedAt(commonDirectory, ref) {
  if (!commonDirectory || ref.kind !== 'local') return null
  const segments = ref.name.split('/')
  if (segments.some(part => !part || part === '.' || part === '..' || /[\\:]/.test(part))) return null
  const path = join(commonDirectory, 'logs', ...segments)
  try {
    if (!(await lstat(path)).isFile()) return null
    const file = await open(path, 'r')
    try {
      const buffer = Buffer.alloc(4096)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      const firstLine = buffer.toString('utf8', 0, bytesRead).split(/\r?\n/, 1)[0]
      const [change, action = ''] = firstLine.split('\t', 2)
      // An expired log can start with a later reference update.
      if (!/^(?:branch: Created from |commit \(initial\):|clone: from )/.test(action)) return null
      const creation = /^(?:0{40}|0{64}) [a-f0-9]+ .*?> (-?\d+) [+-]\d{4}$/.exec(change)
      return creation ? Number(creation[1]) : null
    } finally {
      await file.close()
    }
  } catch {
    return null
  }
}

async function sortBranches(branches, commonDirectory, signal) {
  const dated = []
  const batchSize = 24
  for (let index = 0; index < branches.length; index += batchSize) {
    signal?.throwIfAborted()
    const batch = branches.slice(index, index + batchSize)
    const results = await Promise.all(batch.map(async ref => ({
      ref,
      time: (await branchCreatedAt(commonDirectory, ref)) ?? ref.committedAt
    })))
    dated.push(...results)
  }
  signal?.throwIfAborted()
  dated.sort((a, b) => b.time - a.time || a.ref.name.localeCompare(b.ref.name))
  return dated.map(({ ref }) => ({ name: ref.name, label: ref.label, kind: ref.kind }))
}

function parseCommits(text, snapshot) {
  const fields = text.split('\0')
  const commits = []
  for (let index = 0; index + 4 < fields.length; index += 5) {
    const [id, parents, author, date, subject] = fields.slice(index, index + 5)
    if (!OBJECT_ID.test(id)) throw new ReadError('history_format')
    commits.push({
      id,
      parents: parents.split(' ').filter(hash => OBJECT_ID.test(hash)),
      author: shorten(author, 120),
      date,
      subject: shorten(subject, 1000),
      refs: snapshot.labels.get(id) ?? []
    })
  }
  return commits
}

async function loadPage(snapshot, signal) {
  if (!snapshot.tips.length) return { commits: [], more: false }
  const { text } = await readGit(snapshot.root, [
    'log', '--topo-order', '--no-notes', '--no-show-signature', '--no-decorate',
    '--encoding=UTF-8', '-z', '--format=tformat:%H%x00%P%x00%an%x00%aI%x00%s',
    '--skip=' + snapshot.offset, '--max-count=' + (PAGE_SIZE + 1), '--stdin'
  ], { signal, stdin: snapshot.tips.join('\n') + '\n' })
  const results = parseCommits(text, snapshot)
  const commits = results.slice(0, PAGE_SIZE)
  signal?.throwIfAborted()
  for (const commit of commits) snapshot.commits.set(commit.id, commit)
  snapshot.offset += commits.length
  return { commits, more: results.length > PAGE_SIZE }
}

function diffArgs(commit) {
  const revisions = commit.parents.length ? [commit.parents[0], commit.id] : ['--root', commit.id]
  return ['diff-tree', '-r', '--no-commit-id', '--no-renames', '--no-ext-diff', '--no-textconv',
    '--no-color', ...revisions]
}

function parseFiles(text) {
  return text.split('\0').flatMap(record => {
    const first = record.indexOf('\t')
    const second = record.indexOf('\t', first + 1)
    if (first < 0 || second < 0) return []
    const added = record.slice(0, first)
    const removed = record.slice(first + 1, second)
    return [{
      path: record.slice(second + 1),
      added: added === '-' ? null : Number(added),
      removed: removed === '-' ? null : Number(removed)
    }]
  })
}

function parsePatch(text, truncated) {
  const lines = []
  let oldLine = null
  let newLine = null
  for (const line of text.replace(/\n$/, '').split('\n')) {
    if (lines.length >= MAX_DIFF_LINES) return { lines, truncated: true }
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (header) {
      oldLine = Number(header[1])
      newLine = Number(header[2])
      lines.push({ kind: 'hunk', text: shorten(line, 600) })
      continue
    }
    if (oldLine === null || line.startsWith('\\')) continue
    const kind = line.startsWith('+') ? 'addition' : line.startsWith('-') ? 'deletion' : 'context'
    lines.push({
      kind,
      text: shorten(line.slice(1), 600),
      before: kind === 'addition' ? null : oldLine++,
      after: kind === 'deletion' ? null : newLine++
    })
  }
  return { lines, truncated }
}

export default function activate(orca) {
  const snapshots = new Map()
  let lastGitWorkspaceId
  let observedFocusId
  let trackingFocus = Promise.resolve()

  // Track selections even while the panel is closed. Only inspect the selected workspace's metadata.
  orca.events.on('workspace.changed', ({ context }) => {
    const id = context?.workspaceId
    if (observedFocusId === id) return
    observedFocusId = id
    if (!id) return
    trackingFocus = trackingFocus.then(async () => {
      const { workspaces } = await orca.host.call('workspace.list', {})
      const item = workspaces.find(entry => entry.id === id)
      if (!isLocalWorkspace(item) || isBotWorkspace(item)) return
      if (item.kind === 'folder') await access(join(item.path, '.git'), constants.F_OK)
      lastGitWorkspaceId = item.id
    }).catch(() => {
      // Ordinary folders and unavailable workspaces do not replace the last Git workspace.
    })
    return trackingFocus
  })

  async function currentSnapshot(input) {
    const snapshot = snapshots.get(input?.token)
    if (!snapshot) throw new ReadError('expired')
    const current = await workspace(orca, snapshot.focusId, snapshot.workspaceId)
    if (current.id !== snapshot.workspaceId || pathKey(current.root) !== pathKey(snapshot.root)) {
      throw new ReadError('workspace_changed', 'workspace_path_changed')
    }
    return snapshot
  }

  async function start(input, signal) {
    await trackingFocus
    const remembered = typeof input?.lastWorkspaceId === 'string' ? input.lastWorkspaceId : undefined
    const current = await workspace(orca, input?.workspaceId, lastGitWorkspaceId ?? remembered)
    let commonDirectory
    try {
      commonDirectory = await repositoryMetadata(current.root, signal)
    } catch (error) {
      if (current.botName && ['not_repo', 'not_repo_root'].includes(error?.code)) {
        throw new ReadError('previous_workspace_unavailable', 'previous_workspace_not_repo')
      }
      throw error
    }
    const [headResult, branchResult, refsResult] = await Promise.all([
      readGit(current.root, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { signal, allowMissing: true }),
      readGit(current.root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { signal, allowMissing: true }),
      readGit(current.root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(*objectname)%00%(symref)%00%(committerdate:unix)',
        'refs/heads', 'refs/remotes', 'refs/tags'], { signal })
    ])
    const head = headResult.text.trim()
    const headId = OBJECT_ID.test(head) ? head : null
    const branch = branchResult.text.trim()
    const refs = parseRefs(refsResult.text)
    const branches = refs.filter(ref => BRANCH_PREFIXES.some(prefix => ref.name.startsWith(prefix)))
    const scope = input?.scope || 'head'
    let tips
    if (scope === 'head') tips = headId ? [headId] : []
    else if (scope === 'all') tips = [...new Set([headId, ...branches.map(ref => ref.id)].filter(Boolean))]
    else {
      const ref = branches.find(item => item.name === scope)
      if (!ref) throw new ReadError('ref_changed')
      tips = [ref.id]
    }
    const labels = new Map()
    if (headId) labels.set(headId, [{ label: 'HEAD', kind: 'head' }])
    for (const ref of refs) {
      const values = labels.get(ref.id) ?? []
      if (values.length >= 8) continue
      values.push({ label: shorten(ref.label, 150), kind: ref.kind })
      labels.set(ref.id, values)
    }
    const snapshot = {
      token: randomUUID(), workspaceId: current.id, focusId: current.focusId, root: current.root, tips, labels,
      commits: new Map(), files: new Map(), offset: 0
    }
    const [page, orderedBranches] = await Promise.all([
      loadPage(snapshot, signal),
      sortBranches(branches, commonDirectory, signal)
    ])
    snapshots.set(snapshot.token, snapshot)
    if (snapshots.size > 6) snapshots.delete(snapshots.keys().next().value)
    return {
      token: snapshot.token,
      workspaceId: current.id,
      workspaceName: current.name,
      botName: current.botName,
      branch,
      detached: !branch && Boolean(headId),
      headId,
      branches: orderedBranches,
      ...page
    }
  }

  function loadedCommit(snapshot, id) {
    const commit = snapshot.commits.get(id)
    if (!commit) throw new ReadError('not_loaded')
    return commit
  }

  function handle(name, read) {
    orca.panels.handle(name, async (input, { signal }) => {
      try {
        return { ok: true, data: await read(input, signal) }
      } catch (error) {
        if (signal.aborted) throw error
        return error instanceof ReadError
          ? { ok: false, code: error.code, messageKey: error.message }
          : { ok: false, code: 'unavailable' }
      }
    })
  }

  handle('graph.start', start)
  handle('graph.more', async (input, signal) => {
    const snapshot = await currentSnapshot(input)
    if (snapshot.offset !== input.offset || snapshot.loading) {
      throw new ReadError('page_changed')
    }
    snapshot.loading = true
    try {
      return await loadPage(snapshot, signal)
    } finally {
      snapshot.loading = false
    }
  })
  handle('graph.files', async (input, signal) => {
    const snapshot = await currentSnapshot(input)
    const commit = loadedCommit(snapshot, input.id)
    const { text } = await readGit(snapshot.root, [
      ...diffArgs(commit), '--numstat', '-z', '--'
    ], { signal })
    const files = parseFiles(text)
    const limited = files.slice(0, MAX_FILES)
    snapshot.files.set(commit.id, limited)
    if (snapshot.files.size > 8) snapshot.files.delete(snapshot.files.keys().next().value)
    return { files: limited, total: files.length }
  })
  handle('graph.patch', async (input, signal) => {
    const snapshot = await currentSnapshot(input)
    const commit = loadedCommit(snapshot, input.id)
    const file = Number.isSafeInteger(input.index) && snapshot.files.get(commit.id)?.[input.index]
    if (!file) throw new ReadError('file_unavailable')
    if (file.added === null) return { lines: [], binary: true, truncated: false }
    const { text, truncated } = await readGit(snapshot.root, [
      ...diffArgs(commit), '--patch', '--unified=3', '--', file.path
    ], { signal, partial: true })
    return { ...parsePatch(text, truncated), binary: false }
  })
}
