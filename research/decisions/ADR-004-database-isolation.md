# ADR-004: 独立 Delivery D1 六表解耦与系统边界隔离

- **状态**：已采纳（Accepted）
- **日期**：2026-12-22
- **关联模块**：`apps/xiaoman-delivery/migrations/0001_delivery_engine_v1.sql`, `d:\qflarebot-plugin-agent\src\artifacts\delivery-client.ts`

## 背景与问题

QFlareBot 现有架构包含核心运行时 (`packages/runtime`) 以及运行在插件上下文中的 Agent Runtime & Artifact Engine (`d:\qflarebot-plugin-agent`)。如果将下载网关、分享表、审计流水与文件中心 Dashboard 直接塞进 `qflarebot-plugin-agent` 或修改 QFlareBot 核心数据库表结构：
1. 每次用户点击下载或管理员浏览 File Center 都会唤醒庞大的 Agent 插件 Bundle（> 1.2 MB），浪费内存与冷启动时间；
2. 违反开发纪律第 4 条（“不随意修改原有数据库结构”）与第六部分系统解耦要求；
3. 未来接入 Telegram Bot、桌面客户端或重构 QQ Bot 框架时，文件资产系统将无法独立演进。

## 决策

1. **工程与运行时物理隔离**：在 `d:\QFlareBot\apps\xiaoman-delivery` 建立完全独立的 Cloudflare Worker 应用，绑定独立 D1 数据库 `DELIVERY_DB` 与私有 R2 `ARTIFACTS_BUCKET`，对外提供自定义域名 `download.xizimist.com`。
2. **D1 内部六表职责正交拆分**：建立 `storage_objects`（R2 物理对象与清理重试状态）、`artifacts`（业务文件资产与 `owner_id` 隔离）、`artifact_versions`（版本追溯）、`file_shares`（Token 哈希与次数控制）、`download_events`（安全审计流水）、`artifact_jobs`（任务执行指标），杜绝单表大杂烩。
3. **跨系统窄契约集成**：`qflarebot-plugin-agent` 仅通过薄客户端 `XiaomanDeliveryClient` 调用 Delivery Engine 的 `/api/files` 与 `/api/files/:id/shares` REST 接口（支持注入自定义 `fetch` 以便在本地测试或 Cloudflare Service Bindings 模式下零公网损耗直调），**完全不触碰 `providers/*` 文件生成代码与 QFlareBot 核心包**。

## 后果与收益

- **正面收益**：Delivery Worker 冷启动极快、故障域完全隔离、迁移脚本 `0001_delivery_engine_v1.sql` 与回滚脚本 `0001_rollback.sql` 100% 独立可控，现有 QFlareBot 全部包与 956+ 单元测试零破坏。
