/**
 * Model Butler — Host HTTP 路由（/api/model-butler/*，全部 JSON）。
 *
 * 契约：
 * - 一个 prefix 路由承载全部端点；handler 用原生 node:http 的 req/res。
 * - 请求体自解析：10s 超时、1MB 上限，超限 413/408。
 * - 所有分支都有响应；顶层 try/catch 兜底 500，永不抛未捕获异常。
 * - apiKey 只存 state，不回传；对外只给 hasKey + maskedKey。
 * - auth 用 webserver 默认（required）= 同源已登录浏览器可用。
 */
import { maskKey, normalizeWindows, normalizeProvider, slugify, usableSteps } from './core.js'
import { discoverProviderModels, probeProviderChat } from './adapter.js'

export const ROUTE_PREFIX = '/api/model-butler'
const BODY_LIMIT_BYTES = 1 << 20
const BODY_LIMIT_MS = 10_000
const DISCOUNT_KEY_RE = /^[^:\s]+::[^:\s]+$/

const httpError = (status, message) => Object.assign(new Error(message), { status })

export function registerRoutes(ctx, store) {
  const logger = ctx.logger
  const sendJson = (res, status, payload) => {
    if (res.writableEnded || res.destroyed) return
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    })
    res.end(body)
  }

  const httpError = (status, message) => Object.assign(new Error(message), { status, exposed: true })

  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let settled = false
    const done = (error, text) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error)
      else resolve(text ?? '')
    }
    const timer = setTimeout(() => {
      req.destroy()
      done(httpError(408, '读取请求体超时（10s）'))
    }, BODY_LIMIT_MS)
    req.on('data', (chunk) => {
      total += chunk.length
      if (total > BODY_LIMIT_BYTES) {
        req.destroy()
        done(httpError(413, `请求体超过 ${BODY_LIMIT_BYTES} 字节上限`))
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => done(null, Buffer.concat(chunks).toString('utf8')))
    req.on('error', (error) => done(httpError(400, `请求体读取失败：${error?.message ?? 'unknown'}`)))
  })

  const readJsonBody = async (req) => {
    const text = await readBody(req)
    if (text.length === 0) throw httpError(400, '请求体不能为空（期望 JSON）')
    let json
    try { json = JSON.parse(text) } catch {
      throw httpError(400, '请求体不是合法 JSON')
    }
    if (json === null || typeof json !== 'object' || Array.isArray(json)) {
      throw httpError(400, '请求体期望 JSON 对象')
    }
    return json
  }

  const providerSummary = (p) => ({
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    api: p.api,
    hasKey: typeof p.apiKey === 'string' && p.apiKey.length > 0,
    maskedKey: maskKey(p.apiKey),
    models: p.models,
  })

  async function dispatch(req, res) {
    const method = (req.method ?? 'GET').toUpperCase()
    const url = new URL(req.url ?? '/', 'http://internal')
    const path = url.pathname
    if (!path.startsWith(ROUTE_PREFIX)) return void sendJson(res, 404, { error: 'not found' })
    const rest = decodePath(path.slice(ROUTE_PREFIX.length))

    // ---- /state ----
    if (rest === '/state' || rest === '') {
      if (method !== 'GET') return void sendJson(res, 405, { error: `不支持 ${method}，用 GET` })
      const state = await store.get()
      return void sendJson(res, 200, {
        providers: state.providers.map(providerSummary),
        chains: state.chains,
        discounts: state.discounts,
      })
    }

    // ---- /providers（集合）----
    if (rest === '/providers') {
      if (method === 'GET') {
        const state = await store.get()
        return void sendJson(res, 200, { providers: state.providers.map(providerSummary) })
      }
      if (method === 'POST') {
        const body = await readJsonBody(req)
        const id = await upsertProvider(store, body)
        return void sendJson(res, 200, { ok: true, id })
      }
      return void sendJson(res, 405, { error: `不支持 ${method}，用 GET 或 POST` })
    }

    // ---- /providers/{id} 与 /providers/{id}/discover ----
    if (rest.startsWith('/providers/')) {
      const segments = rest.split('/').filter((s) => s.length > 0) // ['providers', id, ('discover')]
      if (segments.length < 2) return void sendJson(res, 404, { error: 'not found' })
      const id = segments[1]
      const action = segments[2]

      if (action === undefined) {
        if (method === 'DELETE') {
          const removed = await deleteProvider(store, id)
          if (!removed) return void sendJson(res, 404, { error: `provider "${id}" 不存在` })
          return void sendJson(res, 200, { ok: true })
        }
        if (method === 'GET') {
          const state = await store.get()
          const provider = state.providers.find((p) => p.id === id)
          if (!provider) return void sendJson(res, 404, { error: `provider "${id}" 不存在` })
          return void sendJson(res, 200, providerSummary(provider))
        }
        return void sendJson(res, 405, { error: `不支持 ${method}，用 GET 或 DELETE` })
      }

      if (action === 'discover' && segments.length === 3) {
        if (method !== 'POST') return void sendJson(res, 405, { error: `不支持 ${method}，用 POST` })
        const state = await store.get()
        const provider = state.providers.find((p) => p.id === id)
        if (!provider) return void sendJson(res, 404, { error: `provider "${id}" 不存在` })
        if (provider.apiKey.length === 0) return void sendJson(res, 400, { error: '该 provider 尚未保存 apiKey' })
        const { models, error } = await discoverProviderModels({ baseUrl: provider.baseUrl, apiKey: provider.apiKey })
        // 失败是失败：502 带原因，不伪装成 200 空清单（client 按 error 分支提示）
        if (error !== undefined) return void sendJson(res, 502, { error })
        if (models.length > 0) {
          await store.update((s) => {
            const hit = s.providers.find((p) => p.id === id)
            if (hit) hit.models = models
            return s
          })
        }
        return void sendJson(res, 200, { models })
      }

      return void sendJson(res, 404, { error: 'not found' })
    }

    // ---- /chains ----
    if (rest === '/chains') {
      if (method !== 'PUT' && method !== 'POST') return void sendJson(res, 405, { error: `不支持 ${method}，用 PUT` })
      const body = await readJsonBody(req)
      const chains = await putChains(store, body)
      return void sendJson(res, 200, { ok: true, chains })
    }

    // ---- /discounts ----
    if (rest === '/discounts') {
      if (method !== 'PUT' && method !== 'POST') return void sendJson(res, 405, { error: `不支持 ${method}，用 PUT` })
      const body = await readJsonBody(req)
      const discounts = await putDiscounts(store, body)
      return void sendJson(res, 200, { ok: true, discounts })
    }

    // ---- /test ----
    if (rest === '/test') {
      if (method !== 'POST') return void sendJson(res, 405, { error: `不支持 ${method}，用 POST` })
      const body = await readJsonBody(req)
      const chain = body.chain === 'deep' ? 'deep' : 'standard'
      const state = await store.get()
      const steps = usableSteps(state, chain)
      if (steps.length === 0) {
        return void sendJson(res, 200, { ok: false, error: `链 "${chain}" 没有可用档位（未配置或缺少 apiKey）` })
      }
      const step = steps[0]
      const result = await probeProviderChat({
        baseUrl: step.provider.baseUrl,
        apiKey: step.provider.apiKey,
        model: step.model,
      })
      if (!result.ok) {
        return void sendJson(res, 200, { ok: false, latencyMs: result.latencyMs, error: result.error })
      }
      return void sendJson(res, 200, { ok: true, latencyMs: result.latencyMs, model: result.model })
    }

    return void sendJson(res, 404, { error: 'not found' })
  }

  // DSH 惯例（参见 dsh-client-modules）：register 必须放在 ctx.effect 回调内，
  // 否则路由会随 inject 回调作用域结束被清掉（实测：register 出来 -> 3s 后表里就没了）。
  return ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (req, res) => {
      try {
        await dispatch(req, res)
      } catch (error) {
        const status = typeof error?.status === 'number' && error.status >= 400 && error.status < 600 ? error.status : 500
        // 5xx 不回显内部细节（可能带路径/堆栈），完整原因只进日志
        const message = status >= 500 ? '内部错误' : (error?.message ?? '请求失败')
        logger?.warn?.(`[model-butler] ${req.method} ${req.url} 失败（${status}）: ${error?.message ?? error}`)
        if (!res.headersSent) {
          const payload = status === 400
            ? { error: message, code: error?.code ?? 'INVALID_REQUEST' }
            : { error: message }
          sendJson(res, status, payload)
        } else {
          res.destroy()
        }
      }
    },
  }), 'model-butler: http routes')
}

function decodePath(text) {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** POST /providers：新增或更新。新建撞 slug 自动加 `-2`/`-3` 后缀；换 baseUrl 必须同时重传 apiKey。 */
export async function upsertProvider(store, body) {
  const name = typeof body.name === 'string' ? body.name.trim() : ''
  const baseUrlRaw = typeof body.baseUrl === 'string' ? body.baseUrl.trim() : ''
  if (name.length === 0) throw httpError(400, 'name 不能为空')
  if (baseUrlRaw.length === 0) throw httpError(400, 'baseUrl 不能为空')
  let parsed
  try { parsed = new URL(baseUrlRaw) } catch { throw httpError(400, `baseUrl 不是合法 URL：${baseUrlRaw}`) }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw httpError(400, `baseUrl 只接受 http/https：${baseUrlRaw}`)
  }
  const baseUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname.replace(/\/+$/, '')}${parsed.search}`
  const api = typeof body.api === 'string' && body.api.trim().length > 0 ? body.api.trim() : 'openai-completions'
  const apiKey = typeof body.apiKey === 'string' ? body.apiKey : ''
  const models = Array.isArray(body.models)
    ? body.models.filter((m) => typeof m === 'string' && m.length > 0)
    : undefined
  const explicitId = typeof body.id === 'string' && body.id.trim().length > 0
  let id = explicitId ? body.id.trim() : slugify(name)
  if (explicitId && slugify(id) !== id) {
    throw httpError(400, `id 必须是 slug（小写字母/数字/连字符）：${id}`)
  }

  await store.update((state) => {
    const existing = state.providers.find((p) => p.id === id)
    if (existing && explicitId) {
      // 显式指定 id 且已存在 → 更新语义
      const baseUrlChanged = existing.baseUrl !== baseUrl
      if (baseUrlChanged && typeof body.apiKey !== 'string') {
        throw httpError(400, `provider "${id}" 的 baseUrl 发生变化，必须同时提供新 apiKey（防止旧 key 误发新端点）`)
      }
      if (baseUrlChanged && apiKey.length === 0) {
        throw httpError(400, `provider "${id}" 的 baseUrl 发生变化，apiKey 不能为空`)
      }
      existing.name = name
      existing.baseUrl = baseUrl
      existing.api = api
      if (body.apiKey !== undefined) existing.apiKey = apiKey
      if (models !== undefined) existing.models = models
    } else {
      // 新建语义：未显式指定 id 时 slug 撞已有厂商 → 自动加后缀，绝不静默覆盖
      if (!explicitId && existing) {
        const base = id
        let n = 2
        while (state.providers.some((p) => p.id === id)) id = `${base}-${n++}`
      }
      const provider = normalizeProvider({ id, name, baseUrl, api, apiKey, models: models ?? [] })
      if (!provider) throw httpError(400, 'provider 字段不完整')
      state.providers.push(provider)
    }
    return state
  })
  return id
}

/** DELETE /providers/{id}：删除并清理引用它的链步骤与优惠键。 */
export async function deleteProvider(store, id) {
  let removed = false
  await store.update((state) => {
    const index = state.providers.findIndex((p) => p.id === id)
    if (index < 0) return state
    state.providers.splice(index, 1)
    removed = true
    for (const chainName of ['standard', 'deep']) {
      state.chains[chainName] = state.chains[chainName].filter((s) => s.provider !== id)
    }
    for (const key of Object.keys(state.discounts)) {
      if (key.startsWith(`${id}::`)) delete state.discounts[key]
    }
    return state
  })
  return removed
}

/** PUT /chains：按 provider 键覆盖 standard / deep。 */
export async function putChains(store, body) {
  // 兼容两种请求体：顶层 {standard,deep} 或 {chains:{standard,deep}}（Client 发后者）
  const src = body && typeof body === 'object' && body.chains && typeof body.chains === 'object' ? body.chains : (body || {})
  const incoming = {}
  for (const chainName of ['standard', 'deep']) {
    if (!Array.isArray(src[chainName])) continue
    incoming[chainName] = src[chainName].map((step, i) => {
      const provider = typeof step?.provider === 'string' ? step.provider.trim() : ''
      const model = typeof step?.model === 'string' ? step.model.trim() : ''
      if (provider.length === 0 || model.length === 0) {
        throw httpError(400, `${chainName}[${i}] 需要 {provider, model} 两个非空字符串`)
      }
      return { provider, model }
    })
  }
  if (Object.keys(incoming).length === 0) throw httpError(400, '请求体需要 standard / deep 数组')
  return store.update((state) => {
    const known = new Set(state.providers.map((p) => p.id))
    for (const [chainName, steps] of Object.entries(incoming)) {
      for (const step of steps) {
        if (!known.has(step.provider)) {
          throw httpError(400, `${chainName} 引用了不存在的 provider "${step.provider}"`)
        }
      }
      state.chains[chainName] = steps
    }
    return state
  }).then((state) => state.chains)
}

/** PUT /discounts：写一个 "prov::model" 键；windows 清空 = 删除该键。 */
export async function putDiscounts(store, body) {
  // 兼容两种请求体：单键 {key, windows} 或全量 {discounts: { "<prov>::<model>": [...] }}（Client 发后者）
  if (body && typeof body === 'object' && body.discounts && typeof body.discounts === 'object' && !Array.isArray(body.discounts)) {
    const incoming = {}
    for (const rawKey of Object.keys(body.discounts)) {
      const k = String(rawKey).trim()
      if (!DISCOUNT_KEY_RE.test(k)) throw httpError(400, `优惠 key 需要形如 "provider::model"，收到 "${k}"`)
      const winRaw = body.discounts[rawKey]
      if (!Array.isArray(winRaw)) throw httpError(400, `${k} 的 windows 需要是数组`)
      const win = normalizeWindows(winRaw)
      if (win.length > 0) incoming[k] = win
    }
    return store.update((state) => {
      state.discounts = incoming
      return state
    }).then((state) => state.discounts)
  }
  const key = typeof body.key === 'string' ? body.key.trim() : ''
  if (!DISCOUNT_KEY_RE.test(key)) throw httpError(400, `key 需要形如 "provider::model"，收到 "${key}"`)
  if (!Array.isArray(body.windows)) throw httpError(400, 'windows 需要是数组')
  const windows = normalizeWindows(body.windows)
  return store.update((state) => {
    if (windows.length === 0) delete state.discounts[key]
    else state.discounts[key] = windows
    return state
  }).then((state) => state.discounts)
}
