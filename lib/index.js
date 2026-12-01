/**
 * dsh-session-handoff — 宿主插件：导出/导入 v4 原生会话，并即时登记到工作区。
 *
 * 与 bin/dsh-session-handoff.mjs 共用 .handoff.jsonl 格式：
 *   第 1 行 bundle 元信息；第 2 行会话物理 header；之后是原始事件行。
 *
 * 导入走 sessionPersistence 的公开 API（create + append + flush），
 * 再用 workspaceRegistry 的 attachSession 即时登记，所以不需要重启 DSH。
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { LOADED_VERSION } from './version.js'
import { readConfig, writeConfig, gitAvailable, syncStatus, planPush, applyPush, planPull, applyPull, handoffDir, git, listWorkspaceSessions, pluginRootDir, pluginVersion, applyDeletions, removeTombstone, archiveLocalSessions, gitPullFf, queuePullUpdates, listPullUpdates, clearPullUpdates } from './sync-engine.mjs'

export const name = 'session-handoff'
// webServer：悬浮窗 HTTP 路由。connection 用 ctx.get 懒取（缺失时降级），不进 inject。
// 不用对象级 inject：它会推迟整个 apply()，而桌面壳的注入表在宿主启动时一次性收集，
// 晚了就永远进不去（whale-widget #152/#153 同款坑）。服务用 root.inject 局部等待。
// 无顶层 inject：apply() 立刻执行，先抢注桌面注入行（宿主启动时一次性收集注入表）。
// 依赖（tools/webServer）全部用 ctx.inject 局部等待 —— whale-widget #152 同款。


const BUNDLE_FORMAT = 'dsh-session-handoff'
const BUNDLE_VERSION = 1
const SESSION_FORMAT_VERSION = 4

/** 前端勾选：body.selected 是 id 数组。为空表示全选（保持旧行为）。 */
function pickSelected(ids, selected) {
  if (!Array.isArray(selected) || selected.length === 0) return null
  const set = new Set(selected.map(String))
  return ids.filter((id) => set.has(String(id)))
}

/**
 * 把"刚导入但未激活"的会话广播给前端，侧边栏无需重启即可显示。
 * 宿主 sessionController 内部有 summarizeCold({header, formatStatus})，
 * 正是"持久化但未激活"会话的列表项构造器；再用宿主同一个事件 api-session/added 通知客户端。
 */
export function announceImported(ctx, cwd, applied) {
  const announced = []
  let listState = null
  try {
    const controller = ctx.get?.('sessionController') ?? ctx.sessionController
    listState = controller?.listState ?? null
  } catch {}
  if (!listState || typeof listState.summarizeCold !== 'function') return announced
  const rows = []
    .concat(applied?.imported ?? [])
    .concat(applied?.forked ?? [])
  for (const row of rows) {
    const id = row?.sessionId
    if (typeof id !== 'string') continue
    try {
      const bundle = readBundle(join(handoffDir(cwd), id + '.handoff.jsonl'))
      const summary = listState.summarizeCold({ header: bundle.header, formatStatus: 'current' })
      try { ctx.emit('api-session/added', summary) } catch {}
      announced.push(id)
    } catch {
      // 单个失败（例如 fork 副本没有同名 bundle）不影响其它会话的即时显示。
    }
  }
  return announced
}

/** sessions 服务是否可用（活会话通道）。 */
function hasLiveService(sessions) {
  return !!sessions && typeof sessions.get === 'function'
}

function physicalHeader(header) {
  return { type: 'session', version: SESSION_FORMAT_VERSION, ...header }
}

function logicalHeader(line) {
  if (line === null || typeof line !== 'object') throw new Error('bundle header is not an object')
  if (line.type !== 'session') throw new Error('bundle header type is not "session"')
  if (line.version !== SESSION_FORMAT_VERSION) {
    throw new Error('bundle session format is v' + String(line.version) + ', this harness only reads v' + SESSION_FORMAT_VERSION)
  }
  // 逻辑 header 必须保留 version：V4 编码器把它当作 SessionHeader 的一部分校验。
  const { type: _type, ...header } = line
  if (!Number.isSafeInteger(header.version)) throw new Error('bundle header has no valid session format version')
  return header
}

function readBundle(file) {
  if (!existsSync(file)) throw new Error('bundle not found: ' + file)
  const lines = readFileSync(file, 'utf8').split('\n')
  if (lines.length < 2) throw new Error('bundle is too short: ' + file)
  const meta = JSON.parse(lines[0])
  if (meta.format !== BUNDLE_FORMAT) throw new Error('not a dsh-session-handoff bundle: ' + file)
  if (meta.formatVersion !== BUNDLE_VERSION) throw new Error('unsupported bundle format version: ' + String(meta.formatVersion))
  if (meta.sessionFormat !== SESSION_FORMAT_VERSION) throw new Error('bundle session format mismatch')
  const header = logicalHeader(JSON.parse(lines[1]))
  const eventLines = []
  for (let i = 2; i < lines.length; i++) if (lines[i].length > 0) eventLines.push(lines[i])
  return { meta, header, eventLines }
}

function parseEvents(eventLines) {
  const events = []
  let expected = 0
  for (const [index, line] of eventLines.entries()) {
    let event
    try { event = JSON.parse(line) } catch { throw new Error('event line ' + (index + 1) + ' is not valid JSON') }
    if (!Number.isSafeInteger(event.seq)) throw new Error('event line ' + (index + 1) + ' has no integer seq')
    if (event.seq !== expected) throw new Error('event seq gap: expected ' + expected + ' at line ' + (index + 1) + ', got ' + event.seq)
    expected = event.seq + 1
    events.push(event)
  }
  return events
}

function baseDir(exec) {
  try {
    const cwd = exec?.agent?.session?.header?.cwd
    if (typeof cwd === 'string' && cwd.length > 0) return cwd
  } catch {}
  return process.cwd()
}

function currentSessionId(exec) {
  try {
    const id = exec?.agent?.session?.id
    if (typeof id === 'string' && id.length > 0) return id
  } catch {}
  return undefined
}

async function exportSession(ctx, args, exec) {
  const sessionId = typeof args.sessionId === 'string' && args.sessionId.length > 0 ? args.sessionId : currentSessionId(exec)
  if (sessionId === undefined) throw new Error('session_export needs a sessionId (no owning agent session)')
  const handle = await ctx.sessionPersistence.open(sessionId, 'read')
  try {
    const header = handle.header
    if (header.isSeeded === true) {
      throw new Error('session "' + sessionId + '" is seeded (fork/inherited prefix); native export is not supported yet')
    }
    const { events } = await handle.read(0)
    const outDir = typeof args.outDir === 'string' && args.outDir.length > 0
      ? (isAbsolute(args.outDir) ? args.outDir : resolve(baseDir(exec), args.outDir))
      : join(header.cwd ?? baseDir(exec), '.dsh-handoff')
    mkdirSync(outDir, { recursive: true })
    const file = join(outDir, sessionId + '.handoff.jsonl')
    const meta = {
      format: BUNDLE_FORMAT,
      formatVersion: BUNDLE_VERSION,
      sessionFormat: SESSION_FORMAT_VERSION,
      exportedAt: new Date().toISOString(),
      source: { id: header.id, cwd: header.cwd ?? null, agentPreset: header.agentPreset ?? null },
    }
    const lines = [JSON.stringify(meta), JSON.stringify(physicalHeader(header)), ...events.map((event) => JSON.stringify(event))]
    writeFileSync(file, lines.join('\n') + '\n', 'utf8')
    return { file, sessionId, events: events.length }
  } finally {
    await handle.close()
  }
}

async function importSession(ctx, args, exec) {
  if (typeof args.file !== 'string' || args.file.length === 0) throw new Error('session_import needs a bundle file path')
  const file = isAbsolute(args.file) ? args.file : resolve(baseDir(exec), args.file)
  const { meta, header, eventLines } = readBundle(file)
  const events = parseEvents(eventLines)
  if (header.isSeeded === true) throw new Error('this bundle is a seeded (fork) session; importing it is not supported yet')
  const cwd = typeof args.cwd === 'string' && args.cwd.length > 0 ? args.cwd : header.cwd
  if (typeof cwd !== 'string' || cwd.length === 0) throw new Error('session_import needs a target cwd (the bundle header carries none)')
  const newId = 'session-' + randomUUID()
  delete header.type // v4 header 不接受 type 字段（physicalHeader 导出时加的）
  const handle = await ctx.sessionPersistence.create({ ...header, id: newId, cwd })
  try {
    // 宿主校验 delivery marker 的 data.sessionId 必须等于 header.id；导入换了新 id，
    // 必须把每个事件里的 sessionId 一并重写，否则报 "delivery marker names the wrong Session"。
    const remapped = events.map((event) => {
      if (event && typeof event === 'object' && event.data && typeof event.data === 'object'
        && 'sessionId' in event.data) {
        return { ...event, data: { ...event.data, sessionId: newId } }
      }
      return event
    })
    if (remapped.length > 0) await handle.append(remapped)
    await handle.flush()
  } finally {
    await handle.close()
  }
  const result = { file, sessionId: newId, cwd, events: events.length }
  const sourceId = meta?.source?.id
  if (typeof sourceId === 'string') result.sourceId = sourceId
  if (args.attach !== false) {
    try {
      let entity = await ctx.workspaceRegistry.resolveByPath(cwd)
      if (entity === undefined) entity = await ctx.workspaceRegistry.create(cwd)
      await entity.attachSession(newId)
      result.workspace = entity.path
    } catch (error) {
      result.workspaceError = error instanceof Error ? error.message : String(error)
    }
  }
  return result
}

async function unregisterSession(ctx, args) {
  if (typeof args.sessionId !== 'string' || args.sessionId.length === 0) throw new Error('session_unregister needs a sessionId')
  const cwd = typeof args.cwd === 'string' && args.cwd.length > 0 ? args.cwd : undefined
  const entities = cwd === undefined
    ? ctx.workspaceRegistry.list()
    : [await ctx.workspaceRegistry.resolveByPath(cwd)].filter((entity) => entity !== undefined)
  for (const entity of entities) {
    const record = entity.sessionIds.includes ? entity.sessionIds : []
    if (!record.includes(args.sessionId)) continue
    await entity.detachSession(args.sessionId)
    return { sessionId: args.sessionId, workspace: entity.path, detached: true }
  }
  return { sessionId: args.sessionId, detached: false }
}

async function listSessions(ctx, args) {
  const entries = await ctx.sessionPersistence.list()
  const filter = typeof args.cwd === 'string' && args.cwd.length > 0 ? args.cwd : undefined
  const rows = []
  for (const entry of entries) {
    const header = entry?.header ?? entry
    if (header === undefined || header === null || typeof header !== 'object') continue
    if (typeof header.id !== 'string') continue
    if (filter !== undefined && header.cwd !== filter) continue
    const row = { sessionId: header.id }
    if (typeof header.cwd === 'string') row.cwd = header.cwd
    if (Number.isSafeInteger(header.createdAt)) row.createdAt = header.createdAt
    if (typeof header.agentPreset === 'string') row.agentPreset = header.agentPreset
    rows.push(row)
  }
  rows.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0))
  const limit = Number.isSafeInteger(args.limit) && args.limit > 0 ? args.limit : 50
  return { total: rows.length, shown: Math.min(limit, rows.length), sessions: rows.slice(0, limit) }
}

const SESSION_ROW = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string' },
    cwd: { type: 'string' },
    createdAt: { type: 'integer' },
    agentPreset: { type: 'string' },
  },
  required: ['sessionId'],
}

const exportTool = {
  name: 'session_export',
  description: 'Export a DSH session as a portable .handoff.jsonl file into the workspace (default <cwd>/.dsh-handoff). The file carries the raw native event stream, so it can be committed to git and imported on another machine with session_import. Session logs may contain tool output and secrets: warn the user before committing them.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      sessionId: { type: 'string', description: 'Session to export. Defaults to the current session.' },
      outDir: { type: 'string', description: 'Output directory. Defaults to <session cwd>/.dsh-handoff.' },
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file: { type: 'string' },
        sessionId: { type: 'string' },
        events: { type: 'integer' },
      },
      required: ['file', 'sessionId', 'events'],
    },
    render: (_args, value) => [{ type: 'text', text: 'Exported ' + value.events + ' events from ' + value.sessionId + ' to ' + value.file }],
  },
  execute: (args, exec) => exportSession(exec.ctx ?? undefined, args, exec),
}

const importTool = {
  name: 'session_import',
  description: 'Import a .handoff.jsonl bundle as a new native session (new id) and attach it to the matching workspace so it appears in the sidebar immediately. The target DSH must use the same session format (v4).',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      file: { type: 'string', description: 'Bundle file path (absolute, or relative to the current workspace).' },
      cwd: { type: 'string', description: 'Target workspace directory. Defaults to the cwd recorded in the bundle.' },
      attach: { type: 'boolean', description: 'Attach the imported session to its workspace. Defaults to true.' },
    },
    required: ['file'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        file: { type: 'string' },
        sessionId: { type: 'string' },
        cwd: { type: 'string' },
        events: { type: 'integer' },
        sourceId: { type: 'string' },
        workspace: { type: 'string' },
        workspaceError: { type: 'string' },
      },
      required: ['file', 'sessionId', 'cwd', 'events'],
    },
    render: (_args, value) => [{
      type: 'text',
      text: 'Imported ' + value.events + ' events as ' + value.sessionId + ' (cwd ' + value.cwd + ')'
        + (typeof value.workspace === 'string' ? '; attached to ' + value.workspace : '; workspace attach failed: ' + (value.workspaceError ?? 'attach skipped')),
    }],
  },
  execute: (args, exec) => importSession(exec.ctx ?? undefined, args, exec),
}

const listTool = {
  name: 'session_list',
  description: 'List stored DSH sessions with their ids and cwds, optionally filtered by workspace path. Useful before session_export.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      cwd: { type: 'string', description: 'Only sessions whose recorded cwd equals this path.' },
      limit: { type: 'integer', description: 'Maximum rows to return. Defaults to 50.' },
    },
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        total: { type: 'integer' },
        shown: { type: 'integer' },
        sessions: { type: 'array', items: SESSION_ROW },
      },
      required: ['total', 'shown', 'sessions'],
    },
    render: (_args, value) => [{
      type: 'text',
      text: value.shown + '/' + value.total + ' sessions:\n' + value.sessions.map((s) => s.sessionId + '  ' + (s.cwd ?? '(no cwd)')).join('\n'),
    }],
  },
  execute: (args, exec) => listSessions(exec.ctx ?? undefined, args),
}

const unregisterTool = {
  name: 'session_unregister',
  description: 'Detach a session from its workspace so it stops appearing in the sidebar. The stored session file is left on disk: delete it yourself only after DSH is closed, because a running host may still hold the write lock.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    properties: {
      sessionId: { type: 'string', description: 'Session to detach.' },
      cwd: { type: 'string', description: 'Workspace to detach it from. Defaults to every workspace.' },
    },
    required: ['sessionId'],
  },
  output: {
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        sessionId: { type: 'string' },
        workspace: { type: 'string' },
        detached: { type: 'boolean' },
      },
      required: ['sessionId', 'detached'],
    },
    render: (_args, value) => [{
      type: 'text',
      text: value.detached
        ? 'Detached ' + value.sessionId + ' from ' + value.workspace
        : 'Session ' + value.sessionId + ' was not attached to any workspace',
    }],
  },
  execute: () => { throw new Error('unbound') },
}

// ---------------------------------------------------------------------------
// 悬浮窗 HTTP 路由（webServer）+ 桌面端脚本注入（webserver/index-inject）
// ---------------------------------------------------------------------------

const JSON_HEADERS = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }

// 信任栅栏：宿主 connection 服务可用就委托它；不可用则退化为自校验（只放行回环 Host）。
// 写请求（POST）必须来自本机，避免远端拿到 Web 会话就能改 git 远端配置。
function makeBarrier(ctx) {
  const WRITE = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
  const fence = () => {
    try {
      const conn = ctx.get ? ctx.get('connection') : ctx.connection
      return conn && typeof conn.requestRejection === 'function' ? conn : null
    } catch { return null }
  }
  const loopback = (hostname) => hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
  return function rejected(req, res) {
    const deny = (code) => { try { res.statusCode = code || 403; res.end() } catch {} ; return true }
    let host = ''
    try { host = new URL('http://' + String(req?.headers?.host ?? '')).hostname.toLowerCase() } catch { return deny(403) }
    const method = String(req?.method ?? 'GET').toUpperCase()
    const conn = fence()
    if (conn) {
      try {
        const code = conn.requestRejection(req)
        if (code !== undefined && code !== null && code !== false) return deny(typeof code === 'number' ? code : 403)
      } catch { return deny(403) }
    } else if (!loopback(host)) {
      return deny(403)
    }
    if (WRITE.has(method) && !loopback(host)) return deny(403)
    return false
  }
}

function registerRoute(server, rejected, route) {
  const inner = route?.handler
  const wrapped = { ...route, handler: async (req, res) => { if (rejected(req, res)) return; return inner(req, res) } }
  return server.register(wrapped)
}

function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    let data = ''
    req.on('data', (chunk) => { data += chunk.toString('utf8') })
    req.on('end', () => { try { resolveBody(data.length > 0 ? JSON.parse(data) : {}) } catch (error) { rejectBody(error) } })
    req.on('error', rejectBody)
  })
}

async function resolveCwd(registry, requested) {
  if (typeof requested === 'string' && requested.length > 0) return requested
  const saved = readConfig().workspace
  if (typeof saved === 'string' && saved.length > 0) return saved
  const entity = await registry.resolveByPath(process.cwd())
  if (entity !== undefined) return entity.path
  const all = registry.list()
  return all[0]?.path
}

function registerSyncRoutes(ctx, rejected) {
  // 捕获服务引用：路由 handler 在请求时可能运行于已失效的插件上下文（热重载/停用后），
  // 此时访问 persistence 会抛 "cannot get required service ... in inactive context"。
  const persistence = ctx.sessionPersistence
  const registry = ctx.workspaceRegistry
  const server = ctx.webServer
  // 活会话访问器：会话在 DSH 中打开时，读文件可能被占用，直接读宿主内存里的 Session。
  // 每次请求时才解析 sessions 服务：插件可能在 sessions 就绪前加载，注册时捕获会永久为 null。
  const liveReady = () => {
    try { return hasLiveService(ctx.get ? ctx.get('sessions') : ctx.sessions) } catch { return false }
  }
  const live = {
    get: (id) => {
      try {
        const sessions = ctx.get ? ctx.get('sessions') : ctx.sessions
        if (!sessions || typeof sessions.get !== 'function') return null
        return sessions.get(id) ?? null
      } catch { return null }
    },
  }
  const disposers = []
  const base = '/dsh-session-handoff'
  const json = (res, payload) => { res.writeHead(200, JSON_HEADERS); res.end(JSON.stringify(payload)) }
  const fail = (res, error) => { res.writeHead(200, JSON_HEADERS); res.end(JSON.stringify({ ok: false, error: String(error?.message ?? error) })) }

  disposers.push(registerRoute(server, rejected, {
    kind: 'exact',
    path: base + '/widget.js',
    handler: (_req, res) => {
      const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'sync-widget.js')
      try {
        const bytes = readFileSync(file)
        res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'no-store' })
        res.end(bytes)
      } catch (error) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('widget script unavailable: ' + String(error?.message ?? error))
      }
    },
  }))


  disposers.push(registerRoute(server, rejected, {
    kind: 'exact',
    path: base + '/status.json',
    handler: async (req, res) => {
      try {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const cwd = await resolveCwd(registry, url.searchParams.get('cwd'))
        json(res, { ok: true, liveAvailable: liveReady(), loadedVersion: LOADED_VERSION, ...(await syncStatus(persistence, registry, cwd, { live })) })
      } catch (error) { fail(res, error) }
    },
  }))

  disposers.push(registerRoute(server, rejected, {
    kind: 'exact',
    path: base + '/push',
    handler: async (req, res) => {
      try {
        const body = await readBody(req)
        const cwd = await resolveCwd(registry, body.cwd)
        // 先快进拉一次：让本机看到其它机器已提交的墓碑（否则会把已删除的会话推回来）。
        // 失败（本地未提交改动/网络）不阻塞推送，只在结果里提示。
        const preSync = await gitPullFf(cwd, 30000)
        const syncWarning = preSync.code === 0 ? null : (preSync.stderr || preSync.error || 'git pull --ff-only failed').slice(0, 200)
        // 恢复：用户勾选了“云端已删除但本机仍有”的会话 → 先移除墓碑，再按普通推送处理。
        const restoreIds = Array.isArray(body.restoreIds) ? body.restoreIds.filter((id) => typeof id === 'string') : []
        for (const id of restoreIds) removeTombstone(cwd, id)
        const plan = await planPush(persistence, cwd, registry)
        // 只推送用户勾选的会话（未勾选则全部）
        const pickedPush = pickSelected(plan.write.map((step) => step.id), body.selected)
        if (pickedPush !== null) {
          plan.write = plan.write.filter((step) => pickedPush.includes(step.id))
          plan.forked = (plan.forked ?? []).filter((step) => pickedPush.includes(step.id))
        }
        const applied = await applyPush(persistence, cwd, plan)
        // 删除：本地已删除/归档、但远端还有 bundle 的会话，写墓碑并移除 bundle。
        const deleteIds = Array.isArray(body.deleteIds) ? body.deleteIds.filter((id) => typeof id === 'string') : []
        const deleted = deleteIds.length > 0 ? applyDeletions(cwd, deleteIds) : { removed: [] }
        const gitResult = await git(['add', '-A', handoffDir(cwd)], cwd)
        if (gitResult.code !== 0) return json(res, { ok: false, stage: 'add', error: gitResult.stderr || gitResult.error, ...applied, deleted, plan })
        // 有变更才 commit；没有时不算失败。
        let committed = true
        let commitOut = ''
        const changedCount = applied.written.length + deleted.removed.length
        // .gitignore 把 .dsh-handoff 忽略掉时，git add 会静默无效、commit 空跑、push 显示 up-to-date ——
        // 用户看到“完成”但其实什么都没同步。这里检测并明确报错。
        if (changedCount > 0) {
          const staged = await git(['status', '--porcelain', handoffDir(cwd)], cwd)
          const stagedLines = (staged.stdout || '').split('\n').filter((line) => line.length > 0)
          if (stagedLines.length === 0) {
            return json(res, {
              ok: false,
              stage: 'ignored',
              error: '.dsh-handoff 被 .gitignore 忽略了，bundle 无法提交。请从仓库的 .gitignore 里去掉 .dsh-handoff/ 再推送。',
              plan,
              ...applied,
              deleted,
            })
          }
        }
        if (changedCount > 0) {
          const parts = []
          if (applied.written.length > 0) parts.push('push ' + applied.written.length + ' bundle(s)')
          if (deleted.removed.length > 0) parts.push('delete ' + deleted.removed.length + ' bundle(s)')
          const commit = await git(['commit', '-m', 'session sync: ' + parts.join(', ')], cwd)
          committed = commit.code === 0 || /nothing to commit/i.test(commit.stdout + commit.stderr)
          commitOut = commit.stdout || commit.stderr
          if (!committed) return json(res, { ok: false, stage: 'commit', error: commitOut, plan, ...applied, deleted })
        }
        // push：退出码 0 不代表真的推上去了（分支名不匹配时会静默 no-op），
        // 所以推送后比对本地 HEAD 和远端 HEAD。
        let pushOut = null
        let pushVerified = true
        if (committed) {
          const push = await git(['push', 'origin', 'HEAD'], cwd)
          pushOut = { code: push.code, stderr: push.stderr }
          if (push.code !== 0) {
            pushVerified = false
          } else {
            const local = await git(['rev-parse', 'HEAD'], cwd)
            const remoteRef = await git(['rev-parse', '@{u}'], cwd)
            pushVerified = local.code === 0 && remoteRef.code === 0 && local.stdout === remoteRef.stdout
            if (!pushVerified) pushOut.stderr = (pushOut.stderr || '') + ' (本地与远端 HEAD 不一致，push 可能未生效)'
          }
        }
        json(res, { ok: committed && pushVerified, plan, ...applied, deleted, commit: commitOut, push: pushOut, syncWarning })
      } catch (error) { fail(res, error) }
    },
  }))

  disposers.push(registerRoute(server, rejected, {
    kind: 'exact',
    path: base + '/pull',
    handler: async (req, res) => {
      try {
        const body = await readBody(req)
        const cwd = await resolveCwd(registry, body.cwd)
        // 网络失败不阻塞导入：本地 .dsh-handoff 里已有的 bundle 照样可以导入/更新。
        const fetched = await gitPullFf(cwd)
        const syncWarning = fetched.code === 0 ? null : ('未能从远端拉取（使用本地已有 bundle）：' + String(fetched.stderr || fetched.error || '').split('\n')[0]).slice(0, 200)
        const plan = await planPull(persistence, registry, cwd, { live })
        // 只拉取用户勾选的会话（未勾选则全部）
        const candidates = [...plan.import, ...plan.overwrite, ...plan.fork].map((step) => step.id)
        const pickedPull = pickSelected(candidates, body.selected)
        if (pickedPull !== null) {
          plan.import = plan.import.filter((step) => pickedPull.includes(step.id))
          plan.overwrite = plan.overwrite.filter((step) => pickedPull.includes(step.id))
          plan.fork = plan.fork.filter((step) => pickedPull.includes(step.id))
        }
        const applied = await applyPull(persistence, registry, plan, { live })
        // 让侧边栏即时显示新导入的会话：宿主靠 session/created -> api-session/added 更新列表，
        // 而我们用底层 persistence 写文件不会触发 session/created，这里手动补广播。
        // 打开中的会话无法安全写入：记入队列，本次 DSH 下次启动时自动完成更新。
        const queued = (plan.problems ?? []).filter((p) => p.reason === 'open-session').map((p) => p.id)
        if (queued.length > 0) queuePullUpdates(cwd, queued)
        const announced = announceImported(ctx, cwd, applied)
        json(res, { ok: true, plan, ...applied, announced, queued, syncWarning, liveAvailable: liveReady() })
      } catch (error) {
        // 把原始错误翻译成可操作提示：带上插件版本与活会话通道状态，便于判断是否装的是旧版。
        const raw = String(error?.message ?? error)
        const version = pluginVersion(pluginRootDir()) ?? 'unknown'
        const where = '（插件 v' + version + '，活会话通道：' + (liveReady() ? '可用' : '不可用') + '）'
        let human = raw
        if (/already exists/i.test(raw)) {
          human = '宿主仍认为该会话存在，但无法以正常方式打开它。请先把插件更新到最新版后重试；若仍失败，重启一次 DSH（无需关闭会话）。'
        }
        fail(res, new Error(human + where))
      }
    },
  }))

  // 插件自我更新：在插件自己的 git 仓库里 pull（仅快进），返回前后版本与提交。
  // 本机删除：把会话在宿主里归档（从侧边栏隐藏），用于"云端已删除 · 本机仍有"。
  disposers.push(registerRoute(server, rejected, {
    kind: 'exact',
    path: base + '/local-delete',
    handler: async (req, res) => {
      try {
        const body = await readBody(req)
        const ids = Array.isArray(body.ids) ? body.ids.filter((id) => typeof id === 'string') : []
        if (ids.length === 0) return json(res, { ok: false, error: 'no session ids requested' })
        const result = await archiveLocalSessions(registry, ids)
        json(res, { ok: result.errors.length === 0, ...result })
      } catch (error) { fail(res, error) }
    },
  }))

  disposers.push(registerRoute(server, rejected, {
    kind: 'exact',
    path: base + '/update',
    handler: async (req, res) => {
      try {
        const root = pluginRootDir()
        const beforeVersion = pluginVersion(root)
        const before = await git(['rev-parse', '--short', 'HEAD'], root, 20000)
        const fetched = await git(['pull', '--ff-only'], root, 120000)
        if (fetched.code !== 0) {
          return json(res, {
            ok: false,
            stage: 'pull',
            error: fetched.stderr || fetched.error,
            hint: '插件目录不是 git 仓库，或本地有改动/网络不通；也可以直接重新安装新版。',
            version: beforeVersion,
            before: before.code === 0 ? before.stdout : null,
          })
        }
        const after = await git(['rev-parse', '--short', 'HEAD'], root, 20000)
        const changed = before.code === 0 && after.code === 0 && before.stdout !== after.stdout
        json(res, {
          ok: true,
          changed,
          version: pluginVersion(root),
          previousVersion: beforeVersion,
          before: before.code === 0 ? before.stdout : null,
          after: after.code === 0 ? after.stdout : null,
          output: fetched.stdout || fetched.stderr,
          restartRequired: changed,
        })
      } catch (error) { fail(res, error) }
    },
  }))

  disposers.push(registerRoute(server, rejected, {
    kind: 'exact',
    path: base + '/config.json',
    handler: async (req, res) => {
      try {
        if (req.method === 'GET') return json(res, { ok: true, config: readConfig() })
        const body = await readBody(req)
        json(res, { ok: true, config: writeConfig(body) })
      } catch (error) { fail(res, error) }
    },
  }))

  return () => { for (const d of disposers) { try { d() } catch {} } }
}

export function apply(ctx) {

  // ① 桌面端注入行：apply 第一件事，不依赖任何服务
  const scriptTag = '<script defer src="/dsh-session-handoff/widget.js"></script>'
  const rowDisposers = []
  const disposers = []
  ctx.effect?.(() => () => { for (const d of [...rowDisposers, ...disposers]) { try { d() } catch {} } })

  rowDisposers.push(ctx.on?.('webserver/index-inject', (table) => {
    try {
      if (!Array.isArray(table)) return
      for (const row of table) {
        if (!row) continue
        if (row.kind === 'script-src' && row.src === '/dsh-session-handoff/widget.js') return
        if (row.kind === 'script' && typeof row.text === 'string'
          && row.text.includes('__dshSessionSyncLoaded')) return
      }
      const widgetSrc = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'assets', 'sync-widget.js'), 'utf8')
        .replace(/<\/script/gi, '<\\/script')
      table.push({ kind: 'script', placement: 'body', text: widgetSrc })
    } catch (error) {
      // 读不到 widget 文件（例如安装不完整）时跳过注入，绝不把异常抛进宿主的注入流程。
      try { ctx.logger?.warn?.('session-handoff: widget injection skipped', error) } catch {}
    }
  }))

  // ② 工具：局部等 tools 服务
  ctx.inject?.(['tools', 'sessionPersistence', 'workspaceRegistry'], (toolCtx) => {
    // 捕获服务引用：工具可能在插件上下文失效后仍被宿主短暂持有，届时不能访问 toolCtx.*
    const services = {
      sessionPersistence: toolCtx.sessionPersistence,
      workspaceRegistry: toolCtx.workspaceRegistry,
    }
    const bind = (tool, run) => ({ ...tool, execute: (args, exec) => run(services, args, exec) })
    toolCtx.tools.register(bind(exportTool, exportSession))
    toolCtx.tools.register(bind(importTool, importSession))
    toolCtx.tools.register(bind(listTool, listSessions))
    toolCtx.tools.register(bind(unregisterTool, unregisterSession))
  })

  // ③ 路由 + web 形态 tapIndex：局部等 webServer
  ctx.inject?.(['webServer', 'sessionPersistence', 'workspaceRegistry'], (svcCtx) => {
    if (!svcCtx.webServer || typeof svcCtx.webServer.register !== 'function') return
    // 路由"整代接管"：
    //   - 安装/升级插件会触发宿主热重载（Fiber._reload）。旧一代实例可能还没 dispose
    //     新一代的就已 apply，此时直接注册会抛 "duplicate exact route"，宿主把它当
    //     致命加载错误 → 整个 DSH 退出（用户看到的"装完就闪退"）。
    //   - 所以把本代的路由清理函数挂在共享的 webServer 对象上：新一代先卸载上一代，
    //     再注册自己的；旧一代稍后 dispose 时发现已被接管，就不再清理（否则会误删新路由）。
    const server = svcCtx.webServer
    const previousCleanup = server.__dshSessionHandoffCleanup
    if (typeof previousCleanup === 'function') {
      try { previousCleanup() } catch {}
      try { delete server.__dshSessionHandoffCleanup } catch {}
    }
    const rejected = makeBarrier(svcCtx)
    let routeCleanup = null
    try {
      routeCleanup = registerSyncRoutes(svcCtx, rejected)
    } catch (error) {
      // 兜底：如果上一次安装的是更旧的版本（没挂清理函数），路由可能仍然存在。
      // 这时不要让宿主启动失败，旧路由继续服务，重启后自然切到新版本。
      if (/duplicate\s+(exact\s+)?route/i.test(String(error?.message ?? error))) return
      try { delete server.__dshSessionHandoffCleanup } catch {}
      throw error
    }
    const cleanup = () => {
      try { routeCleanup() } catch {}
    }
    try { server.__dshSessionHandoffCleanup = cleanup } catch {}
    disposers.push(() => {
      // 已被新一代接管：不要清理（新路由归新实例所有）。
      try {
        if (server.__dshSessionHandoffCleanup !== cleanup) return
        delete server.__dshSessionHandoffCleanup
      } catch {}
      cleanup()
    })
    // 启动后自动完成"排队中的拉取更新"：打开中的会话在重启后已关闭，可以安全原地更新。
    const runQueuedUpdates = async () => {
      let rows = []
      try { rows = listPullUpdates() } catch { rows = [] }
      for (const row of rows) {
        if (!row || typeof row.cwd !== 'string') continue
        try {
          const fetched = await gitPullFf(row.cwd)
          if (fetched.code !== 0) continue
          const plan = await planPull(persistence, registry, row.cwd, { live })
          const ids = new Set(row.ids)
          plan.import = plan.import.filter((step) => ids.has(step.id))
          plan.overwrite = plan.overwrite.filter((step) => ids.has(step.id))
          plan.fork = plan.fork.filter((step) => ids.has(step.id))
          if (plan.import.length + plan.overwrite.length + plan.fork.length > 0) {
            const applied = await applyPull(persistence, registry, plan, { live })
            announceImported(ctx, row.cwd, applied)
          }
          const remaining = (plan.problems ?? []).filter((p) => p.reason === 'open-session').map((p) => p.id)
          if (remaining.length > 0) queuePullUpdates(row.cwd, remaining)
          else clearPullUpdates(row.cwd)
        } catch {
          // 单条失败保持队列，下次启动再试。
        }
      }
    }
    setTimeout(() => { void runQueuedUpdates() }, 8000)
    setTimeout(() => { void runQueuedUpdates() }, 65000)

    try {
      svcCtx.webServer.tapIndex?.((html) => {
        if (typeof html !== 'string' || html.includes('/dsh-session-handoff/widget.js')) return html
        return html.includes('</body>') ? html.replace('</body>', scriptTag + '</body>') : html + scriptTag
      })
    } catch {}
  })
}