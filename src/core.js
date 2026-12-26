/**
 * Model Butler — 纯函数核心（无 I/O，node --test 直接覆盖）。
 *
 * 约定：
 * - 状态形状 { providers, chains: { standard, deep }, discounts }。
 * - 优惠时段 "HH:MM"，跨零点窗口（end < start）自动按 wrap 处理。
 * - 时段判定为左闭右开 [start, end)。
 */

export const CHAIN_NAMES = ['standard', 'deep']

export function emptyState() {
  return {
    providers: [],
    chains: { standard: [], deep: [] },
    discounts: {},
  }
}

/** 把任意输入规整成合法状态；读损坏文件、上游传脏数据时兜底。 */
export function normalizeState(raw) {
  const out = emptyState()
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return out

  if (Array.isArray(raw.providers)) {
    for (const p of raw.providers) {
      const provider = normalizeProvider(p)
      if (provider) out.providers.push(provider)
    }
  }

  // 链步骤：形状校验 + 必须引用存在的 provider（删档/手改文件留下的悬空引用就地剪掉）
  const knownIds = new Set(out.providers.map((p) => p.id))
  const chains = raw.chains && typeof raw.chains === 'object' ? raw.chains : {}
  for (const name of CHAIN_NAMES) {
    const steps = Array.isArray(chains[name]) ? chains[name] : []
    out.chains[name] = steps
      .filter((s) => s && typeof s === 'object' && typeof s.provider === 'string'
        && s.provider.length > 0 && typeof s.model === 'string' && s.model.length > 0
        && knownIds.has(s.provider))
      .map((s) => ({ provider: s.provider, model: s.model }))
  }

  if (raw.discounts && typeof raw.discounts === 'object' && !Array.isArray(raw.discounts)) {
    for (const [key, windows] of Object.entries(raw.discounts)) {
      if (typeof key !== 'string' || !key.includes('::')) continue
      const clean = normalizeWindows(windows)
      if (clean.length > 0) out.discounts[key] = clean
    }
  }
  return out
}

export function normalizeProvider(p) {
  if (!p || typeof p !== 'object') return undefined
  const id = typeof p.id === 'string' ? p.id.trim() : ''
  const name = typeof p.name === 'string' ? p.name.trim() : ''
  const baseUrl = typeof p.baseUrl === 'string' ? p.baseUrl.trim() : ''
  if (id.length === 0 || name.length === 0 || baseUrl.length === 0) return undefined
  const provider = {
    id,
    name,
    baseUrl,
    api: typeof p.api === 'string' && p.api.length > 0 ? p.api : 'openai-completions',
    apiKey: typeof p.apiKey === 'string' ? p.apiKey : '',
    models: Array.isArray(p.models)
      ? p.models.filter((m) => typeof m === 'string' && m.length > 0)
      : [],
    // 可选：手填的每模型上下文窗口（model id → tokens），resolveModel 取链上最短板
    contextWindows: normalizeContextWindows(p.contextWindows),
  }
  return provider
}

function normalizeContextWindows(raw) {
  const out = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const [model, tokens] of Object.entries(raw)) {
    if (typeof model === 'string' && model.length > 0
      && typeof tokens === 'number' && Number.isInteger(tokens) && tokens > 0) {
      out[model] = tokens
    }
  }
  return out
}

/** 名称 → provider id（slug）：非字母数字折叠成 '-'，小写。 */
export function slugify(name) {
  const slug = String(name ?? '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return slug.length > 0 ? slug : 'provider'
}

/** 密钥掩码：12 位以内全遮，其余只露尾 4。 */
export function maskKey(key) {
  if (typeof key !== 'string' || key.length === 0) return ''
  if (key.length <= 12) return '*'.repeat(key.length)
  return `${'*'.repeat(key.length - 4)}${key.slice(-4)}`
}

/** "HH:MM" → 分钟数；非法返回 null。 */
export function parseClock(text) {
  if (typeof text !== 'string') return null
  const m = /^(\d{1,2}):(\d{2})$/.exec(text.trim())
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  if (h > 23 || min > 59) return null
  return h * 60 + min
}

/**
 * 优惠时段判定。窗口为 [start, end) 左闭右开；end <= start 视为跨零点
 * （如 22:00-02:00）。pct 不参与判定，只随命中的窗口返回。
 * @param windows - [{start:"HH:MM", end:"HH:MM", pct:number}]
 * @param date - 判定时刻
 * @returns 命中的窗口；未命中返回 null
 */
export function inDiscountWindow(windows, date = new Date()) {
  if (!Array.isArray(windows) || !(date instanceof Date) || Number.isNaN(date.getTime())) return null
  const cur = date.getHours() * 60 + date.getMinutes()
  for (const w of windows ?? []) {
    if (!w || typeof w !== 'object') continue
    const start = parseClock(w.start)
    const end = parseClock(w.end)
    if (start === null || end === null) continue
    const hit = start <= end
      ? cur >= start && cur < end
      : cur >= start || cur < end
    if (hit) {
      return { start: w.start, end: w.end, pct: typeof w.pct === 'number' && Number.isFinite(w.pct) ? w.pct : 0 }
    }
  }
  return null
}

/** "prov::model" 键的优惠：命中返回 {pct, window}，否则 null。 */
export function discountFor(state, providerId, model, date = new Date()) {
  const key = `${providerId}::${model}`
  const windows = state?.discounts?.[key]
  if (!Array.isArray(windows) || windows.length === 0) return null
  const hit = inDiscountWindow(windows, date)
  return hit ? { pct: hit.pct, window: hit } : null
}

/**
 * 链选择：把 chainName 解析成"可用步骤"清单。
 * 跳过：不存在的 provider、无 apiKey 的 provider。顺序保留。
 * @returns [{providerId, provider, model}]
 */
export function usableSteps(state, chainName) {
  if (typeof chainName !== 'string' || !CHAIN_NAMES.includes(chainName)) return []
  const steps = state?.chains?.[chainName]
  if (!Array.isArray(steps)) return []
  const byId = new Map((state?.providers ?? []).map((p) => [p.id, p]))
  const out = []
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue
    const provider = byId.get(step.provider)
    if (!provider) continue
    if (typeof provider.apiKey !== 'string' || provider.apiKey.length === 0) continue
    if (typeof step.model !== 'string' || step.model.length === 0) continue
    out.push({ providerId: provider.id, provider, model: step.model })
  }
  return out
}

/** 清洗优惠窗口数组：非法项丢弃；返回新数组（不修改入参）。空数组返回空数组。 */
export function normalizeWindows(windows) {
  if (!Array.isArray(windows)) return []
  const out = []
  for (const w of windows) {
    if (!w || typeof w !== 'object') continue
    const start = parseClock(w.start)
    const end = parseClock(w.end)
    if (start === null || end === null) continue
    const pct = typeof w.pct === 'number' && Number.isFinite(w.pct) ? w.pct : 0
    out.push({ start: w.start, end: w.end, pct })
  }
  return out
}

/**
 * 优惠时段自动路由：命中折扣窗口的档提到前面，其余随后；两组各自保持原顺序。
 * @param steps - usableSteps 的输出 [{providerId, provider, model}]
 * @param discounts - state.discounts（"prov::model" → windows）
 * @param now - 判定时刻
 * @returns 重排后的新数组（不修改入参）
 */
export function prioritizeByDiscount(steps, discounts = {}, now = new Date()) {
  if (!Array.isArray(steps)) return []
  const hit = []
  const rest = []
  for (const step of steps) {
    if (!step || typeof step !== 'object') continue
    const windows = discounts?.[`${step.providerId}::${step.model}`]
    ;(Array.isArray(windows) && inDiscountWindow(windows, now) !== null ? hit : rest).push(step)
  }
  return [...hit, ...rest]
}
