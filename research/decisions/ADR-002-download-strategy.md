# ADR-002: 采用 /s/:token 详情落地页 + /d/:token HTTP 302 短期预签名重定向下载策略

- **状态**：已采纳（Accepted）
- **日期**：2026-12-22
- **关联模块**：`apps/xiaoman-delivery/src/routes/public-download.ts`

## 背景与问题

小满在 QQ 私聊或群聊中交付文件时面临三大现实挑战：
1. 若像 `PocketChest` / `R2-Explorer` 那样由 Worker 流式代理所有下载字节，不仅大文件（如几十 MB 的含图路演 PPTX/PDF）会持续占用 Worker 实例并极易踩中手写 `Range` 协议 Bug（如 `FlareDrive` `get.ts` 误返 `200` 损坏续传文件），高并发下还会造成不必要的边缘计算开销。
2. 若像 `r2-web` 那样直接把 R2 S3 Presigned URL 发到 QQ 聊天框，URL 长达数百字符极易折断，且在有效期内无法主动撤销、无法限制下载次数、无法记录访问审计。
3. 若只提供单一的 `302` 下载链接发进 QQ，Windows QQ 与手机 QQ 的安全扫描/URL 预览爬虫会在用户点开前自动发起 `GET` 或 `HEAD` 抓取，瞬间吃掉用户的 `max_downloads` 额度（正如 `CloudPaste` `/api/share/get/:slug` 所犯的错误）。

## 决策

采用 **双端点两阶段 + HTTP 302 短期预签名直连** 架构：
1. **QQ 消息交付入口统一为 `GET https://download.xizimist.com/s/:token`**：
   - 返回轻量、无外部依赖的响应式中文下载详情页（含 OpenGraph 元信息、文件名、格式徽标、文件大小、SHA-256 校验值、过期倒计时以及“立即下载”主按钮）；
   - **绝不消耗 `download_count`，绝不提前生成 R2 Presigned URL**。
2. **实际下载触发入口为 `GET https://download.xizimist.com/d/:token`**：
   - 首部显式拦截 `c.req.method === 'HEAD'`（针对 Hono `#dispatch` 将 `HEAD` 路由至 `GET` 处理器的底层行为），对 `HEAD` 仅返回文件元数据头且不扣减次数；
   - 对真实 `GET` 请求，执行 D1 原子条件 `UPDATE` 扣减次数、写入 `download_events` (`grant_issued`)，并返回 `HTTP 302 Found`（携带 `Cache-Control: private, no-store` 与 `Referrer-Policy: no-referrer`）指向 `60–300` 秒有效期的 R2 S3 Presigned GET URL；
   - 客户端浏览器跟随 `302` 直连 Cloudflare R2 S3 网关，原生获得 `Range: bytes=...` → `206 Partial Content` 断点续传支持。

## 后果与收益

- **正面收益**：彻底免疫 QQ 预览机器人误扣次数；Worker 零字节代理大文件；原生享受 R2 官方 S3 边缘网关的 `206` 断点续传稳定性；用户点击撤销后统一入口毫秒级失效。
- **已知权衡**：`download_count` 度量的是“成功签发 `302` 下载授权次数”而非客户端 TCP 传输完成次数；撤销发生前已签发的 Presigned URL 在其剩余 60–300 秒窗口内仍可访问 R2。
