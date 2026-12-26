/**
 * Model Butler（模型管家）— Host 半边。
 *
 * 职责：
 * 1. 状态：~/.dsh/model-butler/state.json（chmod 600，原子写）
 * 2. HTTP：/api/model-butler/*（providers CRUD / discover / chains / discounts / test）
 * 3. LLM：ctx.llm.registerAdapter(['butler'], ButlerAdapter) —— standard / deep 两条链自动降级
 *
 * 适配器是鸭子类型实现（registerAdapter 只调 providerInfo()/providerRetryPolicy()，
 * 不做 instanceof 校验），故不 import @deepseek-ai/dsh-llm，保持零依赖。
 */
import { StateStore } from './state.js'
import { ButlerAdapter } from './adapter.js'
import { registerRoutes } from './http.js'

export const name = 'model-butler'
export const inject = ['llm', 'webServer']

export function apply(ctx, config = {}) {
  const logger = ctx.logger
  const statePath = typeof config.statePath === 'string' && config.statePath.length > 0
    ? config.statePath
    : undefined
  const store = new StateStore(statePath, logger)

  ctx.inject(['llm'], (child) => {
    const adapter = new ButlerAdapter(() => store.get(), child.logger)
    child.llm.registerAdapter(['butler'], adapter) // 内部走 child.effect，随注入 fiber 释放
    logger?.info?.('[model-butler] llm adapter "butler" 已注册（standard / deep）')
  })

  ctx.inject(['webServer'], (child) => {
    try {
      registerRoutes(child, store)
      logger?.info?.('[model-butler] HTTP 路由 /api/model-butler/* 已注册')
    } catch (e) {
      console.error('[model-butler] HTTP 路由注册失败:', e && e.stack || e)
    }
  })
}
