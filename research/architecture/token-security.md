# Xiaoman Delivery Engine V1.0 — Token 密码学与访问控制安全设计

## 1. Token 威胁模型与设计要求

在开源项目审计中，我们发现 `PocketChest`（~30.8-bit `Math.random()` 明文取件码）、`R2-Explorer`（40-bit 明文 Hex JSON 名）和 `CloudPaste`（低熵 `slug` + 明文密码表）均无法抵御离线拖库或在线穷举攻击。小满分享 Token 严格满足以下安全指标：

| 安全维度 | 强制规范 | 具体实现 |
| --- | --- | --- |
| 随机源 | Web Crypto CSPRNG | `crypto.getRandomValues(new Uint8Array(32))` |
| 随机熵 | **256 bits** | 32 字节原始随机熵，穷举空间 $2^{256} \approx 1.15 \times 10^{77}$ |
| 编码格式 | Base64URL（无填充 `=`） | 固定 43 个字符（字符集 `[A-Za-z0-9_-]`），URL 绝对安全，无需二次百分号转义 |
| 数据库持久化 | **仅存 SHA-256 哈希** | `file_shares.token_hash = HEX(SHA-256(token))`（64 位小写十六进制），D1 **永不落盘明文 Token** |
| 可辨识前缀 | 仅保留前 6 位掩码提示 | `file_shares.token_prefix` 保存前 6 字符（仅约 36 bit，剩余 220 bit 不可逆），供 Dashboard 区分多条链接 |
| 日志脱敏 | 零明文日志记录 | 自定义 Hono 脱敏中间件将 `/s/<token>`、`/d/<token>`、`/api/shares/<token>` 替换为 `[REDACTED:xxxxxx…]` |

---

## 2. Token 生成、验证与前置格式过滤流程

```mermaid
flowchart LR
    Gen["创建分享请求"] --> CSPRNG["crypto.getRandomValues(32 bytes)"]
    CSPRNG --> B64["Base64URL 编码 (43 chars)"]
    B64 --> Hash["Web Crypto SHA-256"]
    Hash --> Store["写入 D1 file_shares.token_hash<br/>(明文仅在本次 201 响应返回一次)"]

    Req["用户访问 /s/:token 或 /d/:token"] --> Regex{"正则预检:<br/>/^[A-Za-z0-9_-]{43}$/"}
    Regex -- "不匹配" --> Reject400["直接返回 404/400<br/>零 D1 查询开销"]
    Regex -- "匹配" --> ReqHash["计算 SHA-256(token)"]
    ReqHash --> Lookup["D1 UNIQUE 索引查询 token_hash"]
```

- **为什么由于数据库泄漏也能保证绝对安全？**
  即使攻击者获取到整个 D1 `file_shares` 表的备份，由于每条 Token 具备 256-bit 均匀随机熵，彩虹表与 GPU 暴力哈希碰撞在计算上完全不可行，攻击者无法还原出任何一个可用的 `/s/<token>` 链接。
- **管理端重新生成下载链接**：由于服务端不保存明文 Token，Dashboard“复制链接”仅在刚创建分享时直接可用；后续从列表对已有文件再次分享时，点击“重新生成下载链接”将立即签发一条全新的 256-bit Token（可选择是否同时撤销旧分享链接）。

---

## 3. 并发安全的原子下载次数控制

在 `302` 重定向架构下，Download Worker 不代理后续 R2 数据流，无法感知客户端浏览器是否在跳转到 R2 后拔掉网线。因此我们明确将 **`download_count` 定义为“成功签发短期 R2 下载授权 (`302 Location`) 的次数”**。

为彻底消除 `CloudPaste` 与 `R2-Explorer` 中“先 `SELECT` 检查 `count < max`，再 `UPDATE count + 1`”的并发竞态（TOCTOU），小满采用 **单条 SQL 条件原子更新**：

```sql
UPDATE file_shares
SET download_count = download_count + 1,
    last_accessed_at = ?1,
    updated_at = ?1
WHERE token_hash = ?2
  AND revoked_at IS NULL
  AND expires_at > ?1
  AND (max_downloads IS NULL OR download_count < max_downloads)
  AND EXISTS (
    SELECT 1 FROM artifacts a
    WHERE a.id = file_shares.file_id
      AND a.status = 'active'
      AND a.deleted_at IS NULL
      AND a.expires_at > ?1
  );
```

### 原子性证明
- Cloudflare D1 底层运行在单主序列化 SQLite 事务引擎上，上述单条 `UPDATE` 语句在同一数据库写锁内完成**条件判定 + 跨表文件存活确认 + 计数自增**；
- 执行后检查 `result.meta.changes`：
  - 若 `changes === 1`：代表本次请求成功抢占到唯一一个有效下载名额，立即签发 300s R2 Presigned URL 并写 `grant_issued` 审计事件；
  - 若 `changes === 0`：再执行一次轻量只读 `SELECT` 精确诊断拒绝原因（Token 不存在 `404` / 已被撤销 `410` / 分享已过期 `410` / 文件已过期或删除 `410` / 次数已耗尽 `403`），写入对应 `denied_*` 审计事件并返回友好提示页。
- 即使 50 个并发请求在同一毫秒冲击 `max_downloads = 3` 的分享链接，也**严格只有 3 个请求能拿到 `changes === 1` 并获得 `302` 授权**！

---

## 4. 防 QQ 扫描与防滥用多层防护

1. **展示与下载端点职责隔离**：
   - `GET /s/:token`：只读查询文件与分享状态，渲染 HTML 详情卡片（含文件图标、名称、大小、SHA-256、有效期倒计时及下载按钮），**绝不调用原子扣次 SQL，绝不生成 R2 签名 URL**。QQ 聊天窗口自动触发的 URL 安全检测与卡片抓取只会命中 `/s/:token`，消耗次数恒为 `0`。
2. **`HEAD` 探测零消耗保护**：
   - `HEAD /s/:token` 与 `HEAD /d/:token` 在路由入口显式识别 `c.req.method === 'HEAD'`，仅校验状态并返回 HTTP 头部，不递增 `download_count`。
3. **不依赖易伪造的 `User-Agent` 做身份鉴权**：
   - `User-Agent` 仅用于提取 `client_hint`（`qq_windows` / `qq_mobile` / `qq_scanner` / `browser`）记录到 `download_events` 审计日志，绝不作为放行或免鉴权依据。
4. **基于隐私哈希 IP 的滑窗限流**：
   - 对客户端 IP 计算带每日旋转盐值的 `SHA-256(ip + salt)`（保护用户隐私不存明文 IP），对高频异常请求（如单 IP 每分钟过多无效 Token 试探或高频刷 `/d/:token`）直接返回 `429 Too Many Requests` 并记录 `denied_rate_limit`。
