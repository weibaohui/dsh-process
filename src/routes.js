'use strict'

/**
 * dsh-process — HTTP + SSE 路由（host 侧）。前缀 /dsh-process。
 *
 * GET  /state                 列表快照 {revision, roots, processes[]}
 * GET  /item?id=              单条 {meta, yaml, parsed, diagnostics, hash}
 * POST /validate {yaml}       {errors[], warnings[], meta}
 * POST /save {mode,...}       create / update(baseHash 乐观锁) / copy → 200 | 400 invalid | 409 conflict/exists | 403 readonly
 * POST /rename {id,newName}  改显示名 process.display_name（文件名 / id 不变）
 * POST /delete {id}           移入 .trash
 * POST /import {files,overwrite}
 * GET  /export?id= | ?all=1 | ?source=user   单 yaml / zip
 * GET  /skeleton?name=        新建空白骨架 yaml
 * GET|POST /settings          根目录与开关
 * GET  /models                模型下拉目录 {default, providers[]}（llm 服务缺席降级空）
 * GET  /skills                dsh 技能目录 {skills[]}（skills 服务缺席降级空）
 * GET  /events                SSE：hello{revision} / change{revision} / 25s 心跳
 * POST /ai-generate {prompt}  → {jobId}（kit 宿主执行器；服务缺席 503）
 * GET  /jobs?id=              {status, output, code, sessionId}
 * GET  /runs                  运行列表 {revision, runs[]}
 * GET  /run?id=               运行详情（含完整 trail）
 * GET  /run-file?run=&path=   产物预览 {file: {content, binary, truncated, size, additions, deletions, diff}}
 */

const { StoreError, safeName } = require('./store.js')
const { runSummary } = require('./runs.js')
const { readArtifactText } = require('./artifacts.js')
const { skeletonYaml } = require('./validate.js')
const { buildZip } = require('./zip.js')
const { randomUUID } = require('node:crypto')

// 共享事件推送枢纽（@weibaohui/dsh-plugin-kit ≥0.4）：库缺席（未安装）时为
// undefined，广播回退自有 SSE 通道——独立安装不受影响。
let ensureHostHub
try { ({ ensureHostHub } = require('@weibaohui/dsh-plugin-kit')) } catch { /* 库缺席 */ }

const PREFIX = '/dsh-process'
const MAX_BODY_BYTES = 4 * 1024 * 1024
const SSE_HEARTBEAT_MS = 25_000

const STATUS_BY_CODE = {
  invalid: 400, invalid_input: 400, invalid_name: 400, invalid_path: 400, invalid_id: 400,
  not_found: 404, conflict: 409, exists: 409, readonly: 403, unavailable: 503,
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(payload))
}

function sendError(res, error) {
  const code = error && error.code && STATUS_BY_CODE[error.code] ? error.code : (error instanceof StoreError ? error.code : 'internal')
  const status = STATUS_BY_CODE[code] || 500
  const body = { error: String(error && error.message || error), code }
  if (error && error.diagnostics) body.diagnostics = error.diagnostics
  if (error && error.currentHash) body.currentHash = error.currentHash
  sendJson(res, status, body)
}

// ── DSH 0.3 宿主鉴权契约 ─────────────────────────────────────────────────
// 0.3.x 移除了 connection.requestRejection：webServer 按路由 auth:'required'
// 在进入 handler 前完成 Host/Origin + 凭据准入，并把准入的 Peer 作为末尾参数
// 传入。旧宿主（<= 0.2.2）只传 (req, res)，继续用 requestRejection 兜底。
// 任何拒绝都返回非空 JSON；访问/调用抛错一律 fail-closed 403。

function normalizeAuthStatus(status) {
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599 ? status : 403
}

function authErrorMessage(status) {
  if (status === 401) return 'unauthorized: connection trust check rejected the request'
  if (status === 503) return 'authentication unavailable: connection trust check failed'
  return 'forbidden: connection trust check rejected the request'
}

function sendAuthError(res, status, error) {
  const safe = normalizeAuthStatus(status)
  const message = typeof error === 'string' && error !== '' ? error : authErrorMessage(safe)
  try {
    res.writeHead(safe, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify({ error: message }))
  } catch { /* 客户端早断：响应写不回去就算了 */ }
}

function resolvePermissionRejection(ctx, req, hasPeerArg, peer) {
  // 宿主对象上的任何 getter（connection / requestRejection / admit / peer.principal
  // / peer.signal）抛错或 requestRejection 调用抛错，一律 fail-closed 403 JSON。
  try {
    if (hasPeerArg) {
      if (peer === null || typeof peer !== 'object') {
        return { status: 403, error: 'forbidden: authenticated peer required' }
      }
      const principal = peer.principal
      if (principal === null || typeof principal !== 'object' || principal.kind !== 'owner') {
        return { status: 403, error: 'forbidden: owner access required' }
      }
      const signal = peer.signal
      if (signal !== undefined && signal !== null && signal.aborted === true) {
        return { status: 401, error: 'unauthorized: peer is no longer active' }
      }
      return undefined
    }
    const connection = ctx.connection
    if (connection === undefined || connection === null) return undefined
    const requestRejection = connection.requestRejection
    if (typeof requestRejection !== 'function') {
      // 只有 admit() 的过渡宿主本应经 webServer 传入 peer；没有 peer 就 fail-closed。
      // 两者都没有的更早宿主没有鉴权栅栏，保持放行。
      if (typeof connection.admit === 'function') {
        return { status: 403, error: 'forbidden: authenticated peer required' }
      }
      return undefined
    }
    const rejection = requestRejection.call(connection, req)
    if (rejection === undefined || rejection === null) return undefined
    const status = normalizeAuthStatus(rejection)
    return { status, error: authErrorMessage(status) }
  } catch {
    return { status: 403, error: 'forbidden: connection trust check failed' }
  }
}

async function readJsonBody(req) {
  const chunks = []
  let received = 0
  for await (const chunk of req) {
    received += chunk.length
    if (received > MAX_BODY_BYTES) throw new StoreError('invalid_input', '请求体过大')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new StoreError('invalid_input', '请求体不是合法 JSON') }
}

function contentDisposition(filename) {
  const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`
}

/**
 * @param ctx  host 上下文（需 webServer）
 * @param deps { store, settings: {get(), set(patch)}, jobs: Map, runAi: (prompt) => job | null, logger }
 * @returns disposer
 */
function registerRoutes(ctx, deps) {
  const { store, settings, jobs, runs, logger } = deps
  const clients = new Set()

  const broadcast = (event, data) => {
    // 共享事件枢纽（dsh-plugin-kit ≥0.4）在就优先发布——页面只占一条 SSE;
    // 库缺席回退自有 SSE 通道。帧形状 {event, data} 与自有 SSE 语义一致。
    try {
      const hub = ensureHostHub && ensureHostHub(ctx, { webServer: ctx.webServer, connection: ctx.connection })
      if (hub && typeof hub.publish === 'function') hub.publish('dsh-process', { event, data })
    } catch { /* 枢纽缺席不影响自有通道 */ }
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
    for (const res of clients) { try { res.write(frame) } catch { clients.delete(res) } }
  }
  const sendChange = () => broadcast('change', { revision: store.revision, runsRevision: runs.revision })
  const unsubscribe = store.subscribe(sendChange)
  const unsubscribeRuns = runs.subscribe(sendChange)
  const heartbeat = setInterval(() => {
    for (const res of clients) { try { res.write(': ping\n\n') } catch { clients.delete(res) } }
  }, SSE_HEARTBEAT_MS)
  if (typeof heartbeat.unref === 'function') heartbeat.unref()

  const sse = (req, res) => {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    res.write(`event: hello\ndata: ${JSON.stringify({ revision: store.revision })}\n\n`)
    clients.add(res)
    req.on('close', () => { clients.delete(res) })
  }

  const handler = async (req, res, ...hostArgs) => {
    // 新宿主（0.3.x）由 webServer 按 auth:'required' 完成准入并传入 owner
    // peer；旧宿主只传 (req, res)，由 resolvePermissionRejection 回退到
    // connection.requestRejection。新宿主路径绝不触碰 connection API。
    const authError = resolvePermissionRejection(
      ctx,
      req,
      hostArgs.length > 0,
      hostArgs[hostArgs.length - 1],
    )
    if (authError !== undefined) {
      sendAuthError(res, authError.status, authError.error)
      return
    }
    const url = new URL(req.url || '/', 'http://dsh.local')
    const idx = url.pathname.indexOf(PREFIX)
    const sub = (idx >= 0 ? url.pathname.slice(idx + PREFIX.length) : url.pathname).replace(/\/+$/, '') || '/'
    const method = req.method || 'GET'
    try {
      if (sub === '/events' && method === 'GET') return sse(req, res)
      if (sub === '/state' && method === 'GET') {
        if (store.revision === 0) await store.load()
        return sendJson(res, 200, store.snapshot())
      }
      if (sub === '/item' && method === 'GET') {
        const id = url.searchParams.get('id')
        if (!id) throw new StoreError('invalid_input', '缺少 id')
        return sendJson(res, 200, await store.get(id))
      }
      if (sub === '/validate' && method === 'POST') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, await store.validate(body.yaml))
      }
      if (sub === '/save' && method === 'POST') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, await store.save(body))
      }
      if (sub === '/rename' && method === 'POST') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, await store.rename(body.id, body.newName))
      }
      if (sub === '/delete' && method === 'POST') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, await store.remove(body.id))
      }
      if (sub === '/import' && method === 'POST') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, { results: await store.importFiles(body.files, { overwrite: body.overwrite === true }) })
      }
      if (sub === '/skeleton' && method === 'GET') {
        const name = safeName(url.searchParams.get('name') || 'new-process')
        return sendJson(res, 200, { yaml: skeletonYaml({ name, displayName: url.searchParams.get('displayName') || name, guid: randomUUID() }) })
      }
      if (sub === '/export' && method === 'GET') {
        const id = url.searchParams.get('id')
        if (id) {
          const item = await store.get(id)
          res.writeHead(200, { 'content-type': 'application/yaml; charset=utf-8', 'content-disposition': contentDisposition(`${item.meta.fileName}.yaml`), 'cache-control': 'no-store' })
          return res.end(item.yaml)
        }
        const source = url.searchParams.get('source')
        const entries = await store.exportEntries(source ? (e) => e.source === source : undefined)
        if (entries.length === 0) throw new StoreError('not_found', '没有可导出的工艺')
        const zip = buildZip(entries)
        const stamp = new Date().toISOString().slice(0, 10)
        res.writeHead(200, { 'content-type': 'application/zip', 'content-disposition': contentDisposition(`dsh-process-${source || 'all'}-${stamp}.zip`), 'content-length': zip.length, 'cache-control': 'no-store' })
        return res.end(zip)
      }
      if (sub === '/settings' && method === 'GET') {
        return sendJson(res, 200, { settings: settings.get(), effectiveRoots: store.roots() })
      }
      if (sub === '/settings' && method === 'POST') {
        const body = await readJsonBody(req)
        const next = await settings.set(body)
        await store.rerootAndReload()
        return sendJson(res, 200, { settings: next, effectiveRoots: store.roots() })
      }
      if (sub === '/workspaces' && method === 'GET') {
        const registry = ctx.workspaceRegistry
        const workspaces = registry && typeof registry.list === 'function'
          ? registry.list().map((w) => ({ id: w.id, title: w.title || w.path }))
          : []
        return sendJson(res, 200, { workspaces })
      }
      // GET /models — 模型下拉目录（llm.listProviders + 逐家 listModels；缺席降级空目录；dsh-kb 同款）
      if (sub === '/models' && method === 'GET') {
        const out = { default: null, providers: [] }
        try {
          if (ctx.agentDefaultModel && typeof ctx.agentDefaultModel.currentSelection === 'function')
            out.default = ctx.agentDefaultModel.currentSelection()
        } catch { }
        try {
          const providers = ctx.llm && typeof ctx.llm.listProviders === 'function' ? ctx.llm.listProviders() : []
          for (const p of providers || []) {
            let models = []
            try { models = (await ctx.llm.listModels(p.id)) || [] } catch { }
            out.providers.push({ id: p.id, name: p.name || p.id, models: models.map((m) => ({ id: m.id, name: m.name || m.id })) })
          }
        } catch { }
        return sendJson(res, 200, out)
      }
      // GET /skills — dsh 技能目录（ctx.skills.snapshot；缺席降级空目录）
      if (sub === '/skills' && method === 'GET') {
        const out = []
        try {
          const snapshot = ctx.skills && typeof ctx.skills.snapshot === 'function' ? await ctx.skills.snapshot({}) : null
          for (const s of (snapshot && snapshot.skills) || []) {
            if (s.invocation && s.invocation.modelInvocable === false) continue
            out.push({ name: String(s.name || ''), description: typeof s.description === 'string' ? s.description.slice(0, 120) : '' })
          }
        } catch (e) { logger && logger.warn && logger.warn(`dsh-process: skills snapshot: ${e && e.message}`) }
        out.sort((a, b) => a.name.localeCompare(b.name))
        return sendJson(res, 200, { skills: out })
      }
      if (sub === '/runs' && method === 'GET') {
        return sendJson(res, 200, { revision: runs.revision, runs: runs.list().map(runSummary) })
      }
      if (sub === '/run' && method === 'GET') {
        const run = runs.detail(url.searchParams.get('id') || '')
        if (!run) throw new StoreError('not_found', '运行不存在')
        return sendJson(res, 200, { run })
      }
      // GET /run-file?run=&path= — 产物预览（路径须在该运行产物列表内，且落在运行工作区内）
      if (sub === '/run-file' && method === 'GET') {
        const run = runs.get(url.searchParams.get('run') || '')
        if (!run) throw new StoreError('not_found', '运行不存在')
        const artifacts = []
        for (const t of run.trail || []) for (const a of t.artifacts || []) artifacts.push(a)
        const file = await readArtifactText({ cwd: deps.execution.runCwd(run), artifacts, path: url.searchParams.get('path') || '' })
        return sendJson(res, 200, { file })
      }
      if (sub === '/run-create' && method === 'POST') {
        const body = await readJsonBody(req)
        return sendJson(res, 200, { run: runSummary(await deps.createRun(body)) })
      }
      if (sub === '/run-action' && method === 'POST') {
        const body = await readJsonBody(req)
        const actions = {
          pause: () => deps.execution.actionPause(body.id),
          resume: () => deps.execution.actionResume(body.id),
          stop: () => deps.execution.actionStop(body.id),
          'resolve-break': () => deps.execution.actionResolveBreak(body.id, body.decision),
          'skip-link': () => deps.execution.actionSkipLink(body.id, body.linkId),
          'retry-link': () => deps.execution.actionRetryLink(body.id, body.linkId),
        }
        const fn = actions[body.action]
        if (!fn) throw new StoreError('invalid_input', '未知动作 "' + body.action + '"')
        return sendJson(res, 200, { run: runSummary(fn()) })
      }
      if (sub === '/ai-generate' && method === 'POST') {
        if (typeof deps.runAi !== 'function') throw new StoreError('unavailable', '当前组合缺少 agents 服务，无法 AI 生成')
        const body = await readJsonBody(req)
        if (typeof body.prompt !== 'string' || body.prompt.trim() === '') throw new StoreError('invalid_input', '缺少 prompt')
        const job = deps.runAi(body.prompt)
        return sendJson(res, 200, { jobId: job.id })
      }
      if (sub === '/jobs' && method === 'GET') {
        const job = jobs.get(url.searchParams.get('id') || '')
        if (!job) throw new StoreError('not_found', '任务不存在')
        return sendJson(res, 200, { status: job.status, output: job.output, code: job.code, sessionId: job.sessionId })
      }
      sendJson(res, 404, { error: 'not found', code: 'not_found' })
    } catch (error) {
      if (!(error instanceof StoreError) && logger && logger.warn) logger.warn(`dsh-process: ${method} ${sub}: ${error && error.stack || error}`)
      sendError(res, error)
    }
  }

  const disposeRoute = ctx.webServer.register({ kind: 'prefix', path: PREFIX, auth: 'required', handler })
  return () => {
    unsubscribe()
    unsubscribeRuns()
    clearInterval(heartbeat)
    for (const res of clients) { try { res.end() } catch {} }
    clients.clear()
    if (typeof disposeRoute === 'function') disposeRoute()
  }
}

module.exports = { registerRoutes, PREFIX, readJsonBody, sendJson, sendError }
