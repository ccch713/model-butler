/**
 * Model Butler — LLM 适配器（provider 路由名 `butler`，模型 id `standard` / `deep`）。
 *
 * 契约（对照 @deepseek-ai/dsh-llm 的 LlmAdapter 鸭子类型 + StreamChunk 协议）：
 * - registerAdapter 只鸭子检查 providerInfo()/providerRetryPolicy()，故不 import dsh-llm，
 *   以同形方法面实现（providerInfo / providerRetryPolicy / listModels / resolveModel /
 *   prepareCall / stream）。
 * - usage 先于 finish；finish 之后不再发任何 chunk。
 * - 工具参数 raw JSON string，流式片段走 argumentsDelta。
 * - honor options.signal；链降级只在"尚未对外产出任何内容块"时进行，已产出后
 *   上游中断 → 终结 finish {kind:'error'}，绝不重复输出。
 * - 全链失败 → finish {kind:'error', failure:{message, code}}（in-band 错误路径）。
 */
import { usableSteps, prioritizeByDiscount } from './core.js'
import { buildChatBody, upstreamHeaders, mapUsage, mapFinishReason, parseModelsResponse, SseDecoder } from './wire.js'

const CONNECT_TIMEOUT_MS = 30_000
const IDLE_TIMEOUT_MS = 120_000
const ERROR_BODY_CAP = 8 * 1024
const JSON_BODY_CAP = 4 * 1024 * 1024

/**
 * 上下文超限严格分类（移植自 @deepseek-ai/dsh-llm error.ts 的
 * isContextWindowExceededError 五条正则），另补 token-limit 直述与两个中文短语；
 * 不做裸 "too long"/"上下文" 宽匹配（避免 "string too long. Expected a string
 * with maximum length 64" 这类参数校验错误误判）。
 */
const CONTEXT_OVERFLOW_STRUCTURED = new RegExp(String.raw`(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])`, 'i')
const CONTEXT_TOO_LARGE_FOR = new RegExp(String.raw`\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context(?:\s+window)?\b`, 'i')
const CONTEXT_EXCEEDS_MODEL = new RegExp(String.raw`\b(?:input|prompt|request|messages?)\b.{0,40}\b(?:exceed(?:s|ed)?|overflows?|is\s+larger\s+than)\b.{0,40}\b(?:the\s+)?(?:model(?:'s)?\s+)?context(?:\s+(?:length|window))?\b`, 'i')
const CONTEXT_MAX = /\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b/i
const CONTEXT_TOO_LONG_MODEL = /\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+(?:this|the)\s+model\b/i
const CONTEXT_TOKEN_LIMIT = /\bexceed(?:ed|s)?\s+(?:the\s+)?model(?:'s)?\s+token(?:\s+limit)?\b/i
const CONTEXT_ZH = /上下文长度超限|prompt\s*超长/

export function isContextWindowExceeded(detail) {
  const s = String(detail ?? '')
  return CONTEXT_OVERFLOW_STRUCTURED.test(s)
    || CONTEXT_MAX.test(s)
    || CONTEXT_TOO_LARGE_FOR.test(s)
    || CONTEXT_TOO_LONG_MODEL.test(s)
    || CONTEXT_EXCEEDS_MODEL.test(s)
    || CONTEXT_TOKEN_LIMIT.test(s)
    || CONTEXT_ZH.test(s)
}

/** 把文本里误入的 apiKey 替换为 ***（上游网关可能在错误体里回显请求头）。 */
export function redact(text, apiKey) {
  const s = String(text ?? '')
  if (typeof apiKey !== 'string' || apiKey.length === 0 || !s.includes(apiKey)) return s
  return s.split(apiKey).join('***')
}

/** 尝试级失败（供链降级判定），带稳定 code。 */
export class AttemptError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'AttemptError'
    this.code = code
  }
}

export function attemptErrorCode(status, detail = '') {
  if ((status === 400 || status === 413) && isContextWindowExceeded(detail)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 402) return 'QUOTA'
  if (status === 429) return 'RATE_LIMIT'
  if (status >= 500) return 'SERVER'
  if (status === 400 && /stream_options/i.test(detail)) return 'HTTP_400_STREAM_OPTIONS'
  return `HTTP_${status}`
}

function errorMessage(error) {
  return error?.message ?? String(error)
}

function trimBase(baseUrl) {
  return String(baseUrl ?? '').replace(/\/+$/, '')
}

export class ButlerAdapter {
  /**
   * @param getState - () => Promise<State>（或 State）；每次请求现读
   * @param logger - cordis logger（可缺省）
   * @param options - { connectTimeoutMs, idleTimeoutMs }
   */
  constructor(getState, logger, options = {}) {
    this.getState = getState
    this.logger = logger
    this.connectTimeoutMs = options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS
    this.idleTimeoutMs = options.idleTimeoutMs ?? IDLE_TIMEOUT_MS
  }

  providerInfo(provider) {
    return { id: provider, name: 'Model Butler' }
  }

  /**
   * 显式 resolved 重试策略（dsh-llm 会对 undefined 应用默认 5 次重试，把整条链重放）。
   * 链降级在本适配器内完成，重试层只兜最轻的瞬态：整链至多再试 1 次。
   * 形状对齐 @deepseek-ai/dsh-llm 的 ResolvedNormalRetryPolicy（fully-resolved）。
   */
  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 1,
      retryableCodes: Object.freeze(['RATE_LIMIT', 'SERVER', 'EMPTY_RESPONSE', 'TIMEOUT', 'STREAM_CLOSED', 'INVALID_TOOL_ARGUMENTS']),
      initialDelayMs: 500,
      maxDelayMs: 10_000,
      jitterRatio: 0.1,
    })
  }

  /** token-meter 对已注册路由无条件调用：本适配器不声明请求图定价。 */
  imageRequestPricing() {
    return undefined
  }

  /** token-meter 对已注册路由无条件调用：不缩放，按归一化尺寸原样透传。 */
  imageRequestTarget(_provider, _model, image) {
    return {
      width: image.width,
      height: image.height,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    }
  }

  async listModels(provider) {
    const state = await this.getState()
    return [
      { provider, id: 'standard', name: '标准链 standard', description: describeChain(state, 'standard') },
      { provider, id: 'deep', name: '深度链 deep', description: describeChain(state, 'deep') },
    ]
  }

  async resolveModel(provider, model, signal) {
    signal?.throwIfAborted?.()
    if (model !== 'standard' && model !== 'deep') {
      const error = new Error(`Model Butler 模型 id 只接受 "standard" / "deep"，收到 "${model}"`)
      error.code = 'UNKNOWN_MODEL'
      throw error
    }
    const state = await this.getState()
    // 链的上下文容量 = 各档已知值的最短板（型号未知时回退 provider 级 '*' 通配；
    // 未声明档不抬高最小值，全部未知 → 不声明 context）
    const windows = usableSteps(state, model)
      .map((s) => s.provider?.contextWindows?.[s.model] ?? s.provider?.contextWindows?.['*'])
      .filter((n) => typeof n === 'number' && Number.isInteger(n) && n > 0)
    return {
      provider,
      id: model,
      name: model === 'standard' ? '标准链 standard' : '深度链 deep',
      description: describeChain(state, model),
      inputModalities: ['text'],
      ...(windows.length > 0 ? { context: { contextWindow: Math.min(...windows) } } : {}),
    }
  }

  /** 动态适配器：准备时现读状态，dispatch 走本实例 stream()。 */
  async prepareCall(provider, model, signal) {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options) => this.stream(options),
    }
  }

  async *stream(options) {
    const chainName = options?.model
    if (chainName !== 'standard' && chainName !== 'deep') {
      yield finishError('UNKNOWN_MODEL', `Model Butler 模型 id 只接受 "standard" / "deep"，收到 "${chainName}"`)
      return
    }
    const state = await this.getState()
    const steps = usableSteps(state, chainName)
    if (steps.length === 0) {
      yield finishError('MISSING_CREDENTIAL', `链 "${chainName}" 没有可用档位：未配置模型或 provider 缺少 apiKey`)
      return
    }
    // 优惠时段自动路由：命中折扣窗口的档提前尝试（同权保持原序）
    const ordered = prioritizeByDiscount(steps, state.discounts, new Date())
    if (ordered.some((step, i) => step !== steps[i])) {
      this.logger?.info?.(`[model-butler] chain "${chainName}" 优惠时段重排：${ordered.map((s) => `${s.providerId}/${s.model}`).join(' → ')}`)
    }
    let lastFailure = { code: 'UNKNOWN', message: 'no attempts made' }
    for (let i = 0; i < ordered.length; i++) {
      const step = ordered[i]
      let emitted = false
      try {
        for await (const chunk of this._attempt(options, step, () => { emitted = true })) {
          yield chunk
        }
        return // _attempt 正常收尾：已产出完整 finish
      } catch (error) {
        if (options.signal?.aborted) {
          yield { type: 'finish', reason: { kind: 'aborted', failure: { message: '请求已取消', code: 'ABORTED' } } }
          return
        }
        // 错误消息统一脱敏（上游错误体/事件可能回显请求头里的 apiKey）
        if (emitted) {
          // 已有部分输出，不能降级重试（会重复内容）→ 终结错误
          yield finishError(error?.code ?? 'TRANSPORT', redact(`上游流中断：${errorMessage(error)}`, step.provider.apiKey))
          return
        }
        lastFailure = { code: error?.code ?? 'UNKNOWN', message: redact(errorMessage(error), step.provider.apiKey) }
        this.logger?.info?.(`[model-butler] chain "${chainName}" 第 ${i + 1}/${ordered.length} 档 ${step.providerId}/${step.model} 失败 (${lastFailure.code}: ${lastFailure.message})，尝试下一档`)
      }
    }
    yield finishError(lastFailure.code, `链 "${chainName}" 所有档位均失败；最后一档错误：${lastFailure.message}`)
  }

  /** 单档尝试：请求 + 翻译。内容块经 markEmitted 上报；失败抛 AttemptError/Error。 */
  async *_attempt(options, step, markEmitted) {
    const controller = new AbortController()
    const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
    const url = `${trimBase(step.provider.baseUrl)}/chat/completions`
    try {
      signal.throwIfAborted()
      let response = await this._fetchStep(url, step, options, controller, signal, true)
      if (!response.ok) {
        const detail = redact(await readCapped(response, ERROR_BODY_CAP), step.provider.apiKey)
        // 个别严格网关不认 stream_options：去点重试一次
        if (response.status === 400 && /stream_options/i.test(detail)) {
          response = await this._fetchStep(url, step, options, controller, signal, false)
          if (!response.ok) {
            const detail2 = redact(await readCapped(response, ERROR_BODY_CAP), step.provider.apiKey)
            throw new AttemptError(attemptErrorCode(response.status, detail2), `HTTP ${response.status}: ${truncate(detail2)}`)
          }
        } else {
          throw new AttemptError(attemptErrorCode(response.status, detail), `HTTP ${response.status}: ${truncate(detail)}`)
        }
      }
      const contentType = response.headers.get('content-type') ?? ''
      const translator = new StreamTranslator(step.model, markEmitted)
      if (response.body && contentType.includes('text/event-stream')) {
        yield* this._pumpSse(response, translator, signal)
      } else {
        yield* this._pumpJson(response, translator, signal, step.provider.apiKey)
      }
    } finally {
      controller.abort() // 收尾/消费方提前退出时释放上游 socket
    }
  }

  async _fetchStep(url, step, options, controller, signal, includeUsage) {
    let response
    const connectTimer = setTimeout(() => controller.abort(new Error(`连接超时（${Math.round(this.connectTimeoutMs / 1000)}s 无响应头）`)), this.connectTimeoutMs)
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: upstreamHeaders(step.provider.apiKey, { stream: true }),
        body: JSON.stringify(buildChatBody(options, { model: step.model, stream: true, includeUsage })),
        signal,
        redirect: 'error',
      })
      return response
    } catch (error) {
      if (options.signal?.aborted) throw error // 用户取消 → 上层按 aborted 终结
      const message = redact(errorMessage(error), step.provider.apiKey)
      throw new AttemptError('TRANSPORT', `请求 ${url} 失败：${message}`)
    } finally {
      clearTimeout(connectTimer)
    }
  }

  async *_pumpSse(response, translator, signal) {
    const sse = new SseDecoder()
    const textDecoder = new TextDecoder()
    const reader = response.body.getReader()
    while (true) {
      const { value, done } = await this._readWithIdleWatchdog(reader)
      if (done) break
      const text = textDecoder.decode(value, { stream: true })
      const { events, done: sseDone } = sse.feed(text)
      for (const event of events) yield* translator.push(event)
      if (sseDone) { translator.markDone(); break }
    }
    signal?.throwIfAborted?.()
    const tail = sse.end()
    if (tail.done) translator.markDone() // 无换行尾的 [DONE] 也要算终态
    for (const event of tail.events) yield* translator.push(event)
    yield* translator.end()
  }

  async _readWithIdleWatchdog(reader) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const error = new AttemptError('TIMEOUT', `上游 ${Math.round(this.idleTimeoutMs / 1000)}s 无数据，超时`)
        void reader.cancel(error).catch(() => {}).then(() => reject(error))
      }, this.idleTimeoutMs)
      reader.read().then(
        (result) => { clearTimeout(timer); resolve(result) },
        (error) => { clearTimeout(timer); reject(error) },
      )
    })
  }

  async *_pumpJson(response, translator, signal, apiKey) {
    const text = await readCapped(response, JSON_BODY_CAP)
    signal?.throwIfAborted?.()
    let json
    try { json = JSON.parse(text) } catch {
      throw new AttemptError('MALFORMED_RESPONSE', '上游返回 200 但响应体不是 JSON（流式请求未被支持且返回了非法负载）')
    }
    if (json && typeof json === 'object' && json.error) {
      const message = redact(json.error?.message ?? truncate(JSON.stringify(json.error)), apiKey)
      throw new AttemptError(attemptErrorCode(json.error?.status ?? 0, message), `上游返回错误负载：${message}`)
    }
    translator.markDone() // 整包 JSON = 完整响应
    yield* translator.pushFinal(json)
    yield* translator.end()
  }
}

/** 上游 OpenAI 块 → DSH StreamChunk 的翻译器。usage/finish 内部缓冲，end() 统一冲刷。 */
export class StreamTranslator {
  constructor(model, markEmitted = () => {}) {
    this.model = model
    this.markEmitted = markEmitted
    this.nextIndex = 0
    /** 本次响应累计发出的 block-start 数（判定空响应用） */
    this.blockCount = 0
    /** 当前打开的 text/reasoning block：{index, type, text} */
    this.openText = undefined
    /** 上游工具调用合并状态：upstreamIndex → {dshIndex, id, name, args, sent, started} */
    this.tools = new Map()
    this.usage = undefined
    this.finishReason = undefined
    this.sawToolCalls = false
    /** 流终止判定：finish_reason 或 [DONE] 任一即终态；都没有 → STREAM_CLOSED */
    this.sawTerminal = false
  }

  /** [DONE] 帧到达（SseDecoder.done）或整包 JSON 响应完成时调用。 */
  markDone() {
    this.sawTerminal = true
  }

  *push(event) {
    if (!event || typeof event !== 'object') return
    if (event.error) throw this._errorEvent(event.error)
    const choice = Array.isArray(event.choices) && event.choices.length > 0 ? event.choices[0] : undefined
    if (choice && typeof choice === 'object') {
      const delta = choice.delta ?? choice.message
      if (delta && typeof delta === 'object') yield* this._pushDelta(delta)
      if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
        this.finishReason = choice.finish_reason
        this.sawTerminal = true
      }
    }
    if (event.usage) this.usage = mapUsage(event.usage) ?? this.usage
  }

  /** SSE 事件里的 error 负载 → AttemptError（当作上游 in-band 失败，不是正常结束）。 */
  _errorEvent(error) {
    const detail = typeof error?.message === 'string' && error.message.length > 0
      ? error.message
      : truncate(JSON.stringify(error))
    const code = this._errorEventCode(error, detail)
    return new AttemptError(code, `上游在流中返回 error 事件：${detail}`)
  }

  /** 带内 error 的 code 归一：error.status 优先 → AUTH 文案 → 上下文 → 数字 code → 字符串 code。 */
  _errorEventCode(error, detail) {
    if (typeof error?.status === 'number' && error.status >= 400 && error.status < 600) {
      return attemptErrorCode(error.status, detail)
    }
    if (/invalid[_\s-]?api[_\s-]?key|authentication|unauthorized/i.test(`${error?.code ?? ''} ${detail}`)) {
      return 'AUTH'
    }
    if (isContextWindowExceeded(detail)) return 'CONTEXT_WINDOW_EXCEEDED'
    if (typeof error?.code === 'number') return 'INVALID_RESPONSE'
    if (typeof error?.code === 'string' && error.code.length > 0) return error.code.toUpperCase()
    return 'INVALID_RESPONSE'
  }

  /** 非流式响应一次性翻译。 */
  *pushFinal(json) {
    const choice = Array.isArray(json?.choices) && json.choices.length > 0 ? json.choices[0] : undefined
    const message = choice?.message ?? {}
    if (typeof message.reasoning_content === 'string' && message.reasoning_content.length > 0) {
      yield* this._pushText('reasoning', message.reasoning_content)
    }
    if (typeof message.content === 'string' && message.content.length > 0) {
      yield* this._pushText('text', message.content)
    }
    for (const [i, tc] of (Array.isArray(message.tool_calls) ? message.tool_calls : []).entries()) {
      if (!tc || typeof tc !== 'object') continue
      const fragment = { index: i, id: tc.id, function: { name: tc.function?.name, arguments: tc.function?.arguments } }
      yield* this._pushToolFragment(fragment)
    }
    if (json?.usage) this.usage = mapUsage(json.usage) ?? this.usage
    if (typeof choice?.finish_reason === 'string' && choice.finish_reason.length > 0) {
      this.finishReason = choice.finish_reason
      this.sawTerminal = true
    }
  }

  *_pushDelta(delta) {
    const reasoning = typeof delta.reasoning_content === 'string' ? delta.reasoning_content : undefined
    if (reasoning && reasoning.length > 0) yield* this._pushText('reasoning', reasoning)
    const content = typeof delta.content === 'string' ? delta.content : undefined
    if (content && content.length > 0) yield* this._pushText('text', content)
    if (Array.isArray(delta.tool_calls)) {
      for (const fragment of delta.tool_calls) {
        if (fragment && typeof fragment === 'object') yield* this._pushToolFragment(fragment)
      }
    }
  }

  *_pushText(kind, text) {
    if (this.openText && this.openText.type !== kind) yield* this._closeOpenText()
    if (!this.openText) {
      const index = this.nextIndex++
      this.openText = { index, type: kind, text: '' }
      this.blockCount++
      this.markEmitted()
      yield { type: 'block-start', index, blockType: kind }
    }
    this.openText.text += text
    yield kind === 'text'
      ? { type: 'text-delta', index: this.openText.index, text }
      : { type: 'reasoning-delta', index: this.openText.index, text }
  }

  *_pushToolFragment(fragment) {
    const upstreamIndex = typeof fragment.index === 'number' ? fragment.index : this.tools.size
    let entry = this.tools.get(upstreamIndex)
    if (!entry) {
      entry = { dshIndex: this.nextIndex++, id: undefined, name: undefined, args: '', sent: 0, started: false }
      this.tools.set(upstreamIndex, entry)
    }
    if (typeof fragment.id === 'string' && fragment.id.length > 0 && entry.id === undefined) entry.id = fragment.id
    // 函数名：首片全量；重复相同值忽略（全量重发）；不同值视为增量拼接（分片发名）
    const name = typeof fragment.function?.name === 'string' && fragment.function.name.length > 0
      ? fragment.function.name
      : undefined
    if (name !== undefined) {
      entry.name = entry.name === undefined ? name : (name === entry.name ? entry.name : entry.name + name)
    }
    const argsDelta = typeof fragment.function?.arguments === 'string' ? fragment.function.arguments : ''
    if (argsDelta.length > 0) entry.args += argsDelta

    // entry.args 是完整累积串（block-end 原样带出）；entry.sent 记录已作为 delta 发出的长度
    if (!entry.started && entry.id !== undefined) {
      this.markEmitted()
      this.blockCount++
      yield { type: 'block-start', index: entry.dshIndex, blockType: 'tool-call' }
      entry.started = true
      if (entry.args.length > 0) {
        this.markEmitted()
        yield { type: 'tool-call-delta', index: entry.dshIndex, id: entry.id, ...(entry.name ? { name: entry.name } : {}), argumentsDelta: entry.args }
        entry.sent = entry.args.length
      }
    } else if (entry.started && argsDelta.length > 0) {
      this.markEmitted()
      yield { type: 'tool-call-delta', index: entry.dshIndex, id: entry.id, ...(entry.name ? { name: entry.name } : {}), argumentsDelta: argsDelta }
      entry.sent = entry.args.length
    }
  }

  *_closeOpenText() {
    if (!this.openText) return
    const { index, type, text } = this.openText
    this.openText = undefined
    yield { type: 'block-end', index, block: type === 'text' ? { type: 'text', text } : { type: 'reasoning', text } }
  }

  /**
   * 冲刷所有 open block、usage、finish。所有校验在任何 yield 之前：
   * 抛错时保证本翻译器尚未产出任何 chunk（上层可安全降级到下一档）。
   * - 无终态（无 finish_reason 且无 [DONE]）→ STREAM_CLOSED
   * - 非 max_tokens 收尾时工具参数必须是合法 JSON 对象（空串补 '{}'）→ 否则 MALFORMED_RESPONSE
   * - 正常终止但零内容 → EMPTY_RESPONSE（供链降级）
   */
  *end() {
    if (!this.sawTerminal) {
      throw new AttemptError('STREAM_CLOSED', '上游流未给出结束标记（无 finish_reason 也无 [DONE]）就关闭了连接')
    }
    if (this.finishReason !== 'length' && this.finishReason !== 'max_tokens') {
      for (const entry of this.tools.values()) {
        if (typeof entry.args !== 'string' || entry.args.trim().length === 0) {
          entry.args = '{}'
          continue
        }
        try {
          const parsed = JSON.parse(entry.args)
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('not a JSON object')
          }
        } catch {
          // 已对外开块的（带 tool_call_id）→ 可重试码（retry 层管重放）；
          // 未开块（无 id）→ MALFORMED_RESPONSE，链内直接降级不重试
          const code = entry.started ? 'INVALID_TOOL_ARGUMENTS' : 'MALFORMED_RESPONSE'
          throw new AttemptError(code, `工具 ${entry.name ?? entry.id ?? `#${entry.dshIndex}`} 的 arguments 不是完整 JSON 对象（可能被截断）：${truncate(entry.args)}`)
        }
      }
    }
    yield* this._closeOpenText()
    for (const entry of this.tools.values()) {
      if (!entry.started) {
        // 上游始终没给 id：用占位 id 收口（同一会话内自洽）
        const id = `mbtc_${entry.dshIndex}`
        this.markEmitted()
        this.blockCount++
        yield { type: 'block-start', index: entry.dshIndex, blockType: 'tool-call' }
        entry.started = true
        entry.id = id
      }
      const pending = entry.args.slice(entry.sent)
      if (pending.length > 0) {
        yield { type: 'tool-call-delta', index: entry.dshIndex, id: entry.id, ...(entry.name ? { name: entry.name } : {}), argumentsDelta: pending }
        entry.sent = entry.args.length
      }
      this.sawToolCalls = true
      yield { type: 'block-end', index: entry.dshIndex, block: { type: 'tool-call', id: entry.id, name: entry.name ?? 'unknown_tool', arguments: entry.args } }
    }
    if (this.blockCount === 0) {
      // 完整空响应：按 EMPTY_RESPONSE 失败，让上层降级到下一档
      throw new AttemptError('EMPTY_RESPONSE', '上游正常结束但没有任何内容块')
    }
    if (this.usage !== undefined) yield { type: 'usage', usage: this.usage }
    yield { type: 'finish', reason: mapFinishReason(this.finishReason, this.sawToolCalls) }
  }
}

function finishError(code, message) {
  return { type: 'finish', reason: { kind: 'error', failure: { message, code } } }
}

function truncate(text) {
  const s = String(text ?? '')
  return s.length > 300 ? `${s.slice(0, 300)}…` : s
}

/** 读响应体并封顶（超限即 cancel），返回文本。 */
async function readCapped(response, cap) {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const chunks = []
  let total = 0
  while (true) {
    const { value, done } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
    if (total >= cap) {
      void reader.cancel().catch(() => {})
      break
    }
  }
  return new TextDecoder().decode(concat(chunks))
}

function concat(chunks) {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.byteLength }
  return out
}

function describeChain(state, chainName) {
  const steps = usableSteps(state, chainName)
  if (steps.length === 0) return '未配置：先在 Model Butler 设置里配好厂商与模型'
  return steps.map((s) => `${s.providerId}/${s.model}`).join(' → ')
}

/** 给 HTTP 路由复用的最小探测请求（/test）。 */
export async function probeProviderChat({ baseUrl, apiKey, model, timeoutMs = 15_000, signal }) {
  const started = Date.now()
  const controller = new AbortController()
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
  try {
    const response = await fetch(`${trimBase(baseUrl)}/chat/completions`, {
      method: 'POST',
      headers: upstreamHeaders(apiKey, { stream: false }),
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 8,
        stream: false,
      }),
      signal: combined,
      redirect: 'error',
    })
    const latencyMs = Date.now() - started
    if (!response.ok) {
      const detail = redact(await readCapped(response, ERROR_BODY_CAP), apiKey)
      return { ok: false, latencyMs, error: `HTTP ${response.status}: ${truncate(detail)}` }
    }
    const text = await readCapped(response, 64 * 1024)
    let json
    try { json = JSON.parse(text) } catch {
      return { ok: false, latencyMs, error: '响应不是 JSON' }
    }
    const content = json?.choices?.[0]?.message?.content
    return {
      ok: true,
      latencyMs,
      model: typeof json?.model === 'string' ? json.model : model,
      ...(typeof content === 'string' && content.length > 0 ? { reply: content.slice(0, 120) } : {}),
    }
  } catch (error) {
    if (signal?.aborted) return { ok: false, latencyMs: Date.now() - started, error: '已取消' }
    return { ok: false, latencyMs: Date.now() - started, error: redact(errorMessage(error), apiKey) }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}

/** 给 HTTP 路由复用的模型发现（GET {baseUrl}/models）。 */
export async function discoverProviderModels({ baseUrl, apiKey, timeoutMs = 15_000, signal }) {
  const controller = new AbortController()
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
  const timer = setTimeout(() => controller.abort(new Error('timeout')), timeoutMs)
  try {
    const response = await fetch(`${trimBase(baseUrl)}/models`, {
      method: 'GET',
      headers: upstreamHeaders(apiKey, { stream: false }),
      signal: combined,
      redirect: 'error',
    })
    if (!response.ok) {
      const detail = redact(await readCapped(response, ERROR_BODY_CAP), apiKey)
      return { models: [], error: `HTTP ${response.status}: ${truncate(detail)}` }
    }
    const text = await readCapped(response, 2 * 1024 * 1024)
    let json
    try { json = JSON.parse(text) } catch {
      return { models: [], error: '响应不是 JSON' }
    }
    const models = parseModelsResponse(json)
    return { models: [...new Set(models)], error: models.length === 0 ? '响应里没有可识别的模型清单' : undefined }
  } catch (error) {
    if (signal?.aborted) return { models: [], error: '已取消' }
    return { models: [], error: redact(errorMessage(error), apiKey) }
  } finally {
    clearTimeout(timer)
    controller.abort()
  }
}
