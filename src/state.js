/**
 * Model Butler — 状态存取（~/.dsh/model-butler/state.json，chmod 600，原子写）。
 *
 * 读不到文件 = 空状态；写盘 = 写 tmp 再 rename。写操作经 promise 链串行化，
 * 避免并发路由互相覆盖。
 */
import { mkdir, readFile, rename, writeFile, chmod, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { normalizeState } from './core.js'

export function defaultStatePath() {
  return join(homedir(), '.dsh', 'model-butler', 'state.json')
}

export class StateStore {
  /** @param statePath - 状态文件绝对路径；测试传临时路径 */
  constructor(statePath = defaultStatePath(), logger) {
    this.path = statePath
    this.logger = logger
    /** 串行化 update 的 promise 链尾 */
    this._queue = Promise.resolve()
    this._cached = undefined
  }

  /**
   * 读状态（带缓存：mtime 未变则复用上次结果）。
   * - 文件不存在 → 空状态（正常首启）
   * - JSON 解析失败 → 把坏文件改名 `.corrupt-<ts>` 留现场，然后抛错（调用方 500；
   *   绝不静默当空状态覆盖，那会丢用户配置）
   * - 其他 IO 错误（权限等）→ 原样抛
   */
  async get() {
    let st
    try {
      st = await stat(this.path)
    } catch (error) {
      if (error?.code === 'ENOENT') return normalizeState(undefined)
      throw error
    }
    if (this._cached && this._cached.mtimeMs === st.mtimeMs && this._cached.size === st.size) {
      return this._cached.state
    }
    const text = await readFile(this.path, 'utf8')
    let raw
    try {
      raw = JSON.parse(text)
    } catch (error) {
      // 备份路径等本机信息只进日志；对外错误消息不携带路径
      const warn = (...args) => { if (this.logger?.warn) this.logger.warn(...args); else console.warn(...args) }
      const backup = `${this.path}.corrupt-${Date.now()}`
      try {
        await rename(this.path, backup)
        warn(`[model-butler] state.json 解析失败，已备份为 ${backup}；本次请求将收到错误，下次访问按空状态开始`)
      } catch {
        warn(`[model-butler] state.json 解析失败，且备份改名失败（文件保留在原位）: ${this.path}`)
      }
      this._cached = undefined
      throw new Error(`state.json 不是合法 JSON，已拒绝加载以保护现场（配置已备份，未覆盖）：${error?.message ?? error}`)
    }
    const state = normalizeState(raw)
    this._cached = { mtimeMs: st.mtimeMs, size: st.size, state }
    return state
  }

  /** 读-改-写（串行化）。mutator 收到规整后的状态，返回新状态或原地修改。 */
  update(mutator) {
    const run = this._queue.then(async () => {
      const state = await this.get()
      const next = normalizeState(await mutator(structuredClone(state)) ?? state)
      await this._save(next)
      this._cached = undefined // 下次 get 重新 stat，保持 mtime 语义一致
      return next
    })
    // 链上吞掉 rejection 继续排下一笔，但把错误抛给本次调用方
    this._queue = run.catch(() => {})
    return run
  }

  async _save(state) {
    const dir = dirname(this.path)
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`
    const body = JSON.stringify(state, null, 2)
    await writeFile(tmp, body, { mode: 0o600 })
    await chmod(tmp, 0o600)
    await rename(tmp, this.path)
  }
}
