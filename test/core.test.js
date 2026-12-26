import test from 'node:test'
import assert from 'node:assert/strict'
import {
  emptyState,
  normalizeState,
  normalizeProvider,
  usableSteps,
  inDiscountWindow,
  discountFor,
  prioritizeByDiscount,
  slugify,
  maskKey,
  normalizeWindows,
} from '../src/core.js'
import { StateStore } from '../src/state.js'
import { StreamTranslator } from '../src/adapter.js'
import { mkdtemp, writeFile, readFile, stat, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function collect(gen) {
  const out = []
  for (const chunk of gen) out.push(chunk)
  return out
}

test('normalizeState：脏输入兜底为空状态，合法数据保留', () => {
  for (const bad of [undefined, null, 42, 'x', [], { providers: 'nope' }]) {
    const state = normalizeState(bad)
    assert.deepEqual(state, emptyState())
  }

  const state = normalizeState({
    providers: [
      { id: 'minimax', name: 'MiniMax', baseUrl: 'https://api.minimaxi.com/v1/', apiKey: 'k1', models: ['m1', 42, 'm2'] },
      { id: '', name: 'bad' },
      null,
    ],
    chains: {
      standard: [{ provider: 'minimax', model: 'm1' }, { provider: 'ghost', model: 'x' }, 'junk'],
      deep: 'not-an-array',
    },
    discounts: { 'minimax::m1': [{ start: '00:30', end: '08:30', pct: 50 }, 'junk'], bad: [] },
  })
  assert.equal(state.providers.length, 1)
  assert.equal(state.providers[0].baseUrl, 'https://api.minimaxi.com/v1/') // 保留原样；归一在路由层
  assert.deepEqual(state.providers[0].models, ['m1', 'm2'])
  assert.deepEqual(state.chains.standard, [{ provider: 'minimax', model: 'm1' }]) // ghost 引用被剪掉
  assert.deepEqual(state.chains.deep, [])
  assert.deepEqual(state.discounts['minimax::m1'], [{ start: '00:30', end: '08:30', pct: 50 }])
  assert.ok(!('bad' in state.discounts))
})

test('usableSteps：链选择跳过未知 provider 与无 apiKey 档，保序', () => {
  const state = normalizeState({
    providers: [
      { id: 'a', name: 'A', baseUrl: 'https://a/v1', apiKey: 'k-a' },
      { id: 'b', name: 'B', baseUrl: 'https://b/v1', apiKey: '' },
    ],
    chains: { standard: [{ provider: 'a', model: 'm-a' }, { provider: 'b', model: 'm-b' }, { provider: 'ghost', model: 'm-g' }], deep: [] },
  })
  const steps = usableSteps(state, 'standard')
  assert.deepEqual(steps.map((s) => s.providerId), ['a'])
  assert.equal(steps[0].model, 'm-a')
  assert.deepEqual(usableSteps(state, 'deep'), [])
  assert.deepEqual(usableSteps(state, 'unknown-chain'), [])
})

test('inDiscountWindow：普通窗口左闭右开，跨零点 wrap', () => {
  const windows = [{ start: '00:30', end: '08:30', pct: 50 }]
  const at = (h, m) => new Date(2026, 11, 26, h, m)
  assert.deepEqual(inDiscountWindow(windows, at(0, 30)), { start: '00:30', end: '08:30', pct: 50 }) // 起点含
  assert.deepEqual(inDiscountWindow(windows, at(8, 29)), { start: '00:30', end: '08:30', pct: 50 })
  assert.equal(inDiscountWindow(windows, at(8, 30)), null) // 终点不含
  assert.equal(inDiscountWindow(windows, at(23, 59)), null)
  assert.equal(inDiscountWindow(windows, at(0, 29)), null)

  const overnight = [{ start: '22:00', end: '02:00', pct: 30 }]
  assert.deepEqual(inDiscountWindow(overnight, at(23, 0)), { start: '22:00', end: '02:00', pct: 30 })
  assert.deepEqual(inDiscountWindow(overnight, at(1, 59)), { start: '22:00', end: '02:00', pct: 30 })
  assert.equal(inDiscountWindow(overnight, at(2, 0)), null)
  assert.equal(inDiscountWindow(overnight, at(12, 0)), null)

  assert.equal(inDiscountWindow([{ start: 'bad', end: '08:30' }], at(3, 0)), null)
  assert.equal(inDiscountWindow('not-array', at(3, 0)), null)
  assert.deepEqual(normalizeWindows([{ start: '9:05', end: '10:00', pct: 20 }]), [{ start: '9:05', end: '10:00', pct: 20 }])
  assert.deepEqual(normalizeWindows([{ start: '9:5', end: '10:00', pct: 20 }]), []) // 分钟一位数非法
})

test('discountFor / slugify / maskKey / contextWindows', () => {
  const state = { discounts: { 'minimax::m1': [{ start: '00:00', end: '23:59', pct: 50 }] } }
  assert.equal(discountFor(state, 'minimax', 'm1')?.pct, 50)
  assert.equal(discountFor(state, 'minimax', 'other'), null)

  assert.equal(slugify('MiniMax 中文!'), 'minimax')
  assert.equal(slugify('  GLM -- 开放平台 '), 'glm')
  assert.equal(slugify('!!!'), 'provider')

  const provider = normalizeProvider({ id: 'p', name: 'P', baseUrl: 'https://x/v1', contextWindows: { 'm1': 65536, bad: 0, neg: -1, frac: 1.5 } })
  assert.deepEqual(provider.contextWindows, { m1: 65536 })
})

test('prioritizeByDiscount：命中提前保序，未命中随后保序，跨零点命中', () => {
  const mk = (id) => ({ providerId: id, provider: { id }, model: 'm' })
  const a = mk('a'); const b = mk('b'); const c = mk('c')
  const discounts = {
    'b::m': [{ start: '00:30', end: '08:30', pct: 50 }],
    'c::m': [{ start: '22:00', end: '02:00', pct: 30 }],
  }
  // 01:00：b 命中、c 命中（跨零点 22:00-02:00 含 01:00）→ b、c 提前，a 随后；b/c 相对原序保持
  const at1 = new Date(2026, 11, 26, 1, 0)
  assert.deepEqual(prioritizeByDiscount([a, b, c], discounts, at1).map((s) => s.providerId), ['b', 'c', 'a'])
  // 03:00：只有 b 命中（c 的窗口 02:00 已结束）→ b 提前
  const at3 = new Date(2026, 11, 26, 3, 0)
  assert.deepEqual(prioritizeByDiscount([a, b, c], discounts, at3).map((s) => s.providerId), ['b', 'a', 'c'])
  // 12:00：都不命中 → 原顺序
  const at12 = new Date(2026, 11, 26, 12, 0)
  assert.deepEqual(prioritizeByDiscount([a, b, c], discounts, at12).map((s) => s.providerId), ['a', 'b', 'c'])
  // 23:30：只有 c 命中 → c 提前
  const at23 = new Date(2026, 11, 26, 23, 30)
  assert.deepEqual(prioritizeByDiscount([a, b, c], discounts, at23).map((s) => s.providerId), ['c', 'a', 'b'])
  // 同权保序：两个都命中
  const discounts2 = { 'a::m': [{ start: '00:00', end: '23:59', pct: 10 }], 'c::m': [{ start: '00:00', end: '23:59', pct: 10 }] }
  assert.deepEqual(prioritizeByDiscount([a, b, c], discounts2, at12).map((s) => s.providerId), ['a', 'c', 'b'])

  assert.equal(maskKey(''), '')
  assert.equal(maskKey('short'), '*****')
  assert.equal(maskKey('123456789012'), '************') // 12 位全遮
  const masked = maskKey('sk-1234567890abcdef') // 19 位只露尾 4
  assert.equal(masked, '***************cdef')
  assert.ok(!masked.includes('sk-1'))
})

test('StateStore：读不到=空状态；update 原子落盘且 chmod 600', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'mb-test-'))
  const path = join(dir, 'nested', 'state.json')
  try {
    const store = new StateStore(path)
    assert.deepEqual(await store.get(), emptyState())

    await store.update((s) => {
      s.providers.push({ id: 'p1', name: 'P1', baseUrl: 'https://x/v1', api: 'openai-completions', apiKey: 'secret', models: ['m'] })
      s.chains.standard.push({ provider: 'p1', model: 'm' })
      s.discounts['p1::m'] = [{ start: '00:30', end: '08:30', pct: 50 }]
      return s
    })

    const st = await stat(path)
    assert.equal(st.mode & 0o777, 0o600)
    const raw = JSON.parse(await readFile(path, 'utf8'))
    assert.equal(raw.providers[0].apiKey, 'secret')
    assert.deepEqual(await store.get(), raw) // 缓存读回一致

    // 并发 update 串行化：两个都生效
    await Promise.all([
      store.update((s) => { s.chains.deep.push({ provider: 'p1', model: 'm' }); return s }),
      store.update((s) => { s.providers[0].models.push('m2'); return s }),
    ])
    const final = await store.get()
    assert.equal(final.chains.deep.length, 1)
    assert.deepEqual(final.providers[0].models, ['m', 'm2'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('StreamTranslator：文本 + usage + finish 协议顺序（usage 先于 finish，finish 后无输出）', () => {
  const t = new StreamTranslator('m')
  const chunks = [
    ...collect(t.push({ choices: [{ delta: { content: '你' } }] })),
    ...collect(t.push({ choices: [{ delta: { content: '好' } }] })),
    ...collect(t.push({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, prompt_tokens_details: { cached_tokens: 4 } } })),
    ...collect(t.end()),
  ]
  assert.deepEqual(chunks.map((c) => c.type), ['block-start', 'text-delta', 'text-delta', 'block-end', 'usage', 'finish'])
  assert.equal(chunks[0].blockType, 'text')
  assert.equal(chunks[0].index, chunks[1].index)
  assert.equal(chunks[2].text, '好')
  assert.deepEqual(chunks[3].block, { type: 'text', text: '你好' })
  assert.equal(chunks[4].usage.inputTokens, 6) // 10 - 4 缓存
  assert.equal(chunks[4].usage.cacheReadTokens, 4)
  assert.equal(chunks[4].usage.outputTokens, 3)
  assert.equal(chunks[4].usage.totalTokens, 13)
  assert.deepEqual(chunks[5].reason, { kind: 'stop' })
})

test('StreamTranslator：工具调用晚到 id / 多工具 / finish tool-calls', () => {
  const t = new StreamTranslator('m')
  const chunks = [
    ...collect(t.push({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'fn1', arguments: '{"a"' } }] } }] })), // id 未到：只缓冲
    ...collect(t.push({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { arguments: ':1}' } }] } }] })), // id 到：start + 一次性 delta
    ...collect(t.push({ choices: [{ delta: { tool_calls: [{ index: 1, id: 'call_2', function: { name: 'fn2', arguments: '{}' } }] } }] })),
    ...collect(t.push({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })),
    ...collect(t.end()),
  ]
  assert.deepEqual(chunks.map((c) => c.type), [
    'block-start', 'tool-call-delta', 'block-start', 'tool-call-delta', 'block-end', 'block-end', 'finish',
  ])
  assert.equal(chunks[0].blockType, 'tool-call')
  assert.equal(chunks[0].index, 0)
  assert.equal(chunks[1].id, 'call_1')
  assert.equal(chunks[1].argumentsDelta, '{"a":1}')
  assert.equal(chunks[2].index, 1)
  assert.equal(chunks[3].id, 'call_2')
  assert.equal(chunks[3].argumentsDelta, '{}')
  assert.deepEqual(chunks[4].block, { type: 'tool-call', id: 'call_1', name: 'fn1', arguments: '{"a":1}' })
  assert.deepEqual(chunks[5].block, { type: 'tool-call', id: 'call_2', name: 'fn2', arguments: '{}' })
  assert.deepEqual(chunks[6].reason, { kind: 'tool-calls' })
})
