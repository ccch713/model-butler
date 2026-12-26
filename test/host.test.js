import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ButlerAdapter, AttemptError, redact, attemptErrorCode } from '../src/adapter.js'
import { StateStore } from '../src/state.js'
import { registerRoutes } from '../src/http.js'
import { emptyState } from '../src/core.js'

// ---------------------------------------------------------------------------
// 假上游：按 model 名分发行为；默认回 '[<model>]ok'
// ---------------------------------------------------------------------------
const received = [] // {url, body}

const sse = (frames) => frames.map((f) => `data: ${JSON.stringify(f)}\n\n`).join('') + 'data: [DONE]\n\n'

const upstream = createServer((req, res) => {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'models endpoint broken' } }))
      return
    }
    if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end('nope'); return }
    const parsed = JSON.parse(body)
    received.push({ auth: req.headers.authorization, body: parsed })
    const model = parsed.model
    if (model === 'boom') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'upstream exploded' } }))
      return
    }
    if (model === 'ctxerr') {
      res.writeHead(400, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'This model\'s maximum context length is 4096 tokens' } }))
      return
    }
    if (model === 'strops') {
      if (parsed.stream_options) {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'Unknown field: stream_options' } }))
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse([{ choices: [{ delta: { content: `[${model}]ok` } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }]))
      return
    }
    if (model === 'keyleak') {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: `invalid credential ${req.headers.authorization ?? ''} rejected` } }))
      return
    }
    if (model === 'errev') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'hello' } }] })}\n\n`)
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ error: { message: `midstream oops ${req.headers.authorization ?? ''}` } })}\n\n`)
        res.end()
      }, 30)
      return
    }
    if (model === 'errev-first') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ error: { message: 'instant refuse' } })}\n\n`)
      return
    }
    if (model === 'eofcut') {
      // 干净 EOF：有内容、无 finish_reason、无 [DONE]
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse([{ choices: [{ delta: { content: 'partial' } }] }]).replace('data: [DONE]\n\n', ''))
      return
    }
    if (model === 'toolcut') {
      // 工具参数截断 + 正常 stop 收尾；无 id（参数只在缓冲区，尚未对外产出）→ 校验失败零产出可降级
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse([
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'fn', arguments: '{"a":' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]))
      return
    }
    if (model === 'toolcut-id') {
      // 带 id 的工具参数截断：块已对外开 → INVALID_TOOL_ARGUMENTS（可重试），不降级
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_x', function: { name: 'fn', arguments: '{"a":' } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'stop' }] },
      ]))
      return
    }
    if (model === 'donetail') {
      // [DONE] 无换行结尾 → tail 处理也要算终态，正常 finish
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(sse([{ choices: [{ delta: { content: `[${model}]ok` } }] }]).replace('data: [DONE]\n\n', '') + 'data: [DONE]')
      return
    }
    if (model === 'slow') {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'first' } }] })}\n\n`) // 无 [DONE]，挂住连接
      setTimeout(() => {
        if (!res.writableEnded) {
          res.write(sse([{ choices: [{ delta: { content: 'rest' } }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] }]))
          res.end()
        }
      }, 800)
      return
    }
    // 默认：文本回显 model 名
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sse([
      { choices: [{ delta: { content: `[${model}]ok` } }] },
      { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 } },
    ]))
  })
})
await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
const UPSTREAM_PORT = upstream.address().port
const BASE = `http://127.0.0.1:${UPSTREAM_PORT}/v1`
const KEY = 'sk-test-abc123XYZ'

test.after(() => { upstream.close() })

function makeAdapter(state, logger = undefined) {
  return new ButlerAdapter(async () => state, logger)
}

async function collect(iter) {
  const chunks = []
  for await (const c of iter) chunks.push(c)
  return chunks
}

// ---------------------------------------------------------------------------
// P0-1 方法面齐全
// ---------------------------------------------------------------------------
test('适配器方法面齐全（token-meter 无条件调用的两个方法都在）', async () => {
  const adapter = makeAdapter(emptyState())
  for (const method of ['providerInfo', 'providerRetryPolicy', 'imageRequestPricing', 'imageRequestTarget', 'listModels', 'resolveModel', 'prepareCall', 'stream']) {
    assert.equal(typeof adapter[method], 'function', `缺少方法 ${method}`)
  }
  assert.equal(adapter.imageRequestPricing('butler', 'standard'), undefined)
  const target = adapter.imageRequestTarget('butler', 'standard', { width: 100, height: 200, bytes: 1024 })
  assert.deepEqual(target, { width: 100, height: 200, maxImageBytes: 1024, imageTargetBytes: 1024 })
  const policy = adapter.providerRetryPolicy('butler')
  assert.equal(policy.mode, 'normal')
  assert.equal(policy.maxRetries, 1)
  assert.ok(policy.retryableCodes.includes('RATE_LIMIT'))
  assert.equal(typeof policy.initialDelayMs, 'number')
})

// ---------------------------------------------------------------------------
// P0-2 三种流终止失败（直接用假上游走完整 stream()）
// ---------------------------------------------------------------------------
test('上游 error 事件：有内容后 → 终结 error；无内容时 → 降级下一档', async () => {
  const state = {
    providers: [
      { id: 'a', name: 'A', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} },
      { id: 'b', name: 'B', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} },
    ],
    chains: { standard: [{ provider: 'a', model: 'errev' }, { provider: 'b', model: 'm-b' }], deep: [] },
    discounts: {},
  }
  const adapter = makeAdapter(state)
  const chunks = await collect(adapter.stream({ provider: 'butler', model: 'standard', messages: [] }))
  const finish = chunks.at(-1)
  assert.equal(finish.type, 'finish')
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'INVALID_RESPONSE')
  assert.ok(finish.reason.failure.message.includes('midstream oops'))
  assert.ok(finish.reason.failure.message.includes('***')) // R3-1 带内 error 脱敏（error 事件回显了 key）
  assert.ok(!finish.reason.failure.message.includes(KEY))

  // 无内容的 error 事件 → 降级到第二档成功
  const state2 = {
    ...state,
    chains: { standard: [{ provider: 'a', model: 'errev-first' }, { provider: 'b', model: 'm-b' }], deep: [] },
  }
  const adapter2 = makeAdapter(state2)
  const chunks2 = await collect(adapter2.stream({ provider: 'butler', model: 'standard', messages: [] }))
  assert.equal(chunks2.at(-1).reason.kind, 'stop')
  assert.equal(chunks2.find((c) => c.type === 'text-delta')?.text, '[m-b]ok')
})

test('干净 EOF 无 finish_reason/[DONE] → STREAM_CLOSED（有内容 → 终结 error 不降级）', async () => {
  const state = {
    providers: [{ id: 'a', name: 'A', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} }],
    chains: { standard: [{ provider: 'a', model: 'eofcut' }, { provider: 'a', model: 'm-ok' }], deep: [] },
    discounts: {},
  }
  const adapter = makeAdapter(state)
  const chunks = await collect(adapter.stream({ provider: 'butler', model: 'standard', messages: [] }))
  const finish = chunks.at(-1)
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'STREAM_CLOSED')
  // 已产出内容（partial delta）→ 不降级，第二档未尝试
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'partial'))
})

test('工具参数截断（非 max_tokens 收尾）→ MALFORMED_RESPONSE，零产出可降级', async () => {
  const state = {
    providers: [
      { id: 'a', name: 'A', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} },
      { id: 'b', name: 'B', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} },
    ],
    chains: { standard: [{ provider: 'a', model: 'toolcut' }, { provider: 'b', model: 'm-b' }], deep: [] },
    discounts: {},
  }
  const logs = []
  const chunks = await collect(makeAdapter(state, { info: (...a) => logs.push(a.join(' ')) }).stream({ provider: 'butler', model: 'standard', messages: [] }))
  // 第一档零产出（参数只在缓冲区）→ 降级第二档成功
  assert.equal(chunks.find((c) => c.type === 'text-delta')?.text, '[m-b]ok')
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.ok(logs.some((l) => l.includes('MALFORMED_RESPONSE') && l.includes('a/toolcut')), logs)
})

test('带 id 的工具参数截断 → INVALID_TOOL_ARGUMENTS（可重试码），已产出不降级', async () => {
  const state = {
    providers: [
      { id: 'a', name: 'A', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} },
      { id: 'b', name: 'B', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} },
    ],
    chains: { standard: [{ provider: 'a', model: 'toolcut-id' }, { provider: 'b', model: 'm-b' }], deep: [] },
    discounts: {},
  }
  const adapter = makeAdapter(state)
  const chunks = await collect(adapter.stream({ provider: 'butler', model: 'standard', messages: [] }))
  const finish = chunks.at(-1)
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'INVALID_TOOL_ARGUMENTS')
  // 带 id 已开块 → 有产出 → 不降级（第二档没试）
  assert.ok(!chunks.some((c) => c.type === 'text-delta' && c.text === '[m-b]ok'))
  // 该码在 providerRetryPolicy 的 retryableCodes 里（retry 层可重试）
  assert.ok(adapter.providerRetryPolicy().retryableCodes.includes('INVALID_TOOL_ARGUMENTS'))
})

test('[DONE] 无换行尾 → tail 处理也算终态，正常 finish', async () => {
  const state = {
    providers: [{ id: 'a', name: 'A', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} }],
    chains: { standard: [{ provider: 'a', model: 'donetail' }], deep: [] },
    discounts: {},
  }
  const chunks = await collect(makeAdapter(state).stream({ provider: 'butler', model: 'standard', messages: [] }))
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(chunks.find((c) => c.type === 'text-delta')?.text, '[donetail]ok')
})

// ---------------------------------------------------------------------------
// P1-4 上下文超限分类 + resolveModel context
// ---------------------------------------------------------------------------
test('上下文严格分类 + resolveModel 取链上已知最短板（含 * 通配）', async () => {
  // 严格正则：命中
  assert.equal(attemptErrorCode(400, 'This model\'s maximum context length is 4096 tokens'), 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(attemptErrorCode(413, '上下文长度超限'), 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(attemptErrorCode(400, 'prompt 超长，请精简后重试'), 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(attemptErrorCode(400, 'exceeded model token limit'), 'CONTEXT_WINDOW_EXCEEDED')
  assert.equal(attemptErrorCode(400, 'context_length_exceeded'), 'CONTEXT_WINDOW_EXCEEDED')
  // 宽匹配已删：参数校验类文案不再误判
  assert.equal(attemptErrorCode(400, 'string too long. Expected a string with maximum length 64'), 'HTTP_400')
  assert.equal(attemptErrorCode(413, '请求上下文超限'), 'HTTP_413')
  assert.equal(attemptErrorCode(400, 'bad json'), 'HTTP_400')

  const state = {
    providers: [
      { id: 'a', name: 'A', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: { 'm-a': 32768 } },
      { id: 'b', name: 'B', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: { 'm-b': 8192 } },
    ],
    chains: { standard: [{ provider: 'a', model: 'm-a' }, { provider: 'b', model: 'm-b' }], deep: [] },
    discounts: {},
  }
  const adapter = makeAdapter(state)
  const info = await adapter.resolveModel('butler', 'standard')
  assert.deepEqual(info.context, { contextWindow: 8192 })

  // '*' 通配：型号未声明的档按通配值参与取最小
  const wildcard = { ...state, providers: [state.providers[0], { ...state.providers[1], contextWindows: { '*': 8192 } }] }
  assert.deepEqual((await makeAdapter(wildcard).resolveModel('butler', 'standard')).context, { contextWindow: 8192 })
  // 未声明档不抬高最小值：b 完全无声明 → 仍取 a 的 32768
  const noDecl = { ...state, providers: [state.providers[0], { ...state.providers[1], contextWindows: {} }] }
  assert.deepEqual((await makeAdapter(noDecl).resolveModel('butler', 'standard')).context, { contextWindow: 32768 })
  // 全未知 → 不声明 context
  const none = { ...state, providers: state.providers.map((p) => ({ ...p, contextWindows: {} })) }
  assert.equal((await makeAdapter(none).resolveModel('butler', 'standard')).context, undefined)

  // 请求带上下文文案的 400 → 链终结时 code 为 CONTEXT_WINDOW_EXCEEDED
  const state2 = { ...state, chains: { standard: [{ provider: 'a', model: 'ctxerr' }], deep: [] } }
  const chunks = await collect(makeAdapter(state2).stream({ provider: 'butler', model: 'standard', messages: [] }))
  assert.equal(chunks.at(-1).reason.failure.code, 'CONTEXT_WINDOW_EXCEEDED')
})

// ---------------------------------------------------------------------------
// P1-8 apiKey 脱敏
// ---------------------------------------------------------------------------
test('错误体回显 apiKey → 消息里只剩 ***', async () => {
  assert.equal(redact('key sk-test-abc123XYZ bad', 'sk-test-abc123XYZ'), 'key *** bad')
  assert.equal(redact('no key here', 'sk-test-abc123XYZ'), 'no key here')
  const state = {
    providers: [{ id: 'a', name: 'A', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} }],
    chains: { standard: [{ provider: 'a', model: 'keyleak' }], deep: [] },
    discounts: {},
  }
  const chunks = await collect(makeAdapter(state).stream({ provider: 'butler', model: 'standard', messages: [] }))
  const message = chunks.at(-1).reason.failure.message
  assert.ok(message.includes('***'))
  assert.ok(!message.includes(KEY))
})

// ---------------------------------------------------------------------------
// P1-9 优惠时段自动路由（stream 层）
// ---------------------------------------------------------------------------
test('优惠时段内折扣档提前尝试；零长窗口（永不含当前）保持原序', async () => {
  const mkProvider = (id) => ({ id, name: id.toUpperCase(), baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} })
  const mkState = (discounts) => ({
    providers: [mkProvider('a'), mkProvider('b')],
    chains: { standard: [{ provider: 'a', model: 'm-a' }, { provider: 'b', model: 'm-b' }], deep: [] },
    discounts,
  })
  // 构造"必然命中当前时刻"的窗口 [now-2min, now+28min)：跨分钟/跨零点都稳
  const cur = new Date().getHours() * 60 + new Date().getMinutes()
  const fmt = (m) => `${String(Math.floor((m % 1440) / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`
  const activeWindow = [{ start: fmt(cur - 2 + 1440), end: fmt(cur + 28), pct: 50 }]
  const neverWindow = [{ start: '12:00', end: '12:00', pct: 50 }] // start==end → 恒不命中

  const hit = await collect(makeAdapter(mkState({ 'b::m-b': activeWindow })).stream({ provider: 'butler', model: 'standard', messages: [] }))
  assert.equal(hit.find((c) => c.type === 'text-delta')?.text, '[m-b]ok')

  const miss = await collect(makeAdapter(mkState({ 'b::m-b': neverWindow })).stream({ provider: 'butler', model: 'standard', messages: [] }))
  assert.equal(miss.find((c) => c.type === 'text-delta')?.text, '[m-a]ok')
})

// ---------------------------------------------------------------------------
// P1-10 adapter.stream() 四情形（降级 / abort / stream_options 重试 / 全失败）
// ---------------------------------------------------------------------------
test('第一档 500 → 降级第二档 SSE 成功', async () => {
  const state = {
    providers: [
      { id: 'a', name: 'A', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} },
      { id: 'b', name: 'B', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} },
    ],
    chains: { standard: [{ provider: 'a', model: 'boom' }, { provider: 'b', model: 'm-b' }], deep: [] },
    discounts: {},
  }
  const chunks = await collect(makeAdapter(state).stream({ provider: 'butler', model: 'standard', messages: [] }))
  const types = chunks.map((c) => c.type)
  assert.deepEqual(types, ['block-start', 'text-delta', 'block-end', 'usage', 'finish'])
  assert.equal(chunks[1].text, '[m-b]ok')
  assert.deepEqual(chunks.at(-1).reason, { kind: 'stop' })
})

test('abort：取消后终结 aborted，不再产出内容', async () => {
  const state = {
    providers: [{ id: 'a', name: 'A', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} }],
    chains: { standard: [{ provider: 'a', model: 'slow' }], deep: [] },
    discounts: {},
  }
  const controller = new AbortController()
  const iter = makeAdapter(state).stream({ provider: 'butler', model: 'standard', messages: [], signal: controller.signal })
  const first = await iter.next()
  assert.equal(first.value.type, 'block-start')
  const second = await iter.next()
  assert.equal(second.value.type, 'text-delta')
  controller.abort() // 上游此刻仍挂住连接 → 下一次 read 被 abort
  const third = await iter.next()
  assert.equal(third.value.type, 'finish')
  assert.equal(third.value.reason.kind, 'aborted')
  const fourth = await iter.next()
  assert.ok(fourth.done)
  await iter.return?.()
})

test('stream_options 被 400 拒 → 同档去参重试成功（共两次请求，第二次无 stream_options）', async () => {
  received.length = 0
  const state = {
    providers: [{ id: 'a', name: 'A', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} }],
    chains: { standard: [{ provider: 'a', model: 'strops' }], deep: [] },
    discounts: {},
  }
  const chunks = await collect(makeAdapter(state).stream({ provider: 'butler', model: 'standard', messages: [] }))
  assert.equal(chunks.at(-1).reason.kind, 'stop')
  assert.equal(chunks.find((c) => c.type === 'text-delta')?.text, '[strops]ok')
  const mine = received.filter((r) => r.body?.model === 'strops')
  assert.equal(mine.length, 2)
  assert.ok(mine[0].body.stream_options)
  assert.equal(mine[1].body.stream_options, undefined)
})

test('全部档位失败 → error finish 带最后一档 code', async () => {
  const state = {
    providers: [{ id: 'a', name: 'A', baseUrl: BASE, apiKey: KEY, models: [], contextWindows: {} }],
    chains: { standard: [{ provider: 'a', model: 'boom' }], deep: [] },
    discounts: {},
  }
  const chunks = await collect(makeAdapter(state).stream({ provider: 'butler', model: 'standard', messages: [] }))
  const finish = chunks.at(-1)
  assert.equal(finish.reason.kind, 'error')
  assert.equal(finish.reason.failure.code, 'SERVER')
  assert.ok(finish.reason.failure.message.includes('所有档位均失败'))
})

// ---------------------------------------------------------------------------
// StateStore：损坏文件保护（P1-7）
// ---------------------------------------------------------------------------
test('state.json 损坏 → 改名 .corrupt-<ts> 并抛错；消息不带本机路径、warn 恰一次；之后按空状态', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mb-corrupt-'))
  const path = join(dir, 'state.json')
  const warns = []
  try {
    await writeFile(path, '{ not json !!!', 'utf8')
    const store = new StateStore(path, { warn: (...a) => warns.push(a.join(' ')) })
    const error = await store.get().then(() => null, (e) => e)
    assert.match(error.message, /不是合法 JSON/)
    assert.ok(!error.message.includes(dir), '对外错误消息不得携带本机备份路径')
    assert.ok(!error.message.includes('corrupt-'), '对外错误消息不得携带备份文件名')
    assert.equal(warns.length, 1, `warn 恰一次: ${JSON.stringify(warns)}`)
    assert.ok(warns[0].includes('corrupt-'), '备份路径只进日志')
    const files = await readdir(dir)
    assert.ok(files.some((f) => f.startsWith('state.json.corrupt-')), `应有 corrupt 备份: ${files}`)
    const backup = files.find((f) => f.startsWith('state.json.corrupt-'))
    assert.equal(await readFile(join(dir, backup), 'utf8'), '{ not json !!!') // 现场保留
    assert.deepEqual(await store.get(), emptyState()) // 原文件已移走 → 第二次访问空状态，不再 warn
    assert.equal(warns.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// HTTP 路由（mock webServer ctx + 真 http server）（P0-3 / P1-6 / P1-10）
// ---------------------------------------------------------------------------
const routes = []
const mbCtx = {
  logger: { info: () => {}, warn: () => {} },
  effect: (fn) => fn(), // mock：立即执行注册，返回其结果（disposer）
  webServer: { register: (route) => { routes.push(route); return () => {} } },
}
const storePath = join(await mkdtemp(join(tmpdir(), 'mb-routes-')), 'state.json')
const store = new StateStore(storePath)
registerRoutes(mbCtx, store)
const mbHost = createServer(async (req, res) => {
  const path = new URL(req.url, 'http://x').pathname
  const hit = routes.find((r) => r.kind === 'exact' ? r.path === path : path === r.path || path.startsWith(`${r.path}/`))
  if (!hit) { res.writeHead(404); res.end('no route'); return }
  await hit.handler(req, res, undefined)
})
await new Promise((r) => mbHost.listen(0, '127.0.0.1', r))
const MB = `http://127.0.0.1:${mbHost.address().port}/api/model-butler`
test.after(() => { mbHost.close(); rm(join(storePath, '..'), { recursive: true, force: true }).catch(() => {}) })

async function call(method, path, body) {
  const response = await fetch(`${MB}${path}`, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json
  try { json = JSON.parse(text) } catch { json = text }
  return { status: response.status, json }
}

test('路由：GET /state 空状态 200', async () => {
  const r = await call('GET', '/state')
  assert.equal(r.status, 200)
  assert.deepEqual(r.json, { providers: [], chains: { standard: [], deep: [] }, discounts: {} })
})

test('路由：中文厂商撞 slug → 自动后缀不覆盖（智谱 → provider，硅基流动 → provider-2）', async () => {
  const r1 = await call('POST', '/providers', { name: '智谱', baseUrl: BASE, apiKey: KEY })
  assert.equal(r1.status, 200)
  assert.equal(r1.json.id, 'provider')
  const r2 = await call('POST', '/providers', { name: '硅基流动', baseUrl: BASE, apiKey: KEY })
  assert.equal(r2.json.id, 'provider-2')
  const r3 = await call('GET', '/state')
  assert.deepEqual(r3.json.providers.map((p) => p.id), ['provider', 'provider-2'])
})

test('路由：换 baseUrl 不带 apiKey → 400；带上 → 成功', async () => {
  const created = await call('POST', '/providers', { id: 'swap-base', name: 'Swap', baseUrl: 'https://old.example.com/v1', apiKey: 'k-swap' })
  assert.equal(created.status, 200)
  const denied = await call('POST', '/providers', { id: 'swap-base', name: 'Swap', baseUrl: 'https://new.example.com/v1' })
  assert.equal(denied.status, 400)
  assert.equal(denied.json.code, 'INVALID_REQUEST')
  const ok = await call('POST', '/providers', { id: 'swap-base', name: 'Swap', baseUrl: 'https://new.example.com/v1', apiKey: 'k-swap-2' })
  assert.equal(ok.status, 200)
  const got = await call('GET', '/providers/swap-base')
  assert.equal(got.json.baseUrl, 'https://new.example.com/v1')
  assert.equal(got.json.hasKey, true)
})

test('路由：PUT /discounts 非法 key → 400 + INVALID_REQUEST；discover 上游 500 → 502', async () => {
  const bad = await call('PUT', '/discounts', { key: 'no-double-colon', windows: [] })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.code, 'INVALID_REQUEST')
  const badWindows = await call('PUT', '/discounts', { key: 'a::b', windows: 'nope' })
  assert.equal(badWindows.status, 400)

  await call('POST', '/providers', { id: 'dead-up', name: 'DeadUp', baseUrl: BASE, apiKey: KEY })
  const disc = await call('POST', '/providers/dead-up/discover')
  assert.equal(disc.status, 502)
  assert.ok(disc.json.error.includes('models endpoint broken'))
  // 缺 apiKey → 400
  await call('POST', '/providers', { id: 'nokey', name: 'NoKey', baseUrl: BASE })
  const nokey = await call('POST', '/providers/nokey/discover')
  assert.equal(nokey.status, 400)
})

test('路由：chains 引用未知 provider → 400；未知路径 → 404', async () => {
  const bad = await call('PUT', '/chains', { standard: [{ provider: 'ghost', model: 'm' }], deep: [] })
  assert.equal(bad.status, 400)
  assert.equal(bad.json.code, 'INVALID_REQUEST')
  const notFound = await call('GET', '/nope')
  assert.equal(notFound.status, 404)
})
