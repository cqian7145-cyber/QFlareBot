# ADR-003: 采用 256-bit CSPRNG 不透明随机 Token + D1 仅存 SHA-256 哈希

- **状态**：已采纳（Accepted）
- **日期**：2026-12-22
- **关联模块**：`apps/xiaoman-delivery/src/services/token-service.ts`

## 背景与问题

我们需要为分享链接选择凭证形态。常见备选方案有三种：
- **方案 A：短取件码 / 短 Slug（30~48 bit）+ 可选密码**（`PocketChest`、`R2-Explorer`、`CloudPaste` 采用）：易被在线穷举，且多出来的密码输入步骤在手机 QQ 内置浏览器体验繁琐，若把 `?password=` 拼入 URL 又会造成日志泄露。
- **方案 B：无状态自包含 JWT / HMAC 签名串**（`CloudPaste` `ProxySignatureService` 采用）：无需查库即可验签，但**无法在不维护黑名单表的情况下实现单链接即时撤销与精确的最大下载次数原子扣减**，且 Token 体积冗长、暴露内部载荷结构。
- **方案 C：高熵不透明密码学随机 Token（Opaque CSPRNG Token）+ 数据库仅存单向 SHA-256 哈希**。

## 决策

全面采用 **方案 C**：
1. 每次创建分享时调用 `crypto.getRandomValues(new Uint8Array(32))` 生成 **256 bit** 随机字节，编码为 43 字符无填充 Base64URL 字符串（如 `8fK9aB2x...`）。
2. 明文 Token **仅在创建分享接口 (`POST /api/files/:id/shares` 或 `POST /api/files`) 的返回值中出现一次**，用于拼装 `/s/<token>` 发送给用户。
3. D1 `file_shares` 表仅持久化 `token_hash = HEX(SHA-256(token))`（建立 `UNIQUE` 索引）以及前 6 位 `token_prefix`（供管理界面识别）。
4. 请求进入时先通过正则 `/^[A-Za-z0-9_-]{43}$/` 零成本拦截非法格式，再计算 `SHA-256` 走 D1 唯一索引精确匹配。
5. 全链路日志中间件强制脱敏路径中的 Token，仅保留 `token_prefix`。

## 后果与收益

- **正面收益**：无需密码即可凭 256-bit 熵抵御任何在线穷举；即便 D1 数据库发生只读泄露，攻击者也无法从 `token_hash` 逆推出任何有效下载链接；天然支持在 D1 行上挂载即时撤销 (`revoked_at`) 与原子下载计数 (`download_count`)。
- **使用约束**：由于服务端不存明文 Token，管理员后续若在 Dashboard 需再次获取某个旧文件的分享地址，直接一键“重新生成分享链接”即可签发新 Token（旧链接可选保留或一键撤销）。
