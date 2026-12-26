/**
 * Model Butler（模型管家）— DSH 客户端插件源码（v0.1.0）
 *
 * 构建：tsdown → lib/client.js（__ModuleLoader__ 格式，见 tsdown.config.ts）。
 * 本文件是唯一权威源；不要直接手改 lib/client.js（构建会覆盖）。
 *
 * 关键机制（参照已跑通的 ddw-teams-panel）：
 * - `export const inject = ['slots']`：ctx 属性访问白名单（服务名）；
 *   未声明则访问 ctx.slots 抛 "cannot get property slots without inject"。
 * - 槽注册必须包 ctx.slots.inject(slot, cb)：槽未声明时直接注册会抛
 *   slot "…" is not declared，且一次抛错会让整个插件 fiber failed。
 *   每个回调（effect / inject / register / onClick / fetch then-catch）
 *   各自 try/catch：UI 插件可以丢一个入口，不能丢整个页面。
 * - Host API 与 DSH web 同源（插件自带路由），用相对路径 fetch；
 *   不能用固定端口（那是 deepDDW 网关 8500 的做法，此处不适用）。
 *
 * 数据流：打开面板 GET /api/model-butler/state → 渲染；所有写操作成功后
 * 重新 fetch state；任何失败只显示错误条 + toast，不崩。
 */
import * as React from 'react'

const h = React.createElement

export const inject = ['slots']

/* ════════════════════════ 样式（<style> 一次性注入，类名前缀 mb-）════════════════════════
 * 跟随 DSH 主题：颜色一律用 --dsw-alias-* token；绿/红等语义色为固定色（深浅主题均可读）。
 */
const MB_CSS = `
.mb-panel{font-size:13px;color:var(--dsw-alias-label-primary);line-height:1.55}
.mb-head{display:flex;align-items:flex-start;gap:12px;margin-bottom:14px}
.mb-title{font-size:18px;font-weight:700;margin:0}
.mb-title-sub{font-size:13px;font-weight:500;color:var(--dsw-alias-text-disabled)}
.mb-sub{font-size:12px;color:var(--dsw-alias-label-secondary);margin:4px 0 0}
.mb-pill{margin-left:auto;font-size:11px;padding:3px 10px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-text-disabled);border:1px solid var(--dsw-alias-border-l2);white-space:nowrap}
.mb-tabs{display:flex;gap:4px;border-bottom:1px solid var(--dsw-alias-border-l2);margin-bottom:14px}
.mb-tab{border:none;background:none;padding:8px 12px;font-size:13px;cursor:pointer;color:var(--dsw-alias-text-disabled);border-bottom:2px solid transparent}
.mb-tab:hover{color:var(--dsw-alias-label-secondary)}
.mb-tab.on{color:var(--dsw-alias-brand-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}
.mb-err{background:rgba(231,76,60,.08);border:1px solid #e74c3c;color:#e74c3c;font-size:12px;border-radius:8px;padding:8px 12px;margin-bottom:12px;word-break:break-all}
.mb-loading{padding:14px 0;color:var(--dsw-alias-label-secondary);font-size:12.5px;display:flex;gap:8px;align-items:center}
.mb-spin{width:13px;height:13px;border-radius:50%;border:2px solid var(--dsw-alias-border-l2);border-top-color:var(--dsw-alias-brand-primary);animation:mb-spin .8s linear infinite;flex:none}
@keyframes mb-spin{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.mb-spin{animation:none}}
.mb-block-head{display:flex;align-items:baseline;gap:8px;margin-bottom:8px;flex-wrap:wrap}
.mb-block-title{font-size:14px;font-weight:650}
.mb-block-sub{font-size:12px;color:var(--dsw-alias-text-disabled)}
/* 链卡 */
.mb-chain{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;background:var(--dsw-alias-bg-base);overflow:hidden;margin-bottom:16px}
.mb-chain-head{display:flex;align-items:center;gap:10px;padding:11px 14px;flex-wrap:wrap}
.mb-alias{font-size:11.5px;font-weight:600;border-radius:5px;padding:1px 7px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.mb-alias.std{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary-bg)}
.mb-chain-name{font-weight:650;font-size:13.5px}
.mb-chain-hint{font-size:11.5px;color:var(--dsw-alias-text-disabled)}
.mb-steps{border-top:1px solid var(--dsw-alias-border-l2)}
.mb-step{display:flex;align-items:center;gap:10px;padding:9px 14px;border-bottom:1px solid var(--dsw-alias-border-l2);flex-wrap:wrap}
.mb-step:last-child{border-bottom:0}
.mb-idx{width:18px;height:18px;border-radius:50%;border:1px solid var(--dsw-alias-border-l2);display:grid;place-items:center;font-size:11px;color:var(--dsw-alias-label-secondary);flex:none}
.mb-prov{font-size:12px;color:var(--dsw-alias-label-secondary)}
.mb-model{font-size:12.5px;font-weight:600;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.mb-facts{margin-left:auto;display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.mb-tag{font-size:11px;padding:1px 6px;border-radius:4px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);white-space:nowrap}
.mb-tag.primary{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary-bg)}
.mb-tag.disc{color:#166534;border-color:#bbf7d0;background:#f0fdf4}
.mb-fact{font-size:11px;color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:5px;padding:1px 6px;white-space:nowrap}
.mb-iconbtn{border:none;background:none;color:var(--dsw-alias-text-disabled);font-size:13px;cursor:pointer;padding:2px 6px;border-radius:5px}
.mb-iconbtn:hover:not(:disabled){color:#e74c3c}
.mb-iconbtn:disabled{opacity:.35;cursor:not-allowed}
.mb-iconbtn.mb-danger{color:#e74c3c;font-weight:600}
.mb-chain-foot{display:flex;align-items:center;gap:12px;padding:8px 14px;border-top:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);flex-wrap:wrap}
.mb-addstep{border:none;background:none;color:var(--dsw-alias-brand-primary);font-size:12px;cursor:pointer;padding:0}
.mb-addstep:hover{text-decoration:underline}
.mb-chain-total{font-size:11.5px;color:var(--dsw-alias-text-disabled);margin-left:auto}
/* 调用方条 */
.mb-callers{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:10px 14px;display:flex;gap:8px;align-items:center;flex-wrap:wrap;background:var(--dsw-alias-bg-layer-2);font-size:12px}
.mb-c-label{font-size:12px;color:var(--dsw-alias-text-disabled);margin-right:2px}
.mb-caller{font-size:12px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);border-radius:999px;padding:2px 9px;color:var(--dsw-alias-label-secondary)}
.mb-caller-note{font-size:11.5px;color:var(--dsw-alias-text-disabled);margin-left:4px}
.mb-arrow{color:var(--dsw-alias-text-disabled);font-size:12px}
.mb-target{font-size:12px;font-weight:600;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
/* 厂商卡 */
.mb-provcard{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;margin-bottom:12px;overflow:hidden}
.mb-prov-head{display:flex;align-items:center;gap:8px;padding:10px 14px;border-bottom:1px solid var(--dsw-alias-border-l2);flex-wrap:wrap}
.mb-prov-name{font-weight:650;font-size:13px}
.mb-prov-type{font-size:11.5px;color:var(--dsw-alias-text-disabled)}
.mb-prov-body{padding:10px 14px;display:grid;gap:8px}
.mb-field{display:grid;grid-template-columns:86px 1fr;gap:10px;align-items:center}
.mb-field label{font-size:12px;color:var(--dsw-alias-label-secondary)}
.mb-input{width:100%;padding:6px 9px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font-size:12px;outline:none;box-sizing:border-box}
.mb-input:focus{border-color:var(--dsw-alias-brand-primary)}
.mb-input[readonly]{color:var(--dsw-alias-text-disabled)}
.mb-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.mb-actions{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.mb-btn{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);border-radius:7px;padding:5px 10px;font-size:12px;color:var(--dsw-alias-label-primary);cursor:pointer}
.mb-btn:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2)}
.mb-btn.primary{border-color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-brand-primary);color:#fff}
.mb-btn.primary:hover:not(:disabled){opacity:.9}
.mb-btn:disabled{opacity:.5;cursor:not-allowed}
.mb-prov-meta{font-size:11.5px;color:var(--dsw-alias-label-secondary)}
.mb-models{font-size:11.5px;color:var(--dsw-alias-text-disabled);border-top:1px dashed var(--dsw-alias-border-l2);padding-top:8px;display:flex;gap:5px;flex-wrap:wrap;align-items:center}
.mb-model-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);border-radius:4px;padding:1px 5px}
.mb-disc-block{border-top:1px dashed var(--dsw-alias-border-l2);padding-top:8px;display:flex;flex-direction:column;gap:5px}
.mb-disc-title{font-size:11.5px;color:var(--dsw-alias-text-disabled)}
.mb-disc-row{display:flex;gap:8px;align-items:center;font-size:12px;flex-wrap:wrap}
.mb-disc-sum{color:var(--dsw-alias-label-secondary);font-size:11.5px}
/* 弹层 */
.mb-overlay{position:fixed;inset:0;background:rgba(20,22,26,.35);display:flex;align-items:center;justify-content:center;padding:18px;z-index:99999}
.mb-modal{width:min(560px,100%);max-height:88vh;overflow:auto;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l2);border-radius:12px;box-shadow:0 18px 60px rgba(0,0,0,.18);color:var(--dsw-alias-label-primary)}
.mb-modal-h{display:flex;align-items:center;padding:12px 16px;border-bottom:1px solid var(--dsw-alias-border-l2)}
.mb-modal-h h3{margin:0;font-size:13.5px;font-weight:650}
.mb-close{margin-left:auto;border:none;background:transparent;width:26px;height:26px;border-radius:6px;color:var(--dsw-alias-label-secondary);cursor:pointer}
.mb-close:hover{background:var(--dsw-alias-bg-layer-2)}
.mb-modal-b{padding:14px 16px}
.mb-modal-f{display:flex;gap:8px;justify-content:flex-end;padding:11px 16px;border-top:1px solid var(--dsw-alias-border-l2)}
.mb-modal-note{margin:0 0 10px;font-size:11.5px;color:var(--dsw-alias-text-disabled);line-height:1.5}
.mb-steps-ind{display:flex;gap:12px;font-size:11.5px;color:var(--dsw-alias-text-disabled);margin-bottom:12px;flex-wrap:wrap}
.mb-steps-ind .s{display:flex;align-items:center;gap:5px}
.mb-steps-ind .s .n{width:17px;height:17px;border-radius:50%;border:1px solid var(--dsw-alias-border-l2);display:grid;place-items:center;font-size:10.5px}
.mb-steps-ind .s.on{color:var(--dsw-alias-label-primary);font-weight:600}
.mb-steps-ind .s.on .n{background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base)}
.mb-steps-ind .s.done{color:#12805c}
/* 添加厂商向导 */
.mb-vendors{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.mb-vendor{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;padding:10px 12px;text-align:left;background:var(--dsw-alias-bg-base);cursor:pointer;color:var(--dsw-alias-label-primary)}
.mb-vendor:hover{border-color:var(--dsw-alias-label-secondary)}
.mb-vendor.sel{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 2px var(--dsw-alias-brand-primary-bg)}
.mb-vendor b{display:block;font-size:12.5px}
.mb-vendor span{font-size:11px;color:var(--dsw-alias-text-disabled)}
/* 模型选择器 */
.mb-picker-prov{font-size:11.5px;color:var(--dsw-alias-text-disabled);margin:10px 0 4px}
.mb-mlist{border:1px solid var(--dsw-alias-border-l2);border-radius:8px;overflow-y:auto;max-height:220px}
.mb-mrow{display:flex;align-items:center;gap:8px;padding:7px 10px;border-bottom:1px solid var(--dsw-alias-border-l2);font-size:12.5px;cursor:pointer}
.mb-mrow:hover{background:var(--dsw-alias-bg-layer-2)}
.mb-mrow:last-child{border-bottom:none}
.mb-mrow-desc{margin-left:auto;font-size:11px;color:var(--dsw-alias-text-disabled)}
/* 优惠编辑 */
.mb-disc-edit-row{display:flex;align-items:center;gap:8px;margin-bottom:8px;font-size:12.5px;flex-wrap:wrap}
/* 占位 */
.mb-placeholder{padding:22px;text-align:center;color:var(--dsw-alias-text-disabled);font-size:12.5px;border:1px dashed var(--dsw-alias-border-l2);border-radius:10px}
.mb-empty{font-size:12px;color:var(--dsw-alias-text-disabled);padding:6px 0}
.mb-toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-base);font-size:12px;padding:7px 13px;border-radius:999px;z-index:100000}
.mb-foot{color:var(--dsw-alias-text-disabled);font-size:11px;margin-top:22px}
`

function ensureStyle(): void {
  try {
    if (typeof document === 'undefined') return
    if (document.getElementById('mb-style')) return
    const el = document.createElement('style')
    el.id = 'mb-style'
    el.textContent = MB_CSS
    document.head.appendChild(el)
  } catch (e) {
    console.error('[model-butler] style inject failed', e)
  }
}

/* ════════════════════════ 数据规整（Host 半边由他人并行实现，读侧全部防御式）════════════════════════ */

/** 兼容 {data:…} 信封与裸返回两种形态 */
function pick(d: any): any {
  try {
    if (d && typeof d === 'object' && d.data !== undefined && d.data !== null) return d.data
  } catch (e) { /* ignore */ }
  return d
}

/**
 * 读响应（Host 侧约定：失败回非 2xx 且 body 带 error 字段）：
 * err = 非 2xx 或 body.error/message/detail 非空时的错误文本，正常为 ''；
 * body = 解析出的 JSON（供调用方复用——响应体只读一次，不能又 text 又 json）。
 * body 非 JSON 不算错（2xx 时）；网络层异常由调用方的 try/catch 兜住。
 */
async function readResponse(r: any): Promise<{ err: string; body: any }> {
  try {
    let body: any = null
    let msg = ''
    try {
      const text = await r.text()
      try { body = text ? JSON.parse(text) : null } catch (e) { body = null }
      msg = body ? String(body.error || body.message || body.detail || (body.data && (body.data.error || body.data.message)) || '') : ''
    } catch (e) { /* body 读不到：仅按状态码判断 */ }
    if (!r.ok) return { err: msg || ('HTTP ' + (r && r.status)), body: body }
    return { err: msg, body: body }
  } catch (e) {
    return { err: r && r.ok ? '' : ('HTTP ' + (r && r.status)), body: null }
  }
}

function normProviders(raw: any): any[] {
  if (Array.isArray(raw)) return raw
  if (raw && typeof raw === 'object') {
    if (Array.isArray(raw.providers)) return raw.providers
    if (Array.isArray(raw.list)) return raw.list
    if (Array.isArray(raw.results)) return raw.results
  }
  return []
}

/** chains 可能是 {standard:[…],deep:[…]}、[{id,steps}] 或带 steps 包装，统一成两键数组 */
function normChains(raw: any): { standard: any[]; deep: any[] } {
  const out: any = { standard: [], deep: [] }
  try {
    if (Array.isArray(raw)) {
      for (const c of raw) {
        const id = c && (c.id || c.chain || c.name || c.key)
        const steps = Array.isArray(c) ? c : c && (Array.isArray(c.steps) ? c.steps : Array.isArray(c.slots) ? c.slots : Array.isArray(c.models) ? c.models : null)
        if (id && Array.isArray(steps)) out[String(id)] = steps
      }
    } else if (raw && typeof raw === 'object') {
      for (const k of Object.keys(raw)) {
        const v = raw[k]
        if (Array.isArray(v)) out[k] = v
        else if (v && typeof v === 'object') {
          if (Array.isArray(v.steps)) out[k] = v.steps
          else if (Array.isArray(v.slots)) out[k] = v.slots
          else if (Array.isArray(v.models)) out[k] = v.models
        }
      }
    }
  } catch (e) { console.error('[model-butler] normChains failed', e) }
  if (!Array.isArray(out.standard)) out.standard = []
  if (!Array.isArray(out.deep)) out.deep = []
  return out
}

function normDiscounts(raw: any): Record<string, any[]> {
  const out: Record<string, any[]> = {}
  try {
    if (raw && typeof raw === 'object') {
      for (const k of Object.keys(raw)) {
        const v = raw[k]
        if (Array.isArray(v)) out[k] = v
        else if (v && typeof v === 'object') out[k] = [v]
        else if (typeof v === 'string') out[k] = [v]
      }
    }
  } catch (e) { console.error('[model-butler] normDiscounts failed', e) }
  return out
}

/** provider.models 兼容字符串数组与对象数组，统一成 {id,price,window} */
function modelList(prov: any): any[] {
  try {
    const raw = prov && (prov.models || prov.model_list)
    if (!Array.isArray(raw)) return []
    return raw.map((m: any) => {
      if (typeof m === 'string') return { id: m, price: '', window: '' }
      if (m && typeof m === 'object') {
        const priceRaw = m.price !== undefined ? m.price : (m.unit_price !== undefined ? m.unit_price : (m.unitPrice !== undefined ? m.unitPrice : ''))
        return {
          id: String(m.id || m.name || m.model || ''),
          price: priceRaw === undefined || priceRaw === null ? '' : String(priceRaw),
          window: String(m.window || m.window_hours || m.windowHours || ''),
        }
      }
      return { id: String(m), price: '', window: '' }
    }).filter((m: any) => m.id)
  } catch (e) {
    console.error('[model-butler] modelList failed', e)
    return []
  }
}

/** 优惠条目兼容对象 {start,end,pct} / {from,to,percent} 与字符串 "22:00-08:00 50%" */
function normDiscEntry(e: any): { start: string; end: string; pct: string } {
  try {
    if (typeof e === 'string') {
      const m = e.match(/(\d{1,2}:\d{2})\s*[–—-]\s*(\d{1,2}:\d{2})/)
      const p = e.match(/(\d+(?:\.\d+)?)\s*%/)
      return { start: m ? m[1] : '', end: m ? m[2] : '', pct: p ? p[1] : '' }
    }
    if (e && typeof e === 'object') {
      return {
        start: String(e.start || e.from || e.begin || ''),
        end: String(e.end || e.to || ''),
        pct: String(e.pct !== undefined ? e.pct : (e.percent !== undefined ? e.percent : (e.off !== undefined ? e.off : ''))),
      }
    }
  } catch (err) { console.error('[model-butler] normDiscEntry failed', err) }
  return { start: '', end: '', pct: '' }
}

/** 优惠 key 约定 <prov>::<model>：读侧同时试 id 与 name 两种口径 */
function discKeyCandidates(prov: any, model: string): string[] {
  const keys: string[] = []
  const a = prov && (prov.id !== undefined && prov.id !== null ? prov.id : (prov.provider_id !== undefined ? prov.provider_id : null))
  const b = prov && (prov.name || prov.display_name)
  if (a !== null && a !== undefined) keys.push(String(a) + '::' + model)
  if (b) keys.push(String(b) + '::' + model)
  return keys
}

function getDiscounts(discounts: Record<string, any[]>, prov: any, model: string): any[] {
  try {
    for (const k of discKeyCandidates(prov, model)) {
      const v = discounts && discounts[k]
      if (Array.isArray(v) && v.length) return v
    }
  } catch (e) { console.error('[model-butler] getDiscounts failed', e) }
  return []
}

function findProv(providers: any[], ref: any): any {
  try {
    if (ref === undefined || ref === null || ref === '') return undefined
    return (providers || []).find((p: any) => p && (String(p.id) === String(ref) || String(p.provider_id) === String(ref) || p.name === ref || p.display_name === ref))
  } catch (e) { return undefined }
}

function modelFacts(prov: any, model: string): { price: string; window: string } {
  try {
    const m = modelList(prov).find((x: any) => x.id === model)
    if (m) return { price: m.price, window: m.window }
  } catch (e) { /* ignore */ }
  return { price: '', window: '' }
}

function discChipText(entries: any[]): string {
  try {
    const es = (entries || []).map(normDiscEntry).filter((e: any) => e.start && e.end)
    if (!es.length) return '优惠'
    const first = es[0]
    const pct = first.pct === '' ? NaN : Number(first.pct)
    const pctTxt = Number.isFinite(pct) && pct !== 0 ? ' -' + pct + '%' : ''
    const base = first.start + '–' + first.end + pctTxt
    return es.length > 1 ? base + ' 等' + es.length + '段' : base
  } catch (e) { return '优惠' }
}

/* ════════════════════════ 厂商模板（添加厂商向导第 1 步）════════════════════════ */

const VENDOR_TEMPLATES: any[] = [
  { id: 'minimax', name: 'MiniMax', baseUrl: 'https://api.minimax.chat/v1', desc: 'MiniMax 开放平台 · OpenAI 兼容' },
  { id: 'zhipu', name: '智谱 GLM', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', desc: 'GLM 系列 · OpenAI 兼容' },
  { id: 'mimo', name: '小米 MiMo', baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', desc: 'MiMo 系列 · OpenAI 兼容' },
  { id: 'custom', name: 'OpenAI 兼容自定义', baseUrl: '', desc: '任意 OpenAI 兼容端点（vLLM / 中转服务等）' },
]

/* ════════════════════════ 通用弹层 ════════════════════════ */

function Modal(props: any) {
  function close() {
    try { if (props.onClose) props.onClose() } catch (e) { console.error('[model-butler] modal close failed', e) }
  }
  return h('div', {
    className: 'mb-overlay',
    onClick: (e: any) => { try { if (e && e.target === e.currentTarget) close() } catch (err) { console.error(err) } },
  },
    h('div', { className: 'mb-modal', role: 'dialog', 'aria-modal': 'true' },
      h('div', { className: 'mb-modal-h' },
        h('h3', null, props.title || ''),
        h('button', { className: 'mb-close', 'aria-label': '关闭', onClick: close }, '✕'),
      ),
      h('div', { className: 'mb-modal-b' }, props.children),
      props.footer ? h('div', { className: 'mb-modal-f' }, props.footer) : null,
    ),
  )
}

/* ════════════════════════ 弹层：添加模型到链末尾 ════════════════════════ */

function ModelPicker(props: any) {
  const [q, setQ] = React.useState('')
  const providers: any[] = props.providers || []
  function close() { try { if (props.onClose) props.onClose() } catch (e) { console.error(e) } }
  function pickModel(p: any, m: any) { try { if (props.onPick) props.onPick(p, m) } catch (e) { console.error(e) } }
  const ql = String(q || '').toLowerCase()
  return h(Modal, {
    title: '添加模型到链末尾',
    onClose: close,
    footer: [h('button', { key: 'c', className: 'mb-btn', onClick: close }, '关闭')],
  },
    h('input', {
      className: 'mb-input', placeholder: '搜索模型…', value: q,
      onChange: (e: any) => { try { setQ(e.target.value) } catch (err) { console.error(err) } },
      style: { marginBottom: '4px' },
    }),
    providers.length === 0 ? h('div', { className: 'mb-empty', style: { marginTop: '10px' } }, '还没有厂商，先到「厂商与凭据」添加厂商。') : null,
    providers.map((p: any) => {
      try {
        const all = modelList(p)
        const models = all.filter((m: any) => !ql || m.id.toLowerCase().includes(ql))
        if (ql && models.length === 0) return null
        const pName = String(p.name || p.display_name || p.id)
        return h('div', { key: pName + '::' + String(p.id) },
          h('div', { className: 'mb-picker-prov' }, pName),
          all.length === 0
            ? h('div', { className: 'mb-empty' }, '尚未获取模型列表（到「厂商与凭据」点「获取模型列表」）')
            : models.length === 0
              ? h('div', { className: 'mb-empty' }, '无匹配模型')
              : h('div', { className: 'mb-mlist' },
                  models.map((m: any, i: number) =>
                    h('div', { key: m.id + ':' + i, className: 'mb-mrow', onClick: () => pickModel(p, m) },
                      h('code', { className: 'mb-model-code' }, m.id),
                      m.price !== '' ? h('span', { className: 'mb-mrow-desc' }, '单价 ' + m.price + (m.window ? ' · 窗口 ' + m.window : '')) : null,
                    ),
                  ),
                ),
        )
      } catch (e) { console.error('[model-butler] picker provider render failed', e); return null }
    }),
  )
}

/* ════════════════════════ 弹层：编辑模型优惠时段 ════════════════════════ */

function DiscountEditor(props: any) {
  const edit = props.edit || {}
  const prov = edit.prov || {}
  const model = String(edit.model || '')
  const existing = getDiscounts(props.discounts, prov, model)
  const [rows, setRows] = React.useState<string[][]>(() => {
    const base = (existing || []).map(normDiscEntry).map((e: any) => [e.start, e.end, e.pct])
    return base.length ? base : [['', '', '']]
  })
  const [err, setErr] = React.useState('')
  function setRow(i: number, j: number, v: string) {
    try {
      setRows((rs: string[][]) => rs.map((r, ri) => (ri === i ? r.map((c, ci) => (ci === j ? v : c)) : r)))
      setErr('')
    } catch (e) { console.error(e) }
  }
  function addRow() { try { setRows((rs: string[][]) => rs.concat([['', '', '']])) } catch (e) { console.error(e) } }
  function delRow(i: number) {
    try { setRows((rs: string[][]) => (rs.length <= 1 ? [['', '', '']] : rs.filter((_, ri) => ri !== i))) } catch (e) { console.error(e) }
  }
  function save() {
    try {
      const TIME_RE = /^\d{1,2}:\d{2}$/
      const kept: any[] = []
      for (const r of rows) {
        const start = (r[0] || '').trim()
        const end = (r[1] || '').trim()
        const pct = (r[2] || '').trim()
        if (!start && !end && !pct) continue // 全空行忽略
        if (!TIME_RE.test(start) || !TIME_RE.test(end)) { setErr('时间格式应为 HH:MM，例如 22:00'); return }
        const pctNum = pct === '' ? NaN : Number(pct.replace('%', ''))
        if (!Number.isFinite(pctNum) || pctNum <= 0 || pctNum >= 100) { setErr('优惠百分比应为 1–99 的数字，例如 50 表示 -50%'); return }
        kept.push({ start: start, end: end, pct: pctNum })
      }
      // 写入 key：沿用现有 map 里的口径（id 或 name），否则按 id 建新键
      const cands = discKeyCandidates(prov, model)
      const map = props.discounts || {}
      const key = cands.find((k) => Object.prototype.hasOwnProperty.call(map, k)) || cands[0] || ('unknown::' + model)
      if (props.onSave) props.onSave(key, kept)
    } catch (e) { console.error('[model-butler] discount save failed', e) }
  }
  function close() { try { if (props.onClose) props.onClose() } catch (e) { console.error(e) } }
  return h(Modal, {
    title: '编辑优惠时段 · ' + String(prov.name || prov.id || '') + ' :: ' + model,
    onClose: close,
    footer: [
      h('button', { key: 'c', className: 'mb-btn', onClick: close }, '取消'),
      h('button', { key: 's', className: 'mb-btn primary', disabled: !!props.busy, onClick: save }, props.busy ? '保存中…' : '保存'),
    ],
  },
    h('p', { className: 'mb-modal-note' }, '多行时段按「HH:MM – HH:MM + 优惠百分比」填写；例如 22:00–08:00 半价填 50（即 -50%）。多条时段取并集，命中即按优惠价计。'),
    rows.map((r: string[], i: number) =>
      h('div', { key: i, className: 'mb-disc-edit-row' },
        h('input', { className: 'mb-input mb-mono', placeholder: '22:00', value: r[0], onChange: (e: any) => setRow(i, 0, e.target.value), style: { width: '90px' } }),
        h('span', { className: 'mb-arrow' }, '–'),
        h('input', { className: 'mb-input mb-mono', placeholder: '08:00', value: r[1], onChange: (e: any) => setRow(i, 1, e.target.value), style: { width: '90px' } }),
        h('input', { className: 'mb-input', placeholder: '50', value: r[2], onChange: (e: any) => setRow(i, 2, e.target.value), style: { width: '80px' } }),
        h('span', { className: 'mb-arrow' }, '% off'),
        h('button', { className: 'mb-iconbtn', title: '删除该时段', onClick: () => delRow(i) }, '✕'),
      ),
    ),
    h('div', { className: 'mb-actions', style: { marginTop: '8px' } },
      h('button', { className: 'mb-addstep', onClick: addRow }, '＋ 添加时段'),
    ),
    err ? h('div', { className: 'mb-err', style: { marginTop: '10px', marginBottom: 0 } }, err) : null,
  )
}

/* ════════════════════════ 弹层：添加厂商向导（三步）════════════════════════ */

function ProviderWizard(props: any) {
  const wiz = props.wiz || {}
  const step = Number(wiz.step) || 1
  const providers: any[] = props.providers || []
  const [name, setName] = React.useState<string>(String(wiz.name || ''))
  const [apiKey, setApiKey] = React.useState<string>('')
  const [baseUrl, setBaseUrl] = React.useState<string>(String(wiz.baseUrl || ''))
  function close() { try { if (props.onClose) props.onClose() } catch (e) { console.error(e) } }
  function setW(next: any) { try { if (props.setWiz) props.setWiz(next) } catch (e) { console.error(e) } }
  function chooseTpl(t: any) {
    try {
      setName(t.name || '')
      setBaseUrl(t.baseUrl || '')
      setW(Object.assign({}, wiz, { step: 2, tplId: t.id, name: t.name, baseUrl: t.baseUrl, error: '' }))
    } catch (e) { console.error(e) }
  }
  function toStep3() {
    try {
      if (!String(name || '').trim()) { setW(Object.assign({}, wiz, { error: '请填写厂商名称' })); return }
      if (!String(apiKey || '').trim()) { setW(Object.assign({}, wiz, { error: '请填写 API Key' })); return }
      if (!String(baseUrl || '').trim()) { setW(Object.assign({}, wiz, { error: '请填写 Base URL' })); return }
      setW(Object.assign({}, wiz, { step: 3, error: '', creating: true, discovering: false }))
      createAndDiscover()
    } catch (e) { console.error(e) }
  }
  async function createAndDiscover() {
    try {
      // ③ POST providers + 自动 POST discover（失败解析 body.error，成功复用 body 拿 id）
      const r = await fetch('/api/model-butler/providers', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: String(name).trim(), type: 'openai-compatible', baseUrl: String(baseUrl).trim(), apiKey: String(apiKey).trim() }),
      })
      const { err: cErr, body: j } = await readResponse(r)
      if (cErr) throw new Error(cErr)
      const d = pick(j) || {}
      let provId: any = d.id || (d.provider && d.provider.id) || ''
      const snap: any = await props.reload()
      if (!provId && snap && Array.isArray(snap.providers)) {
        const found = snap.providers.find((p: any) => String(p.name || p.display_name) === String(name).trim())
        provId = found && found.id
      }
      if (!provId) throw new Error('创建请求成功但未取到厂商 id，请刷新后重试')
      setW(Object.assign({}, wiz, { step: 3, provId: String(provId), creating: false, discovering: true, error: '' }))
      const dr = await fetch('/api/model-butler/providers/' + encodeURIComponent(String(provId)) + '/discover', { method: 'POST' })
      // 失败可见（P1）：非 2xx 或 body.error 非空都按失败展示在向导 error 行
      const { err: dErr } = await readResponse(dr)
      if (dErr) throw new Error('模型列表获取失败：' + dErr + '（可稍后在厂商卡片点「获取模型列表」重试）')
      await props.reload()
      setW(Object.assign({}, wiz, { step: 3, provId: String(provId), creating: false, discovering: false, error: '' }))
    } catch (e: any) {
      setW(Object.assign({}, wiz, { step: 3, creating: false, discovering: false, error: '接入失败：' + (e && e.message ? e.message : String(e)) }))
    }
  }
  const stepDefs: any[] = [
    { n: 1, label: '选厂商' },
    { n: 2, label: '填 API Key' },
    { n: 3, label: '接入完成' },
  ]
  const provObj = step === 3 && wiz.provId ? findProv(providers, wiz.provId) : null
  const models = provObj ? modelList(provObj) : []
  const busyNow = !!(wiz.creating || wiz.discovering)
  let body: any = null
  try {
    if (step === 1) {
      body = h('div', null,
        h('div', { className: 'mb-vendors' },
          VENDOR_TEMPLATES.map((t: any) =>
            h('button', { key: t.id, className: 'mb-vendor' + (wiz.tplId === t.id ? ' sel' : ''), onClick: () => chooseTpl(t) },
              h('b', null, t.name),
              h('span', null, t.desc),
            ),
          ),
        ),
        h('p', { className: 'mb-modal-note', style: { marginTop: '10px', marginBottom: 0 } }, '模板只预填 Base URL 与名称，均可改；Key 交给 Host 端保存，页面只显示掩码。'),
      )
    } else if (step === 2) {
      body = h('div', null,
        h('div', { className: 'mb-field', style: { marginBottom: '8px' } },
          h('label', null, '厂商名称'),
          h('input', { className: 'mb-input', value: name, placeholder: '例如 MiniMax', onChange: (e: any) => { try { setName(e.target.value) } catch (err) { console.error(err) } } }),
        ),
        h('div', { className: 'mb-field', style: { marginBottom: '8px' } },
          h('label', null, 'API Key'),
          h('input', { className: 'mb-input mb-mono', value: apiKey, placeholder: '粘贴厂商 API Key', onChange: (e: any) => { try { setApiKey(e.target.value) } catch (err) { console.error(err) } } }),
        ),
        h('div', { className: 'mb-field', style: { marginBottom: '8px' } },
          h('label', null, 'Base URL'),
          h('input', { className: 'mb-input mb-mono', value: baseUrl, placeholder: 'https://…/v1', onChange: (e: any) => { try { setBaseUrl(e.target.value) } catch (err) { console.error(err) } } }),
        ),
        wiz.error ? h('div', { className: 'mb-err', style: { marginBottom: 0 } }, wiz.error) : null,
      )
    } else {
      body = h('div', null,
        wiz.creating ? h('div', { className: 'mb-loading' }, h('span', { className: 'mb-spin' }), '创建厂商中…') : null,
        wiz.discovering ? h('div', { className: 'mb-loading' }, h('span', { className: 'mb-spin' }), '获取模型列表中…') : null,
        !busyNow && !wiz.error && provObj ? h('div', null,
          h('p', { style: { margin: '0 0 8px', fontSize: '12.5px' } },
            '已接入 ', h('b', null, String(provObj.name || provObj.id || name)), '，发现 ', h('b', null, String(models.length)), ' 个模型：'),
          models.length
            ? h('div', { className: 'mb-mlist', style: { maxHeight: '260px' } },
                models.map((m: any, i: number) =>
                  h('div', { key: m.id + ':' + i, className: 'mb-mrow', style: { cursor: 'default' } },
                    h('code', { className: 'mb-model-code' }, m.id),
                    m.price !== '' ? h('span', { className: 'mb-mrow-desc' }, '单价 ' + m.price + (m.window ? ' · 窗口 ' + m.window : '')) : null,
                  ),
                ),
              )
            : h('div', { className: 'mb-empty' }, '该端点未返回模型列表，可稍后在厂商卡片重试「获取模型列表」。'),
        ) : null,
        wiz.error ? h('div', { className: 'mb-err', style: { marginBottom: 0 } }, wiz.error) : null,
      )
    }
  } catch (e) {
    console.error('[model-butler] wizard render failed', e)
    body = h('div', { className: 'mb-err' }, '向导渲染失败：' + (e && e.message ? e.message : String(e)))
  }
  const footer: any[] = []
  try {
    if (step === 1) {
      footer.push(h('button', { key: 'c', className: 'mb-btn', onClick: close }, '取消'))
    } else if (step === 2) {
      footer.push(h('button', { key: 'b', className: 'mb-btn', onClick: () => setW(Object.assign({}, wiz, { step: 1, error: '' })) }, '上一步'))
      footer.push(h('button', { key: 's', className: 'mb-btn primary', onClick: toStep3 }, '接入并获取模型'))
    } else {
      footer.push(h('button', { key: 'd', className: 'mb-btn primary', disabled: busyNow, onClick: close }, busyNow ? '接入中…' : '完成'))
    }
  } catch (e) { console.error('[model-butler] wizard footer failed', e) }
  return h(Modal, { title: '添加厂商', onClose: close, footer: footer },
    h('div', { className: 'mb-steps-ind' },
      stepDefs.map((s: any) =>
        h('span', { key: s.n, className: 's' + (step === s.n ? ' on' : (step > s.n ? ' done' : '')) },
          h('span', { className: 'n' }, step > s.n ? '✓' : String(s.n)),
          s.label,
        ),
      ),
    ),
    body,
  )
}

/* ════════════════════════ 主面板 ════════════════════════ */

function Panel(_props: any) {
  const [st, setSt] = React.useState<any>(() => ({
    loading: true, error: '',
    providers: [] as any[],
    chains: { standard: [] as any[], deep: [] as any[] },
    discounts: {} as Record<string, any[]>,
  }))
  const [tab, setTab] = React.useState<string>('chains')
  const [pickerChain, setPickerChain] = React.useState<string>('')
  const [discEdit, setDiscEdit] = React.useState<any>(null)
  const [wiz, setWiz] = React.useState<any>(null)
  const [busy, setBusy] = React.useState<string>('')
  const [delArm, setDelArm] = React.useState<string>('')
  const [toast, setToast] = React.useState<string>('')
  const toastTimer = React.useRef<any>(null)
  const delArmTimer = React.useRef<any>(null)

  React.useEffect(() => {
    ensureStyle()
    reload()
  }, [])

  // 组件卸载时清理定时器，避免对已卸载组件 setState
  React.useEffect(() => {
    return () => {
      try {
        if (toastTimer.current) { clearTimeout(toastTimer.current); toastTimer.current = null }
        if (delArmTimer.current) { clearTimeout(delArmTimer.current); delArmTimer.current = null }
      } catch (e) { /* ignore */ }
    }
  }, [])

  function showToast(msg: string) {
    try {
      setToast(msg)
      if (toastTimer.current) { clearTimeout(toastTimer.current); toastTimer.current = null }
      toastTimer.current = setTimeout(() => { try { setToast('') } catch (e) { /* ignore */ } }, 2200)
    } catch (e) { console.error('[model-butler] toast failed', e) }
  }

  /** 读取全量状态；返回规整后的快照（向导等调用方依赖返回值），失败置错误条不抛出 */
  function reload(): Promise<any> {
    return new Promise<any>((resolve) => {
      setSt((s: any) => Object.assign({}, s, { loading: true, error: '' }))
      fetch('/api/model-butler/state')
        .then((r: any) => r.json())
        .then((j: any) => {
          const d = pick(j) || {}
          const snap = {
            loading: false,
            error: '',
            providers: normProviders(d.providers),
            chains: normChains(d.chains),
            discounts: normDiscounts(d.discounts),
          }
          setSt(snap)
          resolve(snap)
        })
        .catch((e: any) => {
          const msg = '读取状态失败：' + (e && e.message ? e.message : String(e))
          setSt((s: any) => Object.assign({}, s, { loading: false, error: msg }))
          resolve(null)
        })
    })
  }

  /* ── 写操作：全部 try/catch，成功后 reload，失败只置错误条 ── */

  async function saveChains(nextChains: any, okMsg: string) {
    setBusy('chains')
    try {
      const r = await fetch('/api/model-butler/chains', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chains: nextChains }),
      })
      const { err } = await readResponse(r)
      if (err) throw new Error(err)
      showToast(okMsg)
      await reload()
    } catch (e: any) {
      setSt((s: any) => Object.assign({}, s, { error: '保存链路失败：' + (e && e.message ? e.message : String(e)) }))
    } finally {
      setBusy('')
    }
  }

  function removeStep(chainId: string, idx: number) {
    try {
      const cur = st.chains[chainId] || []
      if (cur.length <= 1) return // 每链至少保留 1 个档位
      const next = Object.assign({}, st.chains)
      next[chainId] = cur.filter((_: any, i: number) => i !== idx)
      saveChains(next, '已移除第 ' + (idx + 1) + ' 档')
    } catch (e) { console.error('[model-butler] removeStep failed', e) }
  }

  function appendStep(chainId: string, prov: any, model: any) {
    try {
      const step: any = { provider: prov && prov.id, providerName: (prov && (prov.name || prov.display_name)) || '', model: model.id }
      if (model.price !== undefined && model.price !== '') step.price = model.price
      if (model.window) step.window = model.window
      const cur = st.chains[chainId] || []
      const next = Object.assign({}, st.chains)
      next[chainId] = cur.concat([step])
      setPickerChain('')
      saveChains(next, '已加入 ' + chainId + ' 链第 ' + (cur.length + 1) + ' 档')
    } catch (e) { console.error('[model-butler] appendStep failed', e) }
  }

  async function saveDiscounts(key: string, entries: any[]) {
    setBusy('discounts')
    try {
      const nextMap: any = {}
      for (const k of Object.keys(st.discounts)) nextMap[k] = st.discounts[k]
      if (entries.length) nextMap[key] = entries
      else delete nextMap[key]
      const r = await fetch('/api/model-butler/discounts', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ discounts: nextMap }),
      })
      const { err } = await readResponse(r)
      if (err) throw new Error(err)
      showToast('优惠时段已保存')
      await reload()
    } catch (e: any) {
      setSt((s: any) => Object.assign({}, s, { error: '保存优惠时段失败：' + (e && e.message ? e.message : String(e)) }))
    } finally {
      setBusy('')
    }
  }

  async function discover(provId: string) {
    setBusy('discover:' + provId)
    try {
      const r = await fetch('/api/model-butler/providers/' + encodeURIComponent(provId) + '/discover', { method: 'POST' })
      // 失败可见（P1）：非 2xx 或 body.error 非空都按失败展示，不弹成功 toast
      const { err } = await readResponse(r)
      if (err) throw new Error(err)
      showToast('模型列表已更新')
      await reload()
    } catch (e: any) {
      setSt((s: any) => Object.assign({}, s, { error: '获取模型列表失败：' + (e && e.message ? e.message : String(e)) }))
    } finally {
      setBusy('')
    }
  }

  /** 删除两态确认：武装 3s 后自动复位——红态不滞留（R3-3） */
  function armDelete(id: string) {
    try {
      setDelArm(id)
      if (delArmTimer.current) clearTimeout(delArmTimer.current)
      delArmTimer.current = setTimeout(() => {
        try { setDelArm('') } catch (e) { /* ignore */ }
      }, 3000)
    } catch (e) { console.error('[model-butler] armDelete failed', e) }
  }

  async function deleteProvider(prov: any) {
    try {
      const id = prov && prov.id
      if (id === undefined || id === null) return
      setBusy('del:' + String(id))
      const r = await fetch('/api/model-butler/providers/' + encodeURIComponent(String(id)), { method: 'DELETE' })
      const { err } = await readResponse(r)
      if (err) throw new Error(err)
      showToast('已删除厂商')
      await reload()
    } catch (e: any) {
      setSt((s: any) => Object.assign({}, s, { error: '删除厂商失败：' + (e && e.message ? e.message : String(e)) }))
    } finally {
      setBusy('')
      // 执行（无论成败）即复位武装态并清掉超时器（R3-3）
      if (delArmTimer.current) { clearTimeout(delArmTimer.current); delArmTimer.current = null }
      setDelArm('')
    }
  }

  /* ── 渲染 ── */

  const providers: any[] = st.providers || []
  const chains: any = st.chains || { standard: [], deep: [] }
  const emptyState = !providers.length && !(chains.standard || []).length && !(chains.deep || []).length

  function renderChain(chainId: string, chainName: string) {
    const steps: any[] = Array.isArray(chains[chainId]) ? chains[chainId] : []
    function openPicker() { try { setPickerChain(chainId) } catch (e) { console.error(e) } }
    return h('div', { key: chainId, className: 'mb-chain' },
      h('div', { className: 'mb-chain-head' },
        h('span', { className: 'mb-alias' + (chainId === 'standard' ? ' std' : '') }, chainId),
        h('span', { className: 'mb-chain-name' }, chainName),
        h('span', { className: 'mb-chain-hint' }, steps.length ? steps.length + ' 档' : '未配置'),
        h('span', { style: { flex: 1 } }),
        h('button', { className: 'mb-addstep', onClick: openPicker }, '＋ 添加模型'),
      ),
      h('div', { className: 'mb-steps' },
        steps.length === 0
          ? h('div', { className: 'mb-empty', style: { padding: '10px 14px' } }, '还没有模型，点右上「＋ 添加模型」加入第一档。')
          : steps.map((step: any, i: number) => {
              try {
                const ref = step && (step.provider !== undefined ? step.provider : (step.provider_id !== undefined ? step.provider_id : step.provider_name))
                const prov = findProv(providers, ref)
                const provName = (prov && (prov.name || prov.display_name))
                  || (step && (step.providerName || step.provider_name))
                  || String((step && step.provider) !== undefined ? step.provider : '?')
                const model = String(step && step.model !== undefined ? step.model : '?')
                const facts = modelFacts(prov, model)
                // 单价/窗口：优先厂商模型表，回退档位自带字段（Host 可能写在 step 上）
                const price = facts.price !== '' ? facts.price : (step && step.price !== undefined && step.price !== null ? String(step.price) : '')
                const win = facts.window || (step && step.window ? String(step.window) : '')
                const discs = getDiscounts(st.discounts, prov || { id: ref, name: provName }, model)
                const isFirst = i === 0
                const isLast = i === steps.length - 1
                return h('div', { key: (model || '') + ':' + i, className: 'mb-step' },
                  h('span', { className: 'mb-idx' }, String(i + 1)),
                  h('span', { className: 'mb-prov' }, provName),
                  h('span', { className: 'mb-model' }, model),
                  isFirst ? h('span', { className: 'mb-tag primary' }, '主档') : null,
                  isLast && steps.length > 1 ? h('span', { className: 'mb-tag' }, '兜底') : null,
                  discs.length ? h('span', { className: 'mb-tag disc' }, '优惠 ' + discChipText(discs)) : null,
                  price !== '' ? h('span', { className: 'mb-fact' }, '单价 ' + price) : null,
                  win ? h('span', { className: 'mb-fact' }, '窗口 ' + win) : null,
                  h('span', { className: 'mb-facts' },
                    h('button', {
                      className: 'mb-iconbtn', title: steps.length <= 1 ? '每链至少保留 1 个档位' : '移除',
                      disabled: steps.length <= 1 || busy === 'chains',
                      onClick: () => { try { removeStep(chainId, i) } catch (e) { console.error(e) } },
                    }, '移除'),
                  ),
                )
              } catch (e) {
                console.error('[model-butler] step render failed', e)
                return h('div', { key: 'err' + i, className: 'mb-step' }, h('span', { className: 'mb-empty' }, '该档位数据异常'))
              }
            }),
      ),
      h('div', { className: 'mb-chain-foot' },
        h('button', { className: 'mb-addstep', onClick: openPicker }, '＋ 添加模型'),
        h('span', { className: 'mb-chain-total' }, '顺序为降级顺序；优惠时段内的档会自动优先尝试'),
      ),
    )
  }

  function renderChains() {
    const defs: any[] = [
      { id: 'standard', name: '日常低成本链' },
      { id: 'deep', name: '深度思考链' },
    ]
    return h('div', null,
      h('div', { className: 'mb-block-head' },
        h('span', { className: 'mb-block-title' }, '两条链'),
        h('span', { className: 'mb-block-sub' }, '按顺序逐档尝试，失败自动切换下一档'),
      ),
      defs.map((d: any) => renderChain(d.id, d.name)),
      h('div', { className: 'mb-callers' },
        h('span', { className: 'mb-c-label' }, '调用方'),
        ['主会话', '子代理', '辅助模型'].map((c: string) => h('span', { key: c, className: 'mb-caller' }, c)),
        h('span', { className: 'mb-arrow' }, '→'),
        h('code', { className: 'mb-target' }, 'standard / deep'),
        h('span', { className: 'mb-caller-note' }, '两条链按配置顺序尝试，失败自动切换下一档；命中优惠时段的档自动优先'),
      ),
    )
  }

  function renderProvCard(p: any, idx: number) {
    const id = String(p && p.id !== undefined && p.id !== null ? p.id : (p && p.name) || 'prov-' + idx)
    const models = modelList(p)
    const discovering = busy === 'discover:' + id
    return h('div', { key: id + ':' + idx, className: 'mb-provcard' },
      h('div', { className: 'mb-prov-head' },
        h('span', { className: 'mb-prov-name' }, String((p && (p.name || p.display_name)) || id || '未命名厂商')),
        h('span', { className: 'mb-prov-type' }, String((p && (p.type || p.api)) || 'openai-compatible')),
        h('span', { style: { flex: 1 } }),
        h('button', {
          className: 'mb-iconbtn' + (delArm === id ? ' mb-danger' : ''),
          title: delArm === id ? '再点一次执行删除' : '删除厂商（两次点击确认）',
          disabled: busy.indexOf('del:') === 0 || busy.indexOf('discover:') === 0,
          onClick: () => {
            try {
              // 两态确认（沙箱 iframe 里 confirm() 可能恒 false）：首击武装、再击执行
              if (delArm === id) deleteProvider(p)
              else armDelete(id)
            } catch (e) { console.error(e) }
          },
        }, delArm === id ? '确认删除' : '删除'),
      ),
      h('div', { className: 'mb-prov-body' },
        h('div', { className: 'mb-field' },
          h('label', null, 'API Key'),
          h('input', { className: 'mb-input mb-mono', readOnly: true, value: String((p && (p.maskedKey || p.masked_key)) || '未设置') }),
        ),
        h('div', { className: 'mb-field' },
          h('label', null, 'Base URL'),
          h('input', { className: 'mb-input mb-mono', readOnly: true, value: String((p && (p.baseUrl || p.base_url)) || '—') }),
        ),
        h('div', { className: 'mb-actions' },
          h('button', {
            className: 'mb-btn',
            disabled: discovering || busy.indexOf('del:') === 0,
            onClick: () => { try { discover(id) } catch (e) { console.error(e) } },
          }, discovering ? '获取中…' : '获取模型列表'),
          h('span', { className: 'mb-prov-meta' }, models.length ? '已发现 ' + models.length + ' 个模型' : '尚未获取模型列表'),
        ),
        models.length
          ? h('div', { className: 'mb-models' }, models.map((m: any, i: number) => h('code', { key: m.id + ':' + i, className: 'mb-model-code' }, m.id)))
          : null,
        h('div', { className: 'mb-disc-block' },
          h('div', { className: 'mb-disc-title' }, '模型优惠时段'),
          models.length === 0 ? h('div', { className: 'mb-disc-sum' }, '获取模型列表后，可为每个模型配置优惠时段（低价窗口自动薅）') : null,
          models.map((m: any) => {
            try {
              const discs = getDiscounts(st.discounts, p, m.id)
              return h('div', { key: m.id, className: 'mb-disc-row' },
                h('code', { className: 'mb-model-code' }, m.id),
                discs.length
                  ? h('span', { className: 'mb-tag disc' }, '优惠 ' + discChipText(discs))
                  : h('span', { className: 'mb-disc-sum' }, '无优惠'),
                h('span', { style: { flex: 1 } }),
                h('button', {
                  className: 'mb-btn',
                  onClick: () => { try { setDiscEdit({ prov: p, model: m.id }) } catch (e) { console.error(e) } },
                }, '编辑优惠时段'),
              )
            } catch (e) { console.error('[model-butler] disc row render failed', e); return null }
          }),
        ),
      ),
    )
  }

  function renderProviders() {
    return h('div', null,
      h('div', { className: 'mb-block-head' },
        h('span', { className: 'mb-block-title' }, '已接入厂商'),
        h('span', { className: 'mb-block-sub' }, 'Key 只存本机（Host 端），页面只显示掩码'),
        h('span', { style: { flex: 1 } }),
        h('button', {
          className: 'mb-btn primary',
          onClick: () => { try { setWiz({ step: 1, tplId: '', name: '', baseUrl: '', provId: '', creating: false, discovering: false, error: '' }) } catch (e) { console.error(e) } },
        }, '＋ 添加厂商'),
      ),
      providers.length === 0
        ? h('div', { className: 'mb-placeholder' }, '还没有厂商。点「＋ 添加厂商」：选厂商模板 → 粘 API Key → 自动获取模型列表。')
        : null,
      providers.map((p: any, i: number) => {
        try { return renderProvCard(p, i) } catch (e) {
          console.error('[model-butler] prov card render failed', e)
          return h('div', { key: 'errp' + i, className: 'mb-err' }, '该厂商卡片数据异常')
        }
      }),
    )
  }

  function renderUsage() {
    return h('div', null,
      h('div', { className: 'mb-block-head' },
        h('span', { className: 'mb-block-title' }, '用量'),
        h('span', { className: 'mb-block-sub' }, '按物理模型逐笔入账，可看每条链走到的档位与花费'),
      ),
      h('div', { className: 'mb-placeholder' }, '组合态（deepDDW）接入后显示账本与 Token 计划 —— 当前为「仅 DSH」模式，暂无账本数据。'),
    )
  }

  function setTabSafe(id: string) { try { setTab(id) } catch (e) { console.error(e) } }

  return h('div', { className: 'mb-panel' },
    // 头部：标题 + 一句话 + 右上状态胶囊（组合态探测占位，MVP 显示「仅 DSH」）
    h('div', { className: 'mb-head' },
      h('div', null,
        h('h2', { className: 'mb-title' }, 'Model Butler ', h('span', { className: 'mb-title-sub' }, '· 模型管家')),
        h('p', { className: 'mb-sub' }, '用最新的模型，薅尽羊毛 —— 两条链自动切换，失败自动降档，优惠时段自动薅。'),
      ),
      h('span', { className: 'mb-pill', title: 'deepDDW 组合态接入后自动探测切换' }, '仅 DSH'),
    ),
    // 页签
    h('div', { className: 'mb-tabs' },
      [['chains', '模型槽'], ['providers', '厂商与凭据'], ['usage', '用量']].map((pair: any) =>
        h('button', {
          key: pair[0],
          className: 'mb-tab' + (tab === pair[0] ? ' on' : ''),
          onClick: () => setTabSafe(pair[0]),
        }, pair[1]),
      ),
    ),
    // 错误条（任何 fetch/写操作失败都在这里显示，不崩）
    st.error ? h('div', { className: 'mb-err' }, st.error) : null,
    st.loading && emptyState ? h('div', { className: 'mb-loading' }, h('span', { className: 'mb-spin' }), '读取状态中…') : null,
    tab === 'chains' ? renderChains() : null,
    tab === 'providers' ? renderProviders() : null,
    tab === 'usage' ? renderUsage() : null,
    h('div', { className: 'mb-foot' }, 'Model Butler · 模型管家 · DSH 插件 v0.1.0'),
    // 弹层
    pickerChain
      ? h(ModelPicker, {
          providers: providers,
          onPick: (p: any, m: any) => appendStep(pickerChain, p, m),
          onClose: () => { try { setPickerChain('') } catch (e) { console.error(e) } },
        })
      : null,
    discEdit
      ? h(DiscountEditor, {
          edit: discEdit,
          discounts: st.discounts,
          busy: busy === 'discounts',
          onSave: (key: string, entries: any[]) => {
            try {
              setDiscEdit(null)
              saveDiscounts(key, entries)
            } catch (e) { console.error(e) }
          },
          onClose: () => { try { setDiscEdit(null) } catch (e) { console.error(e) } },
        })
      : null,
    wiz
      ? h(ProviderWizard, {
          wiz: wiz,
          setWiz: setWiz,
          providers: providers,
          reload: reload,
          onClose: () => { try { setWiz(null) } catch (e) { console.error(e) } },
        })
      : null,
    toast ? h('div', { className: 'mb-toast' }, toast) : null,
  )
}

/* ════════════════════════ 主入口 ════════════════════════ */

/**
 * 注册守卫：把「等槽声明再注册」包进 ctx.effect；槽已声明则立即执行，
 * 未声明则在其声明调用内执行——两种顺序都正确。每个回调各自 try/catch：
 * settings.section 一次抛错会打挂整个插件 fiber（DSH 显示 Failed to load plugins）。
 */
export function apply(ctx: any) {
  try {
    ctx.effect(() => {
      try {
        ctx.slots.inject('settings.section', () => {
          try {
            ctx.slots.register(
              { name: 'settings.section', id: 'model-butler', order: 100, label: () => 'Model Butler' },
              () => h(Panel),
            )
          } catch (e) { console.error('[model-butler] settings.section register failed', e) }
        })
      } catch (e) { console.error('[model-butler] settings.section inject failed', e) }
    }, 'model-butler: settings.section')
  } catch (e) { console.error('[model-butler] apply failed', e) }
}
