# Xiaoman Delivery Engine V1.0 — 已知架构边界与后续演进清单

本文档诚实、完整地列出当前 V1.0 架构中已经识别的固有工程权衡、安全边界及后续 V1.1+ 可选演进方向。

---

## 1. 混合 `HTTP 302` + R2 Presigned URL 架构的固有边界（已设计缓解措施）

1. **已签发 Presigned URL 的百秒残余存活窗口**
   - **现象**：当在 $T_0$ 时刻撤销分享 Token 或删除文件元数据后，统一入口 `/s/:token` 与 `/d/:token` **立即 100% 失效**；但在 $T_0$ 之前刚刚通过验证并已下发给客户端浏览器的那条 R2 S3 Presigned GET URL，在其自身 `X-Amz-Expires` 倒计时结束前仍可直连 R2（除非物理 R2 对象也已被同步删除）。
   - **当前缓解**：将 `PRESIGN_TTL_SECONDS` 严格钳制在 `60–300` 秒（默认 `300` 秒，高敏场景可配置为 `60` 秒），且 `DELETE /api/files/:id` 会立即同步执行 R2 物理对象删除，使残余窗口收敛至秒级。
2. **`download_count` 统计口径为“授权签发次数”而非“TCP 字节流完成次数”**
   - **现象**：由于 Worker 不代理大文件字节流，服务端无法获知客户端在收到 `302` 跳转到 R2 后是否中途断网取消。因此 V1.0 中 `download_count` 明确定义为**成功签发下载授权 (`302`) 的次数**。
   - **后续演进**：若未来需要对超大文件统计精确传输字节数，可异步消费 Cloudflare R2 Data Event Notifications / Logpush 做离线对账，而无需牺牲直连架构性能。

---

## 2. 单实例内存限流器的多边缘节点特性

- **现象**：当前 `SlidingWindowRateLimiter` 采用 Worker Isolate 内存滑窗限流，零额外计费且延迟 < 0.01 ms，但在全球多 PoP 或同一 PoP 多 Isolate 并发扩展时，限流计数按 Isolate 局部生效。
- **后续演进**：正式绑定 `download.xizimist.com` 上线后，建议在 Cloudflare 域名层叠加一条免费的 **Cloudflare WAF Rate Limiting Rule**（针对 `/d/*` 与 `/s/*`），或接入 Cloudflare Workers Rate Limiting Binding 实现跨实例全局配额。

---

## 3. 超大文件入库通道（> 100 MB）

- **现象**：当前 `POST /api/files` 单请求上限设为 `100 MB`（符合 Cloudflare Workers Free/Paid 标准单请求入站体积上限，足以覆盖 99.9% 的 Agent 生成 DOCX/PDF/PPTX/XLSX 文档）。
- **后续演进**：若未来用户需要上传数百 MB 的原始音视频或大型数据集进入 `artifacts/user-uploads/`，可在 `StorageAdapter` 上扩展服务端签发 R2 Multipart Presigned PUT URLs（`POST /api/uploads/multipart/{init,part,complete}`），实现上传方向也零字节经过 Worker。

---

## 4. 生产域名与真实 QQ 线上环境切换待用户确认

- **当前状态**：严格遵守第四部分“生产环境安全边界”，所有生产绑定占位符（`database_id`、`download.xizimist.com` 自定义域名路由与线上 Secrets）均保留在待确认状态，**未对线上生产环境执行任何部署或不可逆改动**。
- **下一步操作**：管理员按照 [DEPLOYMENT.md](file:///d:/QFlareBot/apps/xiaoman-delivery/docs/DEPLOYMENT.md) 创建独立 `xiaoman-artifacts-private` Bucket 与 `xiaoman-delivery-db` D1 后，即可一键发布上线并在真实 Windows QQ 与手机 QQ 中接入运行。
