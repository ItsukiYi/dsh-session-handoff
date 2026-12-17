/**
 * dsh-session-handoff — 同步引擎（纯逻辑，不碰 HTTP/UI）
 *
 * 同步模型：
 *   每个工作区 <cwd>/.dsh-handoff/<sessionId>.handoff.jsonl 是这台机器对该会话的镜像；
 *   git 把这些 bundle 推到远端，另一台机器 pull 后逐个 diff/导入。
 *
 * diff 规则（用户拍板）：
 *   - 本地事件 == 远端事件                 → same（无操作）
 *   - 共同前缀一致，一方更长              → 一方"包含"另一方，长的一方覆盖（快路径）
 *   - 共同前缀在某处分歧                  → fork（拉取时导入成新 id，永不覆盖）
 *
 * 会话事件从 sessionPersistence 读（内存 API，无需自己解 zstd）；
 * bundle 事件从 readBundle() 读（bundle 是明文 JSONL，不需要解压）。
 */

import { spawn } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'

export const BUNDLE_FORMAT = 'dsh-session-handoff'
export const BUNDLE_VERSION = 1
export const SESSION_FORMAT_VERSION = 4
export const HANDOFF_DIRNAME = '.dsh-handoff'

// ---------------------------------------------------------------------------
// config
// ---------------------------------------------------------------------------

// 与 whale-widget 同款：直接写 ~/.dsh 下的小 JSON 文件，绕开 storages 服务。
function dshHome() {
  // 与 whale-widget 同款：DSH_HOME 宿主已设成 ...\\.dsh，不要再拼一层。
  const home = process.env.DSH_HOME
  if (typeof home === 'string' && home.length > 0) return resolve(home)
  const fallback = process.env.USERPROFILE ?? process.env.HOME
  if (typeof fallback !== 'string' || fallback.length === 0) throw new Error('cannot resolve DSH home')
  return resolve(fallback, '.dsh')
}

/** 配置文件路径：~/.dsh/session-sync.json（DSH_HOME 优先）。 */
export function configPath() {
  return join(dshHome(), 'session-sync.json')
}

export function readConfig() {
  const file = configPath()
  if (!existsSync(file)) return {}
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch (error) {
    return {}
  }
}

export function writeConfig(patch) {
  const next = { ...readConfig(), ...patch }
  mkdirSync(dshHome(), { recursive: true })
  writeFileSync(configPath(), JSON.stringify(next, null, 2) + '\n', 'utf8')
  return next
}

// ---------------------------------------------------------------------------
// bundle I/O（与 lib/index.js 保持一致的最小子集）
// ---------------------------------------------------------------------------

export function physicalHeader(header) {
  return { type: 'session', version: SESSION_FORMAT_VERSION, ...header }
}

export function readBundle(file) {
  if (!existsSync(file)) return null
  const lines = readFileSync(file, 'utf8').split('\n')
  if (lines.length < 2) return null
  let meta
  let header
  try {
    meta = JSON.parse(lines[0])
    header = JSON.parse(lines[1])
  } catch {
    return null
  }
  if (meta?.format !== BUNDLE_FORMAT) return null
  if (header?.type !== 'session' || header?.version !== SESSION_FORMAT_VERSION) return null
  const eventLines = []
  for (let i = 2; i < lines.length; i++) if (lines[i].length > 0) eventLines.push(lines[i])
  const events = []
  for (const line of eventLines) {
    try { events.push(JSON.parse(line)) } catch { return null }
  }
  return { meta, header, events }
}

export function writeBundle(file, header, events, source) {
  mkdirSync(join(file, '..'), { recursive: true })
  const meta = {
    format: BUNDLE_FORMAT,
    formatVersion: BUNDLE_VERSION,
    sessionFormat: SESSION_FORMAT_VERSION,
    exportedAt: new Date().toISOString(),
    source: source ?? { id: header.id, cwd: header.cwd ?? null, agentPreset: header.agentPreset ?? null },
  }
  const lines = [
    JSON.stringify(meta),
    JSON.stringify(physicalHeader(header)),
    ...events.map((event) => JSON.stringify(event)),
  ]
  writeFileSync(file, lines.join('\n') + '\n', 'utf8')
}

// ---------------------------------------------------------------------------
// 本地会话读取（走 sessionPersistence，内存 API，避免手解 zstd 帧）
// ---------------------------------------------------------------------------

export async function readLocalSession(persistence, sessionId) {
  try {
    const handle = await persistence.open(sessionId, 'read')
    try {
      const header = handle.header
      if (!header || header.isSeeded === true) return null
      const { events } = await handle.read(0)
      return { header, events }
    } finally {
      await handle.close()
    }
  } catch {
    return null
  }
}

/** 从事件流里取会话标题（宿主用 session/title 事件保存，取最后一个）。 */
export function sessionTitle(events) {
  if (!Array.isArray(events)) return null
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    if (event?.type === 'session/title' && typeof event.data?.title === 'string' && event.data.title.length > 0) {
      return event.data.title
    }
  }
  return null
}

/** 插件根目录（本文件在 <root>/lib/ 下）。 */
export function pluginRootDir() {
  return join(dirname(fileURLToPath(import.meta.url)), '..')
}

/** 插件自身版本号（读插件 package.json）。 */
export function pluginVersion(pluginRoot) {
  try {
    const pkg = JSON.parse(readFileSync(join(pluginRoot, 'package.json'), 'utf8'))
    return typeof pkg.version === 'string' ? pkg.version : null
  } catch {
    return null
  }
}

/**
 * 读取本地会话，并区分三种结果：
 *   { record } 成功；{ missing: true } 确实不存在；{ error } 存在但读不了（被占用/损坏等）。
 * readLocalSession 一律返回 null 会把"读不了"误判成"本地没有"，从而走 import→create→already exists。
 */
export async function probeLocalSession(persistence, sessionId) {
  try {
    const handle = await persistence.open(sessionId, 'read')
    try {
      const header = handle.header
      if (!header || header.isSeeded === true) return { missing: true }
      const { events } = await handle.read(0)
      return { record: { header, events } }
    } finally {
      try { await handle.close() } catch {}
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/not found|NotFound|ENOENT|no such session/i.test(message)) return { missing: true }
    return { error: message }
  }
}

export async function listWorkspaceSessions(persistence, workspaceRegistry, cwd) {
  let ids = null
  let entity
  if (workspaceRegistry && typeof workspaceRegistry.resolveByPath === 'function') {
    entity = await workspaceRegistry.resolveByPath(cwd)
    if (entity !== undefined) ids = Array.isArray(entity.sessionIds) ? entity.sessionIds : []
  }
  if (ids === null) {
    // registry 不可用（测试环境 / 极早期宿主）：退化为按 header.cwd 过滤所有已存会话。
    const all = await persistence.list()
    ids = []
    for (const entry of all) {
      const header = entry?.header ?? entry
      if (header && typeof header.id === 'string' && header.cwd === cwd) ids.push(header.id)
    }
  }
  const sessions = []
  for (const id of ids) {
    const record = await readLocalSession(persistence, id)
    if (record !== null) sessions.push({ id, ...record })
  }
  return { entity, sessions }
}

// ---------------------------------------------------------------------------
// diff：本地事件 vs 远端 bundle 事件
// ---------------------------------------------------------------------------

function eventKey(event) {
  // 比较事件内容时忽略 seq 和 time：
  //   - seq 永远是本地重排的；
  //   - time 在"追加到活会话"等路径上会被宿主重新写成当前时间。
  // 事件顺序由数组下标决定，因此忽略这两个字段不会丢语义，却避免导入/追加后被误判为分叉。
  if (event === null || typeof event !== 'object') return JSON.stringify(event)
  const { seq: _seq, time: _time, ...rest } = event
  return JSON.stringify(rest)
}

/** 事件内容指纹（忽略 seq）：用于判断两个 bundle 是否内容完全相同。 */
export function eventsFingerprint(events) {
  const keys = stripInternalMarkers(events ?? []).map((event) => eventKey(event))
  return createHash('sha1').update(keys.join('\u001f')).digest('hex')
}

/** 宿主内部标记事件（如 session/end-seed：标记当前代日志结束）不代表用户对话内容，
 *  导出时会追加，且本地/远端可能各自带一个，比对时应忽略，否则产生幽灵差异。 */
function isInternalMarker(event) {
  const t = event?.type
  return t === 'session/end-seed' || t === 'session/start-seed'
}
function stripInternalMarkers(events) {
  return events.filter((event) => !isInternalMarker(event))
}

export function diffEvents(localEvents, remoteEvents) {
  const localFiltered = stripInternalMarkers(localEvents)
  const remoteFiltered = stripInternalMarkers(remoteEvents)
  const n = Math.min(localFiltered.length, remoteFiltered.length)
  for (let i = 0; i < n; i++) {
    if (eventKey(localFiltered[i]) !== eventKey(remoteFiltered[i])) {
      return { relation: 'fork', firstDivergence: i }
    }
  }
  if (localFiltered.length === remoteFiltered.length) return { relation: 'same', common: n }
  if (localFiltered.length > remoteFiltered.length) return { relation: 'local-ahead', common: n }
  return { relation: 'remote-ahead', common: n }
}

// ---------------------------------------------------------------------------
// push：本地 → bundle → git → 远端
// ---------------------------------------------------------------------------

export function handoffDir(cwd) {
  return join(cwd, HANDOFF_DIRNAME)
}

export function listRemoteBundles(cwd) {
  const dir = handoffDir(cwd)
  if (!existsSync(dir)) return []
  const out = []
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.handoff.jsonl')) continue
    const file = join(dir, name)
    if (!statSync(file).isFile()) continue
    const bundle = readBundle(file)
    if (bundle === null) continue
    out.push({ file, name, id: bundle.header.id, bundle })
  }
  return out
}

// ---------------------------------------------------------------------------
// 删除传播：墓碑（tombstone）
//
// 本地删除/归档一个会话后，需要把远端的 bundle 也删掉，否则云端只增不减；
// 同时必须留下墓碑，否则另一台机器会把它当成"本地新增"再推回来。
// 墓碑提交在仓库里随 git 同步，所有机器都能看到。
// ---------------------------------------------------------------------------

export function tombstoneDir(cwd) {
  return join(handoffDir(cwd), 'deleted')
}

/** 已删除会话 id 集合（墓碑）。 */
export function listTombstones(cwd) {
  const dir = tombstoneDir(cwd)
  const out = new Set()
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json')) continue
    const id = name.slice(0, -5)
    if (id.startsWith('session-')) out.add(id)
  }
  return out
}

export function writeTombstone(cwd, id, meta) {
  const dir = tombstoneDir(cwd)
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, id + '.json'), JSON.stringify({
    id,
    deletedAt: new Date().toISOString(),
    ...meta ?? {},
  }, null, 2) + '\n', 'utf8')
}

export function removeTombstone(cwd, id) {
  const file = join(tombstoneDir(cwd), id + '.json')
  if (existsSync(file)) rmSync(file, { force: true })
}

// 跨次运行的本地会话快照：用来识别"曾在本地、现在没了"的删除。
function statePath() {
  return join(dshHome(), 'session-sync-state.json')
}

export function readSyncState() {
  try {
    return JSON.parse(readFileSync(statePath(), 'utf8'))
  } catch {
    return {}
  }
}

function writeSyncState(state) {
  try {
    mkdirSync(dirname(statePath()), { recursive: true })
    writeFileSync(statePath(), JSON.stringify(state, null, 2) + '\n', 'utf8')
  } catch {}
}

function readCwdState(cwd) {
  const all = readSyncState()
  const entry = all[cwd]
  return entry && typeof entry === 'object' ? entry : { knownLocalIds: [], pendingDeletions: [] }
}

function writeCwdState(cwd, patch) {
  const all = readSyncState()
  all[cwd] = { ...readCwdState(cwd), ...patch, updatedAt: Date.now() }
  writeSyncState(all)
}

// ---------------------------------------------------------------------------
// 待自动更新队列：打开中的会话无法安全写入，记录到状态文件，
// 下次 DSH 启动（会话都未打开）时自动完成更新，用户无需手动重启后再点拉取。
// ---------------------------------------------------------------------------

export function queuePullUpdates(cwd, ids) {
  if (!Array.isArray(ids) || ids.length === 0) return
  const all = readSyncState()
  const queue = Array.isArray(all.pendingPullUpdates) ? all.pendingPullUpdates : []
  const filtered = queue.filter((row) => !(row && row.cwd === cwd))
  const merged = new Set()
  for (const row of queue) {
    if (row && row.cwd === cwd && Array.isArray(row.ids)) for (const id of row.ids) merged.add(id)
  }
  for (const id of ids) merged.add(id)
  filtered.push({ cwd, ids: [...merged], at: Date.now() })
  all.pendingPullUpdates = filtered
  writeSyncState(all)
}

export function listPullUpdates() {
  const all = readSyncState()
  return Array.isArray(all.pendingPullUpdates) ? all.pendingPullUpdates.filter((row) => row && typeof row.cwd === 'string' && Array.isArray(row.ids)) : []
}

export function clearPullUpdates(cwd) {
  const all = readSyncState()
  const queue = Array.isArray(all.pendingPullUpdates) ? all.pendingPullUpdates : []
  all.pendingPullUpdates = queue.filter((row) => !(row && row.cwd === cwd))
  writeSyncState(all)
}

/** 是否是一条有真实对话内容的会话（空会话只有权限/沙箱等样板事件）。 */
export function hasConversation(events) {
  if (!Array.isArray(events)) return false
  return events.some((event) => {
    const t = event?.type
    return t === 'user/message' || t === 'assistant/message' || t === 'developer/message'
  })
}

/**
 * 计算"本地已删除、但远端还有 bundle"的会话。
 *
 * 判定来源（任一）：
 *   1. 宿主把该会话归档了（DSH UI 删除会话 = 归档，文件仍在磁盘）；
 *   2. 上次见过它在本地，这次本地已不存在（真删了文件）。
 * 已 push 过删除的会留在 pendingDeletions 里直到远端 bundle 真的消失。
 */
/**
 * 本机删除（归档）：把会话从 DSH 侧边栏隐藏。
 * 用于"云端已删除 · 本机仍有"的情况——用户接受云端删除，也把本机这份藏起来。
 * stopActivity: true 允许在会话仍有活动时归档（宿主会顺带停止其工作）。
 */
export async function archiveLocalSessions(workspaceRegistry, ids) {
  const archived = []
  const errors = []
  if (!workspaceRegistry || typeof workspaceRegistry.archiveSession !== 'function') {
    return { archived, errors: [{ id: null, error: 'workspace registry does not support archiving' }] }
  }
  for (const id of ids) {
    if (typeof id !== 'string' || !id.startsWith('session-')) continue
    try {
      await workspaceRegistry.archiveSession(id, { stopActivity: true })
      archived.push(id)
    } catch (error) {
      errors.push({ id, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { archived, errors }
}

export async function planDeletions(workspaceRegistry, cwd) {
  const remote = listRemoteBundles(cwd)
  const remoteIds = new Set(remote.map((row) => row.id))
  const tombstones = listTombstones(cwd)
  let currentIds = new Set()
  let archived = new Set()
  if (workspaceRegistry && typeof workspaceRegistry.resolveByPath === 'function') {
    try {
      const entity = await workspaceRegistry.resolveByPath(cwd)
      if (entity !== undefined && Array.isArray(entity.sessionIds)) currentIds = new Set(entity.sessionIds)
    } catch {}
    try {
      const list = workspaceRegistry.archivedSessionIds
      if (list && typeof list[Symbol.iterator] === 'function') archived = new Set(Array.from(list))
    } catch {}
  }
  const state = readCwdState(cwd)
  const known = new Set(Array.isArray(state.knownLocalIds) ? state.knownLocalIds : [])
  const pending = new Set(Array.isArray(state.pendingDeletions) ? state.pendingDeletions : [])

  for (const id of remoteIds) {
    if (tombstones.has(id)) continue
    const archivedNow = archived.has(id)
    const vanished = known.has(id) && !currentIds.has(id)
    if (archivedNow || vanished) pending.add(id)
  }
  // 远端已经没有 bundle 的，不再需要删除
  for (const id of [...pending]) if (!remoteIds.has(id)) pending.delete(id)
  // 用户恢复了会话（取消归档 / 重新出现在工作区），撤销待删除
  for (const id of [...pending]) if (currentIds.has(id) && !archived.has(id)) pending.delete(id)

  writeCwdState(cwd, {
    knownLocalIds: [...currentIds],
    pendingDeletions: [...pending],
  })

  const out = []
  for (const id of pending) {
    const row = remote.find((r) => r.id === id)
    out.push({
      id,
      title: row ? sessionTitle(row.bundle.events) : null,
      events: row ? row.bundle.events.length : 0,
      archived: archived.has(id),
      remoteOnly: false,
    })
  }
  // 远端有、本机从来没有过的会话：可能是别台机器推上来后又在本地删掉的。
  // 不自动勾选（避免误删），但列出来让用户手动清理。
  for (const id of remoteIds) {
    if (tombstones.has(id) || pending.has(id)) continue
    if (currentIds.has(id) || known.has(id)) continue
    if (archived.has(id)) continue
    const row = remote.find((r) => r.id === id)
    out.push({
      id,
      title: row ? sessionTitle(row.bundle.events) : null,
      events: row ? row.bundle.events.length : 0,
      archived: false,
      remoteOnly: true,
    })
  }
  return out
}

/**
 * 执行删除：移除 bundle 文件 + 写墓碑 + 清理待删除记录。
 * git add/commit/push 由调用方完成（和推送共用一次提交）。
 */
export function applyDeletions(cwd, ids) {
  const removed = []
  const dir = handoffDir(cwd)
  const state = readCwdState(cwd)
  const pending = new Set(Array.isArray(state.pendingDeletions) ? state.pendingDeletions : [])
  for (const id of ids) {
    if (typeof id !== 'string' || !id.startsWith('session-')) continue
    const file = join(dir, id + '.handoff.jsonl')
    let title = null
    let events = 0
    if (existsSync(file)) {
      try {
        const bundle = readBundle(file)
        if (bundle !== null) { title = sessionTitle(bundle.events); events = bundle.events.length }
      } catch {}
      rmSync(file, { force: true })
      removed.push(id)
    }
    writeTombstone(cwd, id, { title, events })
    pending.delete(id)
  }
  writeCwdState(cwd, { pendingDeletions: [...pending] })
  return { removed }
}

export async function planPush(persistence, cwd, workspaceRegistry) {
  const { sessions } = await listWorkspaceSessionsCached(persistence, cwd)
  // 宿主 UI 删除会话 = 归档。归档的会话不该再被推送（否则删了又回来）。
  let archived = new Set()
  if (workspaceRegistry) {
    try {
      const list = workspaceRegistry.archivedSessionIds
      if (list && typeof list[Symbol.iterator] === 'function') archived = new Set(Array.from(list))
    } catch {}
  }
  const remote = new Map(listRemoteBundles(cwd).map((row) => [row.id, row]))
  const tombstones = listTombstones(cwd)
  const plan = { cwd, write: [], skip: [], forked: [], empty: [], missing: 0, remoteDeleted: [], restorable: [], stats: { total: 0, active: 0, archived: 0, deleted: 0, empty: 0 } }
  // 只同步"工作区成员"：磁盘上存在但没挂到工作区的会话不推送（否则云端只增不减）。
  let members = null
  if (workspaceRegistry && typeof workspaceRegistry.resolveByPath === 'function') {
    try {
      const entity = await workspaceRegistry.resolveByPath(cwd)
      if (entity !== undefined && Array.isArray(entity.sessionIds)) members = new Set(entity.sessionIds)
    } catch {}
  }
  const scoped = members === null ? sessions : sessions.filter((s) => members.has(s.id))
  plan.stats.total = scoped.length
  for (const session of scoped) {
    // 已被删除（墓碑）的会话不再推送，否则另一台机器会把删掉的会话推回来。
    if (tombstones.has(session.id)) {
      plan.stats.deleted++
      plan.remoteDeleted.push({ id: session.id, events: session.events.length, title: sessionTitle(session.events) })
      // 云端已删、但本机仍活跃且有内容：允许用户勾选“恢复”，把云端副本重新推上去。
      if (!archived.has(session.id) && hasConversation(session.events)) {
        plan.restorable.push({ id: session.id, events: session.events.length, title: sessionTitle(session.events) })
      }
      plan.skip.push({ id: session.id, reason: 'deleted', events: session.events.length })
      continue
    }
    // 已归档（宿主 UI 里删除）的会话不推送。
    if (archived.has(session.id)) {
      plan.stats.archived++
      plan.skip.push({ id: session.id, reason: 'archived', events: session.events.length })
      continue
    }
    // 空会话（只有权限/沙箱样板事件，没有任何对话）不推送，避免云端堆垃圾。
    if (!hasConversation(session.events)) {
      plan.stats.empty++
      plan.empty.push({ id: session.id, events: session.events.length, title: sessionTitle(session.events), hasRemote: remote.has(session.id) })
      continue
    }
    const title = sessionTitle(session.events)
    const existing = remote.get(session.id)
    if (existing === undefined) {
      plan.write.push({ id: session.id, reason: 'new', events: session.events.length, title })
      continue
    }
    const verdict = diffEvents(session.events, existing.bundle.events)
    if (verdict.relation === 'same' || verdict.relation === 'remote-ahead') {
      plan.skip.push({ id: session.id, reason: verdict.relation, events: session.events.length })
      continue
    }
    if (verdict.relation === 'local-ahead') {
      plan.write.push({
        id: session.id,
        reason: 'local-ahead',
        events: session.events.length,
        newEvents: Math.max(0, session.events.length - verdict.common),
        common: verdict.common,
        title,
      })
      continue
    }
    // fork：本地版本照常推（保留本机真相），同时生成 fork bundle 供另一台机器拉取时导入成新会话
    plan.forked.push({ id: session.id, firstDivergence: verdict.firstDivergence, localEvents: session.events.length, remoteEvents: existing.bundle.events.length })
    plan.write.push({ id: session.id, reason: 'fork', events: session.events.length, title })
  }
  // 本地会话只统计“活跃且有对话内容”的会话，空会话不算（DSH 界面也不显示它）。
  plan.stats.active = plan.stats.total - plan.stats.archived - plan.stats.deleted - plan.stats.empty
  // 疑似重复：同一工作区里标题相同的多个活跃会话（多为历史 bug 或重复导入留下的副本）。
  const titleCount = new Map()
  for (const session of scoped) {
    if (tombstones.has(session.id) || archived.has(session.id)) continue
    if (!hasConversation(session.events)) continue
    const t = sessionTitle(session.events)
    if (t) titleCount.set(t, (titleCount.get(t) ?? 0) + 1)
  }
  for (const step of plan.write) {
    if (step.title && (titleCount.get(step.title) ?? 0) > 1) step.duplicate = true
  }
  plan.missing = sessions.length
  return plan
}

// 进程内缓存，避免 plan + apply 阶段重复解压所有会话。
const sessionCache = new Map()
async function listWorkspaceSessionsCached(persistence, cwd) {
  const hit = sessionCache.get(cwd)
  if (hit) return hit
  const fresh = await listWorkspaceSessions(persistence, undefined, cwd)
  // 只缓存确定有内容的快照：空结果可能是宿主刚启动、projection 未就绪，
  // 缓存它会让同进程后续 push/pull 永远看不到会话。
  if (fresh.sessions.length > 0) sessionCache.set(cwd, fresh)
  return fresh
}
export function clearSessionCache() { sessionCache.clear() }

export async function applyPush(persistence, cwd, plan) {
  const { sessions } = await listWorkspaceSessionsCached(persistence, cwd)
  const byId = new Map(sessions.map((s) => [s.id, s]))
  const dir = handoffDir(cwd)
  mkdirSync(dir, { recursive: true })
  const written = []
  const forkBundles = []
  for (const step of plan.write) {
    const session = byId.get(step.id)
    if (session === undefined) continue
    const file = join(dir, session.id + '.handoff.jsonl')
    writeBundle(file, session.header, session.events)
    written.push({ id: session.id, events: session.events.length })
    // 不再生成 fork 副本 bundle：它的内容和主 bundle 完全相同，推上去只会让云端多一份重复。
    // 分叉的语义改由"拉取侧"承担：另一端 pull 时会把远端版本导入成新 id，本地版本保留。
  }
  clearSessionCache()
  return { written, forkBundles }
}

// ---------------------------------------------------------------------------
// pull：bundle → 本地会话 → attach
// ---------------------------------------------------------------------------

export async function planPull(persistence, workspaceRegistry, cwd, options = {}) {
  const bundles = listRemoteBundles(cwd)
  const tombstones = listTombstones(cwd)
  const plan = { cwd, import: [], overwrite: [], skip: [], fork: [], problems: [] }
  const problems = plan.problems
  const plannedContent = new Set() // 本次拉取计划里已包含的内容，避免同内容多 bundle 变成多份副本
  for (const row of bundles) {
    // 已删除的会话不再拉回来（否则删不掉）。
    if (tombstones.has(row.id)) {
      plan.skip.push({ id: row.id, reason: 'deleted', events: row.bundle.events.length })
      continue
    }
    // 正在 DSH 中打开的会话：直接读宿主内存里的活会话快照（读文件可能被占用）。
    let local = null
    let liveSnapshot = null
    const liveSession = liveSessionOf(options.live, row.id)
    if (liveSession !== null) {
      try {
        const events = liveSession.snapshotEvents ? Array.from(liveSession.snapshotEvents()) : []
        local = { header: liveSession.header, events }
        liveSnapshot = { events }
      } catch { local = null }
    }
    if (local === null) {
      const probe = await probeLocalSession(persistence, row.id)
      if (probe.error !== undefined) {
        // 会话存在但读不了、也没有活会话可用。不能当成"本地没有"去 import。
        plan.skip.push({ id: row.id, reason: 'unreadable', events: row.bundle.events.length, error: probe.error })
        problems.push({ id: row.id, error: probe.error, reason: 'unreadable' })
        continue
      }
      local = probe.record ?? null
    }
    if (local === null) {
      const fp = eventsFingerprint(row.bundle.events)
      if (plannedContent.has(fp)) {
        plan.skip.push({ id: row.id, reason: 'duplicate-content', events: row.bundle.events.length })
        continue
      }
      plannedContent.add(fp)
      plan.import.push({ id: row.id, events: row.bundle.events.length, file: row.file, title: sessionTitle(row.bundle.events) })
      continue
    }
    const verdict = diffEvents(local.events, row.bundle.events)
    // 会话正在 DSH 中打开：只读判断，不写入（历史事件写进活会话会被当成实时事件重放）。
    if (liveSnapshot !== null && verdict.relation !== 'same' && verdict.relation !== 'local-ahead') {
      const error = '会话正在 DSH 中打开，写入会重放历史事件（执行工具调用/重试）。请完全退出并重启 DSH 后再拉取。'
      plan.skip.push({ id: row.id, reason: 'open-session', events: row.bundle.events.length, error })
      problems.push({ id: row.id, error, reason: 'open-session' })
      continue
    }
    if (verdict.relation === 'same' || verdict.relation === 'local-ahead') {
      plan.skip.push({ id: row.id, reason: verdict.relation, events: row.bundle.events.length })
      continue
    }
    if (verdict.relation === 'remote-ahead') {
      plan.overwrite.push({ id: row.id, events: row.bundle.events.length, localEvents: local.events.length, common: verdict.common, file: row.file, title: sessionTitle(row.bundle.events) })
      continue
    }
    // 去重：本机已有相同内容，或本次计划里已包含相同内容（fork 副本与原 bundle 内容常一致）→ 跳过。
    const fp = eventsFingerprint(row.bundle.events)
    const { sessions: allLocal } = await listWorkspaceSessionsCached(persistence, cwd)
    const identicalLocal = allLocal.some((other) => other.id !== row.id && diffEvents(other.events, row.bundle.events).relation === 'same')
    if (plannedContent.has(fp) || identicalLocal) {
      plan.skip.push({ id: row.id, reason: 'duplicate-content', events: row.bundle.events.length })
      continue
    }
    plannedContent.add(fp)
    plan.fork.push({ id: row.id, firstDivergence: verdict.firstDivergence, localEvents: local.events.length, remoteEvents: row.bundle.events.length, file: row.file, title: sessionTitle(row.bundle.events) })
  }
  return plan
}

export async function applyPull(persistence, workspaceRegistry, plan, options = {}) {
  const imported = []
  const forked = []
  const overwritten = []
  for (const step of plan.import) {
    let result
    try {
      result = await importBundleAs(persistence, workspaceRegistry, step.file, step.id, plan.cwd)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/already exists/i.test(message)) {
        // 宿主仍认为该会话存在（plan 阶段读不到、创建时又冲突）：改为原地追加/更新。
        result = await replaceLocalSession(persistence, workspaceRegistry, step.id, step.file, plan.cwd, options.live)
      } else {
        throw error
      }
    }
    imported.push(result)
  }
  for (const step of plan.overwrite) {
    // 快路径：本地是远端的前缀 → 删掉本地文件，用同一个 id 重建，保持工作区不变。
    await replaceLocalSession(persistence, workspaceRegistry, step.id, step.file, plan.cwd, options.live)
    overwritten.push({ id: step.id, events: step.events, previous: step.localEvents })
  }
  for (const step of plan.fork) {
    // 真分叉：远端版本导入成新 id，本地不动。
    const result = await importBundleAs(persistence, workspaceRegistry, step.file, 'session-' + randomUUID(), plan.cwd)
    forked.push({ sourceId: step.id, ...result })
  }
  clearSessionCache()
  return { imported, overwritten, forked }
}

/** 导入换了新 id 时，把事件里的 delivery marker sessionId 一并重写，否则宿主校验报
 *  "delivery marker names the wrong Session"。只有带 data.sessionId 的事件需要改。 */
function remapSessionId(events, newId) {
  return events.map((event) => {
    if (event && typeof event === 'object' && event.data && typeof event.data === 'object'
      && 'sessionId' in event.data) {
      return { ...event, data: { ...event.data, sessionId: newId } }
    }
    return event
  })
}

async function importBundleAs(persistence, workspaceRegistry, file, newId, cwd) {
  const bundle = readBundle(file)
  if (bundle === null) throw new Error('unreadable bundle: ' + file)
  const header = { ...bundle.header, id: newId, cwd }
  delete header.type
  const handle = await persistence.create(header)
  try {
    if (bundle.events.length > 0) await handle.append(remapSessionId(bundle.events, newId))
    await handle.flush()
  } finally {
    await handle.close()
  }
  let workspace
  let workspaceError
  try {
    let entity = await workspaceRegistry.resolveByPath(cwd)
    if (entity === undefined) entity = await workspaceRegistry.create(cwd)
    await entity.attachSession(newId)
    workspace = entity.path
  } catch (error) {
    workspaceError = error instanceof Error ? error.message : String(error)
  }
  return { sessionId: newId, sourceId: bundle.header.id, events: bundle.events.length, workspace, workspaceError }
}

/**
 * 计算"远端比本地多出来的尾部事件"。
 *
 * 关键：必须按 **seq** 对齐，不能用"过滤内部标记后的索引"切片。
 * 本地日志常以 session/end-seed 结尾（分代标记），过滤后索引会少 1，
 * 导致追加起点 seq 比宿主期望少 1 → "append seq mismatch: expected N, got N-1"。
 */
export function tailOfRemote(localEvents, remoteEvents) {
  const verdict = diffEvents(localEvents, remoteEvents)
  const lastLocalSeq = localEvents.length > 0 && typeof localEvents[localEvents.length - 1]?.seq === 'number'
    ? localEvents[localEvents.length - 1].seq
    : -1
  const startSeq = lastLocalSeq + 1
  const tail = remoteEvents.filter((event) => typeof event?.seq === 'number' && event.seq >= startSeq)
  const contiguous = tail.every((event, index) => event.seq === startSeq + index)
  return { verdict, tail: contiguous ? tail : [], misaligned: !contiguous, startSeq }
}

/** 安全取一个活会话对象（插件上下文失效时返回 null）。 */
function liveSessionOf(live, sessionId) {
  if (!live || typeof live.get !== 'function') return null
  try { return live.get(sessionId) ?? null } catch { return null }
}

/**
 * 历史事件绝对不能 append 到"活会话"：宿主会把 assistant/attempt、llm/retry、tool/call
 * 等协议事件当成实时事件处理，重放工具调用并触发重试风暴，污染会话且可能产生副作用。
 * 所以对打开中的会话，只做只读快照用于判断，绝不写入。
 */
async function replaceLocalSession(persistence, workspaceRegistry, sessionId, file, cwd, live) {
  const bundle = readBundle(file)
  if (bundle === null) throw new Error('unreadable bundle: ' + file)

  // ① 会话正在 DSH 里打开：只读判断，拒绝写入。
  const liveSession = liveSessionOf(live, sessionId)
  if (liveSession !== null) {
    let currentEvents = []
    try { currentEvents = liveSession.snapshotEvents ? Array.from(liveSession.snapshotEvents()) : [] } catch {}
    const { verdict } = tailOfRemote(currentEvents, bundle.events)
    if (verdict.relation === 'same') return { sessionId, events: bundle.events.length, unchanged: true }
    throw new Error('session ' + sessionId + ' is open in DSH; writing into a live session would replay its history (tool calls/retries). '
      + 'Fully quit and restart DSH, then pull again.')
  }

  // ② 未打开：用写句柄原地追加（写句柄也能读，避免"读被占用但写得了"的状态不一致）。
  let handle = null
  try {
    handle = await persistence.open(sessionId, 'write')
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (!/not found|NotFound|ENOENT|no such session/i.test(message)) {
      throw new Error('cannot update session ' + sessionId + ': ' + message)
    }
    handle = null
  }

  if (handle === null) {
    const header = { ...bundle.header, id: sessionId, cwd }
    delete header.type
    let created
    try {
      created = await persistence.create(header)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/already exists/i.test(message)) {
        throw new Error('cannot update session ' + sessionId + ': the host still considers it existing but it cannot be opened. Restart DSH and pull again.')
      }
      throw error
    }
    try {
      if (bundle.events.length > 0) await created.append(remapSessionId(bundle.events, sessionId))
      await created.flush()
    } finally {
      try { await created.close() } catch {}
    }
    await attachIfNeeded(workspaceRegistry, cwd, sessionId)
    return { sessionId, events: bundle.events.length, created: true }
  }

  try {
    const { events: current } = await handle.read(0)
    const { verdict, tail, misaligned, startSeq } = tailOfRemote(current, bundle.events)
    if (verdict.relation === 'same') return { sessionId, events: bundle.events.length, unchanged: true }
    if (verdict.relation !== 'remote-ahead') {
      throw new Error('refusing to overwrite session ' + sessionId + ': local is not behind remote (' + verdict.relation + ')')
    }
    if (tail.length === 0) return { sessionId, events: bundle.events.length, unchanged: true }
    if (misaligned) {
      throw new Error('cannot append update to ' + sessionId + ': remote events are not seq-aligned at ' + startSeq
        + '. Close the session, restart DSH, then pull again (it will be re-imported cleanly).')
    }
    await handle.append(remapSessionId(tail, sessionId))
    await handle.flush()
    await attachIfNeeded(workspaceRegistry, cwd, sessionId)
    return { sessionId, events: bundle.events.length, appended: tail.length }
  } finally {
    try { await handle.close() } catch {}
  }
}

/** 确保会话挂在工作区（不存在才 attach）。 */
async function attachIfNeeded(workspaceRegistry, cwd, sessionId) {
  try {
    let entity = await workspaceRegistry.resolveByPath(cwd)
    if (entity === undefined) entity = await workspaceRegistry.create(cwd)
    if (!entity.sessionIds.includes(sessionId)) await entity.attachSession(sessionId)
  } catch {}
}

// ---------------------------------------------------------------------------
// git 操作（在工作区目录里执行；不依赖全局 git 配置）
// ---------------------------------------------------------------------------

export function git(args, cwd, timeoutMs = 120000) {
  return new Promise((resolvePromise) => {
    const child = spawn('git', args, { cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    let timer = null
    const finish = (code, error) => {
      if (timer !== null) clearTimeout(timer)
      resolvePromise({ code, stdout: stdout.trim(), stderr: stderr.trim(), error })
    }
    timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      finish(-1, 'git timed out after ' + timeoutMs + 'ms: git ' + args.join(' '))
    }, timeoutMs)
    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (error) => finish(-1, String(error?.message ?? error)))
    child.on('close', (code) => finish(code ?? -1))
  })
}

/** 快进拉取：优先用配置的 upstream；没有 upstream（或分支名不匹配）时回退到 origin <当前分支>。 */
export async function gitPullFf(cwd, timeoutMs = 120000) {
  let result = await git(['pull', '--ff-only'], cwd, timeoutMs)
  if (result.code === 0) return result
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd, 10000)
  const name = branch.code === 0 ? branch.stdout : ''
  if (name.length > 0 && name !== 'HEAD') {
    const retry = await git(['pull', '--ff-only', 'origin', name], cwd, timeoutMs)
    if (retry.code === 0) return retry
    result = retry
  }
  return result
}

export async function gitAvailable() {
  const result = await git(['--version'], process.cwd(), 5000)
  return result.code === 0 ? { ok: true, version: result.stdout } : { ok: false, error: result.error ?? result.stderr }
}

export async function gitRepoStatus(cwd) {
  if (!existsSync(join(cwd, '.git'))) return { repo: false }
  const head = await git(['rev-parse', '--short', 'HEAD'], cwd, 10000)
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd, 10000)
  const remote = await git(['remote', 'get-url', 'origin'], cwd, 10000)
  const dirty = await git(['status', '--porcelain', HANDOFF_DIRNAME], cwd, 10000)
  // HEAD 的时间/作者/说明：用来区分最后一次同步是哪台机器、什么时候做的。
  const headMeta = await git(['log', '-1', '--format=%at%x09%an%x09%s'], cwd, 10000)
  const metaParts = headMeta.code === 0 && headMeta.stdout.length > 0 ? headMeta.stdout.split('\t') : []
  return {
    repo: true,
    head: head.code === 0 ? head.stdout : null,
    branch: branch.code === 0 ? branch.stdout : null,
    remote: remote.code === 0 ? remote.stdout : null,
    handoffDirty: dirty.code === 0 ? dirty.stdout.length > 0 : null,
    headTime: metaParts[0] ? Number(metaParts[0]) * 1000 : null,
    headAuthor: metaParts[1] ?? null,
    headSubject: metaParts[2] ?? null,
  }
}

// ---------------------------------------------------------------------------
// 状态汇总（悬浮窗首屏用）
// ---------------------------------------------------------------------------

export async function syncStatus(persistence, workspaceRegistry, cwd, options = {}) {
  // 面板要反映当前真实状态：本地会话可能被删除/新增，清掉进程内缓存再统计。
  clearSessionCache()
  const [push, pull, repo, deletions] = await Promise.all([
    planPush(persistence, cwd, workspaceRegistry),
    planPull(persistence, workspaceRegistry, cwd, options),
    gitRepoStatus(cwd),
    planDeletions(workspaceRegistry, cwd),
  ])
  return {
    cwd,
    remote: readConfig().remote ?? null,
    localSessions: push.stats?.active ?? push.missing,
    localBreakdown: push.stats ?? null,
    remoteDeleted: push.remoteDeleted ?? [],
    restorable: push.restorable ?? [],
    remoteBundles: listRemoteBundles(cwd).length,
    toPush: push.write.length,
    toPull: pull.import.length + pull.overwrite.length + pull.fork.length,
    toDelete: deletions.length,
    push: { write: push.write, skip: push.skip, forked: push.forked, empty: push.empty },
    pull: { import: pull.import, overwrite: pull.overwrite, skip: pull.skip, fork: pull.fork, problems: pull.problems ?? [] },
    deletions,
    tombstones: listTombstones(cwd).size,
    repo,
    version: pluginVersion(pluginRootDir()),
    pendingUpdates: listPullUpdates().reduce((n, row) => n + row.ids.length, 0),
    configPath: configPath(),
  }
}