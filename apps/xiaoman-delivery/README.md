# Xiaoman Delivery Engine V1.0

**小满文件交付引擎**（`apps/xiaoman-delivery`）是独立于 QFlareBot Agent Runtime 与 Artifact Engine 的私有文件存储、256-bit 短期授权分享、`HTTP 302` R2 预签名直连下载、7 天生命周期自动治理及可视化文件资产管理基础设施。

---

## 核心特性

- **默认全私有存储**：基于私有 Cloudflare R2 + 物理路径解耦（`artifacts/{generated|user-uploads|previews|exports}/{YYYY}/{MM}/{uuid}`），杜绝文件名冲突、路径穿越与 URL 猜测。
- **高强度密码学 Token**：256-bit Web Crypto CSPRNG Base64URL Token，D1 `file_shares` 表**仅保存 `SHA-256` 哈希**，全链路访问日志自动脱敏。
- **零 Worker 大文件代理 + 原生断点续传**：`GET /d/:token` 通过 D1 单条原子条件 SQL 扣减次数后返回 `HTTP 302` 重定向至 `60–300s` R2 S3 Presigned GET URL（内置 RFC 5987 中文文件名与原生 `Range: bytes=...` `206 Partial Content` 支持）。
- **防 QQ 链接扫描误扣次数**：展示面 `GET /s/:token` 与探测面 `HEAD /d/:token` 永远零次数消耗，仅用户主动点击下载才扣减额度并写入 `download_events` 审计表。
- **三层正交生命周期与退避回收**：正式文件保留 **7 天**、预览临时文件保留 **24 小时**、分享链接默认有效 **24 小时**、下载签名有效 **300 秒**；Cron (`*/15 * * * *`) 自动回收过期 R2 对象并在故障时按指数退避重试。
- **内置响应式 `XIAOMAN FILE CENTER`**：单 Worker 同源承载 `/dashboard` 桌面端与移动端文件中心，支持多维筛选、SHA-256 核验、版本历史、重签发/撤销分享与审计追踪。

---

## 目录结构

```text
apps/xiaoman-delivery/
├── migrations/
│   ├── 0001_delivery_engine_v1.sql   # D1 六表正交初始化迁移
│   └── 0001_rollback.sql             # 安全逆序回滚脚本
├── src/
│   ├── index.ts                      # Hono Download Worker 入口 (fetch + scheduled Cron)
│   ├── types.ts                      # 零 any 严格类型与错误码定义
│   ├── storage/storage-adapter.ts    # 原生 R2Bucket + aws4fetch SigV4 双通道存储适配器
│   ├── repositories/file-repository.ts # D1 文件、版本、对象映射、概览与任务仓储
│   ├── services/
│   │   ├── token-service.ts          # 256-bit CSPRNG Token 签发与 SHA-256 哈希核验
│   │   ├── share-service.ts          # 分享创建、D1 原子条件下载计数、即时撤销
│   │   ├── audit-service.ts          # IP 隐私哈希与终端类型识别审计服务
│   │   └── expiration-service.ts     # 7d/24h 到期状态流转与 R2 指数退避物理清理
│   ├── middleware/security.ts        # Token 脱敏请求日志、常量时间 Bearer 鉴权、滑窗限流
│   ├── routes/
│   │   ├── api.ts                    # 管理控制面 API (/api/*)
│   │   └── public-download.ts        # 公开交付面 (/s/:token 详情页 & /d/:token 302 跳转)
│   ├── ui/dashboard.ts               # 响应式 XIAOMAN FILE CENTER 前端界面
│   └── utils/crypto.ts               # Web Crypto、RFC 5987 中文编码、URL 脱敏工具
├── test/                             # 基于真实 Node SQLite + SigV4 R2 模拟器的验收测试套件
└── docs/
    ├── DEPLOYMENT.md                 # 部署与运维说明
    ├── ENV-VARIABLES.md              # 环境变量与密钥清单
    ├── API.md                        # HTTP API 接口文档
    ├── TEST-REPORT.md                # 自动化测试验收报告
    └── OPEN-ISSUES.md                # 已知架构权衡与演进清单
```
