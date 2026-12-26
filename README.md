# Model Butler · 模型管家

> **用最新的模型，薅尽羊毛。** — DSH (DeepSeek Harness) 插件。
> 两条模型链（`standard` 日常低成本链 / `deep` 深度思考链），失败自动切换下一档；厂商凭据与模型列表自动获取；按模型的优惠时段（多时段、各带折扣）自动优先尝试。

[![dsh plugin](https://img.shields.io/badge/dsh-plugin-blue)](https://github.com/ccch713/model-butler)

## 是什么

- **两条链**：`standard` / `deep` 两个别名统一管理模型降级顺序（调用方绑定在路线图）。
  - `standard` 日常低成本链：如 DeepSeek-Flash → glm-5.3-flash → mimo-v2.6-flash
  - `deep` 深度思考链：如 MiniMax-M4 → glm-5.4 → mimo-v2.6-pro
- **失败自动切换**：第 1 档失败（额度烧穿 / 限流 / 超时）→ 自动降下一档。
- **优惠时段自动优先**：每个模型可设多个优惠时段（如 00:30–08:30 50% off、12:00–14:00 20% off），命中时段的档自动优先尝试。
- **自动获取模型列表**：配好厂商后一键拉取模型清单（厂商 /models 不支持时用内置种子列表兜底）。
- **两种活法**：装进 DSH 单独用（独立态）；配 deepDDW 一起用（组合态）——同一张管理页，多出账本 / Token 计划 / 水位。
- **面向「AI 使用的普通人」**：选厂商 → 粘 API Key → 自动抓模型列表 → 选进两条链。零手填模型 id、零配置文件、零命令行。

## 安装（草稿，待发布）

```bash
dsh plugin --profile web add @deepddw/model-butler
```

配置入口：设置 → Model Butler。

## UI 预览

`docs/ModelButler-设置页-demo-v3.html`（可交互 demo：`#providers` / `#usage` / `#solo` / `#wizard` / `#disc`）。

## 开发

```bash
npm install
npm run build      # tsdown → lib/client.js (__ModuleLoader__ lazy-CJS)
```

## 许可

MIT

## 现状与路线图

已实现：厂商凭据（掩码存储）、自动获取模型列表、`standard` / `deep` 两条链的有序降级（额度烧穿/限流/超时自动切下一档）、每模型多段优惠时段录入与命中优先、设置页（DSH 设置 → Model Butler）。

路线图：调用方自动绑定（主会话/子代理/辅助模型默认走链）、用量计量与账本、Token 计划/积分折算与水位预切换、日预算闸、与 deepDDW 的组合管理页。
