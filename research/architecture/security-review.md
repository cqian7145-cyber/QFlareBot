# Xiaoman Delivery Engine V1.0 — 安全审查与威胁建模报告

本文档对照任务书第三、六、七部分全部安全要求，建立完整的 STRIDE 威胁评估与防护落地清单。

---

## 1. 核心安全风险与防护措施对照表

| 编号 | 威胁场景 | 攻击向量分析 | 小满落地防护机制 | 验证测试项 |
| --- | --- | --- | --- | --- |
| **S-01** | 私有 R2 被绕过直连读取 | 开启 `r2.dev` 或静态自定义域名导致猜中路径即可免鉴权下载 | Bucket 100% 私有；`object_key` 采用 `artifacts/{category}/{YYYY}/{MM}/{uuid}` 随机 UUIDv4；仅接受带短期 SigV4 签名的请求 | `security.test.ts`: 未签名或伪造签名请求 R2 模拟端点返回 `403` |
| **S-02** | 分享 Token 被暴力穷举或离线破解 | 使用 `Math.random()` 短码（如 6 位取件码）或 D1 明文保存 Token | 强制 `crypto.getRandomValues(32)` (256-bit CSPRNG) Base64URL 43 字符；D1 `file_shares` **仅保存 `SHA-256(token)`** | `security.test.ts`: 校验长度/字符集/熵分布，核查 D1 全表不含明文 Token |
| **S-03** | 日志、监控或 Referer 泄露明文 Token | Hono 默认 `logger()` 打印路径，或跳转时 `Referer` 把 `/s/:token` 带给第三方 | 禁用默认 `logger()`，编写专用 `redactedLogger` 掩码路径并剥离 Query；`wrangler.jsonc` 开启 `redact_query_string: true`；响应强制携带 `Referrer-Policy: no-referrer` | `security.test.ts`: 拦截 `console.log/error` 断言任何请求日志绝不出现完整 Token |
| **S-04** | 高并发并发刷取突破 `max_downloads` | 先 `SELECT` 读次数再 `UPDATE + 1` (TOCTOU 竞态) | D1 单条条件 `UPDATE ... SET download_count = download_count + 1 WHERE ... download_count < max_downloads` 并校验 `meta.changes === 1` | `download-and-range.test.ts`: 20 路 `Promise.all` 并发冲击 `maxDownloads=3`，严格仅 3 次返回 `302` |
| **S-05** | QQ 链接预览机器人耗尽下载次数 | 聊天窗口发送下载链接后，QQ 服务器自动请求 URL 抓取标题卡片 | QQ 统一发送 `/s/:token` 详情页（0 消耗）；`HEAD /d/:token` 显式分支拦截（0 消耗）；仅真实点击 `GET /d/:token` 才扣次数 | `qq-delivery-and-clients.test.ts`: 模拟 QQ 扫描器连续请求 `/s/:token` 与 `HEAD /d/:token`，断言 `download_count === 0` |
| **S-06** | 跨用户越权访问 / 删除 (IDOR) | 用户 A 调用 `GET/DELETE /api/files/:id` 操作用户 B 的文件 | 管理面接口强制校验 `actor.isAdmin \|\| file.owner_id === actor.ownerId`；越权访问统一拒绝并记录审计 | `security.test.ts`: User A 尝试读取/分享/删除 User B 文件返回 `403` |
| **S-07** | 同名文件覆盖或路径穿越注入 | 用户上传 `../../etc/passwd` 或两个用户均生成 `报告.docx` | `storage_key` 完全由服务端随机 UUID 生成；业务文件名清洗路径分隔符与控制字符后仅用于 `response-content-disposition` | `security.test.ts`: 相同文件名及含 `../` 特殊字符文件名上传互不冲突、Key 恒安全 |
| **S-08** | 撤销或过期后仍被边缘 CDN 缓存放行 | `302` 响应未禁缓存导致浏览器或代理直接复用旧重定向 | `/s/:token` 与 `/d/:token` 统一返回 `Cache-Control: private, no-store, no-cache, must-revalidate`；R2 Presigned URL 有效期钳制在 `60–300` 秒 | `security.test.ts` & `lifecycle.test.ts`: 撤销/删除后下一毫秒请求 `/d/:token` 立即返回 `410` |
| **S-09** | 管理 API 密钥计时侧信道攻击 | 使用 `===` 比较 Bearer Token 泄露前缀匹配耗时 | 采用常量时间 `timingSafeEqual`（双侧 SHA-256 后按位异或比较）验证管理密钥 | 代码审计 + `security.test.ts` 鉴权用例验证 |
| **S-10** | 文件传输篡改或静默损坏 | 上传或断点续传拼接字节不一致 | 入库强制计算并核对 `SHA-256`（若调用方传入 `expectedSha256` 不匹配直接 `422` 拒收）；详情页与 Dashboard 公示完整 `SHA-256` | `download-and-range.test.ts`: 全量下载与多分段 `Range 206` 拼接后重算 `SHA-256` 100% 一致 |

---

## 2. 混合 `302` 架构固有安全边界声明

1. **已签发 R2 Presigned URL 的百秒残余窗口**：
   当管理员或用户在 $T_0$ 时刻撤销 D1 中的 Token，自 $T_0$ 起任何访问 `/s/:token` 或 `/d/:token` 的请求**立即 100% 失效**。但如果在 $T_0 - 10\text{s}$ 时某客户端已经通过验证并拿到了有效期为 `300s` 的 R2 Presigned URL，则该底层 R2 URL 在 $T_0 + 290\text{s}$ 前仍可直连 R2（因为 R2 边缘节点验证 SigV4 签名时不回调 D1）。通过将 `PRESIGN_TTL_SECONDS` 严格限制在 `60–300` 秒（敏感环境可调为 `60` 秒），我们在“零 Worker 大文件带宽代理”与“秒级撤销收敛”之间取得了工业界最优平衡。
2. **`download_count` 的精确工程语义**：
   在 HTTP `302` 直连架构下，`download_count` 精确记录**“通过权限验证并成功签发 R2 短期下载授权的次数”**。结合 `download_events` 审计表，管理员可在 File Center 清晰查看每一次浏览、探测、授权签发与拦截拒绝的时间线。
