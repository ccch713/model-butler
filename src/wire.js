/**
 * Model Butler — OpenAI chat-completions 线格式：请求构造 + 响应翻译。
 *
 * 翻译目标是 DSH 的 StreamChunk 协议（见 @deepseek-ai/dsh-llm types.d.ts）：
 * - block-start / (text|reasoning|tool-call)-delta / block-end / usage / finish
 * - usage 先于 finish；finish 之后再不发任何 chunk
 * - 工具参数是 raw JSON string，流式片段走 argumentsDelta
 * - block index 按首次出现顺序分配，同一 block 的所有 delta 复用同一 index
 */

const USER_AGENT = 'model-butler/0.1.0 (+https://github.com/ccch713/model-butler)'

/** 把 DSH GenerateOptions.messages 转成 OpenAI chat messages（MVP：文本 + 工具调用）。 */
export function toOpenAiMessages(options = {}) {
  const out = []
  if (typeof options.system === 'string' && options.system.length > 0) {
    out.push({ role: 'system', content: options.system })
  }
  for (const message of options.messages ?? []) {
    if (!message || typeof message !== 'object') continue
    switch (message.role) {
      case 'system': {
        const text = joinText(message.content)
        if (text.length > 0) out.push({ role: 'system', content: text })
        break
      }
      case 'developer': {
        // OpenAI-compat 兼容面普遍不认 developer 角色，降级为 system；工具增删块跳过
        const text = joinText(message.content)
        if (text.length > 0) out.push({ role: 'system', content: text })
        break
      }
      case 'user': {
        out.push({ role: 'user', content: userContent(message.content) })
        break
      }
      case 'assistant': {
        const text = joinText(message.content)
        const toolCalls = (message.content ?? [])
          .filter((b) => b?.type === 'tool-call' && typeof b.id === 'string' && typeof b.name === 'string')
          .map((b) => ({ id: b.id, type: 'function', function: { name: b.name, arguments: typeof b.arguments === 'string' ? b.arguments : '' } }))
        if (toolCalls.length > 0) {
          out.push({ role: 'assistant', content: text.length > 0 ? text : null, tool_calls: toolCalls })
        } else {
          out.push({ role: 'assistant', content: text })
        }
        break
      }
      case 'tool': {
        const text = joinText(message.content)
        out.push({
          role: 'tool',
          tool_call_id: typeof message.toolCallId === 'string' ? message.toolCallId : '',
          content: text,
          ...(message.isError === true ? {} : {}),
        })
        break
      }
      default:
        break // 未知角色跳过（merge-extensible 词汇表）
    }
  }
  return out
}

function joinText(blocks) {
  return (blocks ?? [])
    .filter((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
}

function userContent(blocks) {
  const parts = []
  for (const b of blocks ?? []) {
    if (!b || typeof b !== 'object') continue
    if (b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
    else if (b.type === 'image') parts.push('[图片已省略]')
    else if (b.type === 'file') parts.push('[文件已省略]')
    // 其余块类型对上游不可见
  }
  return parts.join('')
}

/** 构造 chat/completions 请求体。includeUsage=false 时不下发 stream_options（严格网关兼容）。 */
export function buildChatBody(options = {}, { model, stream, includeUsage = true }) {
  const body = { model, stream }
  const messages = toOpenAiMessages(options)
  if (messages.length > 0) body.messages = messages
  if (typeof options.maxTokens === 'number' && Number.isFinite(options.maxTokens) && options.maxTokens > 0) {
    body.max_tokens = Math.floor(options.maxTokens)
  }
  if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) {
    body.temperature = options.temperature
  }
  if (Array.isArray(options.stop) && options.stop.length > 0) body.stop = options.stop
  if (Array.isArray(options.tools) && options.tools.length > 0) {
    body.tools = options.tools
      .filter((t) => t && typeof t.name === 'string')
      .map((t) => ({ type: 'function', function: { name: t.name, description: typeof t.description === 'string' ? t.description : '', parameters: t.parameters ?? { type: 'object', properties: {} } } }))
  }
  if (stream && includeUsage) body.stream_options = { include_usage: true }
  return body
}

export function upstreamHeaders(apiKey, extra = {}) {
  return {
    'content-type': 'application/json',
    accept: streamAccept(extra.stream),
    'user-agent': USER_AGENT,
    ...(typeof apiKey === 'string' && apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
  }
}

function streamAccept(stream) {
  return stream === true ? 'text/event-stream' : 'application/json'
}

/** OpenAI usage → DSH TokenUsage（输入扣掉缓存命中部分）。 */
export function mapUsage(usage) {
  if (!usage || typeof usage !== 'object') return undefined
  const prompt = toNum(usage.prompt_tokens)
  const completion = toNum(usage.completion_tokens)
  if (prompt === undefined && completion === undefined) return undefined
  const cached = toNum(usage.prompt_tokens_details?.cached_tokens) ?? toNum(usage.prompt_cache_hit_tokens)
  const input = prompt !== undefined && cached !== undefined ? Math.max(prompt - cached, 0) : prompt
  const out = {
    inputTokens: input ?? 0,
    outputTokens: completion ?? 0,
  }
  const total = toNum(usage.total_tokens)
  if (total !== undefined) out.totalTokens = total
  if (cached !== undefined && cached > 0) out.cacheReadTokens = cached
  const reasoning = toNum(usage.completion_tokens_details?.reasoning_tokens)
  if (reasoning !== undefined && reasoning > 0) out.reasoningTokens = reasoning
  return out
}

function toNum(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined
}

/** OpenAI finish_reason → DSH FinishReason。content_filter 映射成 error（带 failure），不伪装成正常 stop。 */
export function mapFinishReason(reason, sawToolCalls) {
  switch (reason) {
    case 'length': return { kind: 'max-tokens' }
    case 'tool_calls': case 'function_call': return { kind: 'tool-calls' }
    case 'content_filter':
      return { kind: 'error', failure: { message: '上游内容过滤拦截了本次输出（content_filter）', code: 'CONTENT_REFUSED' } }
    default: return sawToolCalls ? { kind: 'tool-calls' } : { kind: 'stop' }
  }
}

/** 从 /models 响应提取模型 id 清单，兼容 data[].id / models[].name / 裸数组等形态。 */
export function parseModelsResponse(raw) {
  const collect = (list) => {
    const ids = []
    for (const item of list ?? []) {
      if (typeof item === 'string' && item.length > 0) { ids.push(item); continue }
      if (item && typeof item === 'object') {
        const id = typeof item.id === 'string' && item.id.length > 0
          ? item.id
          : typeof item.name === 'string' && item.name.length > 0 ? item.name : undefined
        if (id) ids.push(id)
      }
    }
    return ids
  }
  if (Array.isArray(raw)) return collect(raw)
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.data)) return collect(raw.data)
    if (Array.isArray(raw.models)) return collect(raw.models)
    if (Array.isArray(raw.model)) return collect(raw.model)
  }
  return []
}

/**
 * 流式 SSE 逐行解码器：feed(text) → {events: [json], done: boolean}。
 * 由调用方按数据到达喂入；只认 "data:" 行，'[DONE]' 触发 done。
 */
export class SseDecoder {
  constructor() {
    this.buffer = ''
    this.done = false
  }

  /** @returns {{events: object[], done: boolean}} */
  feed(text) {
    const events = []
    if (this.done) return { events, done: true }
    this.buffer += text
    let idx
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx).replace(/\r$/, '')
      this.buffer = this.buffer.slice(idx + 1)
      const event = this._line(line)
      if (event) events.push(event)
      if (this.done) break
    }
    return { events, done: this.done }
  }

  /** 流结束：处理残余未换行的 tail。 */
  end() {
    const events = []
    if (!this.done && this.buffer.length > 0) {
      const event = this._line(this.buffer.replace(/\r$/, ''))
      if (event) events.push(event)
      this.buffer = ''
    }
    return { events, done: this.done }
  }

  _line(line) {
    if (this.done) return undefined
    if (line.length === 0 || line.startsWith(':')) return undefined // 空行 / 注释
    if (!line.startsWith('data:')) return undefined // event:/id:/retry: 及未知字段忽略
    const payload = line.slice(5).trim()
    if (payload === '[DONE]') { this.done = true; return undefined }
    if (payload.length === 0) return undefined
    try { return JSON.parse(payload) } catch { return undefined } // 单行坏 JSON 跳过，不断流
  }
}
