# Xiaoman Delivery Engine V1.0 — 文件与分享三层生命周期设计

## 1. 三层生命周期严格解耦模型

任务书第五部分明确要求：**“文件过期和分享链接过期必须是两个独立概念。不能因为分享链接过期就直接删除文件，也不能因为某个分享链接被撤销就删除原始文件。”**

小满建立了互不混淆的 **三层时间窗口模型**：

| 层级 | 默认时长 | 计时起点 | 到期后行为 | 是否可独立重签/撤销 |
| --- | --- | --- | --- | --- |
| **L1：物理/业务文件 (`artifacts`)** | **正式文件 7 天** (`604,800s`)<br/>**预览/临时文件 24 小时** (`86,400s`) | `artifacts.created_at` | 禁止签发新分享、所有旧分享同步失效、进入 Cron 物理清理队列删除 R2 对象 | 重新生成分享链接**不会**自动延长文件 7 天寿命（除非管理员显式续期） |
| **L2：分享链接 (`file_shares`)** | **24 小时** (`86,400s`) | `file_shares.created_at` | 该 `/s/:token` 与 `/d/:token` 返回 `410 SHARE_EXPIRED`，**底层 R2 文件与 `artifacts` 保持 `active` 不受影响** | 可随时单条撤销 (`revoked_at`)，也可在 L1 未过期前随时重签新链接 |
| **L3：下载签名授权 (R2 Presigned URL)** | **300 秒**（可配 `60–300s`） | 用户点击 `GET /d/:token` 瞬间 | 超过 300 秒后 R2 边缘直接返回 `403 ExpiredToken`；若需续传，客户端重新请求 `/d/:token` 即可 | 无状态短期 HMAC 签名，靠极短 TTL (60–300s) 限制撤销后的残余窗口 |

---

## 2. 文件资产状态机（State Diagram）

```mermaid
stateDiagram-v2
    [*] --> processing : 创建任务初始化
    processing --> active : R2 上传成功 + SHA-256 校验通过 + D1 登记完成
    active --> active : 创建/撤销/过期单条 file_share (不影响文件本身)
    active --> active : 上传新版本 (artifact_versions + 1)
    active --> expired : 到达 created_at + 7 天 (实时读取拦截 + Cron 扫描)
    active --> deleted : 用户或管理员主动调用 DELETE /api/files/:id

    state "物理清理子状态机 (storage_objects.cleanup_status)" as Cleanup {
        pending_delete --> deleted_r2 : R2.deleteObject() 成功
        pending_delete --> retry_wait : R2 删除异常/超时 (attempts + 1, 指数退避 next_retry_at)
        retry_wait --> deleted_r2 : 下一轮 Cron 重试 R2.deleteObject() 成功
        retry_wait --> retry_wait : 再次失败 (最大退避至 6h，保留告警审计)
    }

    expired --> Cleanup : 级联使关联分享失效，触发物理回收
    deleted --> Cleanup : 级联撤销关联分享，触发物理回收
```

---

## 3. 定时清理与失败退避补偿算法（`ExpirationService`）

吸收 `CloudFlare-ImgBed` `fileExpiryService.js` 的精髓并用强类型 D1 表结构重构，Worker 配置 Cron Trigger `*/15 * * * *`（每 15 分钟运行一次）：

### 3.1 清理执行四步法
1. **宽限期截止线计算**：
   设当前时间戳为 `now`，定义 `cutoff = now - CLEANUP_GRACE_MS`（默认宽限期 `5 分钟 = 300,000 ms`，与默认 `300s` Presigned GET URL 窗口对齐，避免刚拿到 `302` 正在下载最后一秒的用户遭遇底层对象被删导致文件截断；**注**：在读取鉴权层，一旦 `now >= artifacts.expires_at`，立即停止签发任何新的下载授权！）。
2. **标记到期文件并队列化待删对象**：
   - 查找 `status = 'active' AND expires_at <= now` 的文件，将其 `status` 原子更新为 `'expired'`；
   - 对已满宽限期（`expires_at <= cutoff`）或已主动删除（`status = 'deleted'`）且关联 `storage_objects.cleanup_status = 'active'` 的物理对象，在确认无其他活跃版本引用后，将 `cleanup_status` 推进至 `'pending_delete'`。
3. **分批执行 R2 物理删除（受 Subrequest 预算保护）**：
   - 每次 Cron 按 `WHERE cleanup_status IN ('pending_delete', 'retry_wait') AND next_retry_at <= now ORDER BY next_retry_at ASC LIMIT 50` 拉取待删批次；
   - 对每个 `object_key` 调用 `storageAdapter.deleteObject(objectKey)`：
     - **成功**：更新 `storage_objects` 为 `cleanup_status = 'deleted', deleted_at = now, last_cleanup_error = NULL`；
     - **失败**：计算指数退避 `backoffMs = Math.min(6 * 3600_000, 5 * 60_000 * Math.pow(2, attempts))`（5m → 10m → 20m → 40m → ... 最大 6h），更新 `cleanup_status = 'retry_wait', cleanup_attempts = cleanup_attempts + 1, next_retry_at = now + backoffMs, last_cleanup_error = err.message`。
4. **幂等性与数据保护保证**：
   - 重复执行 `runCleanup()` 不会误删任何未过期文件，也不会破坏已处于 `deleted` / `expired` 状态的 D1 审计记录；
   - D1 中保留脱敏后的 `artifacts`、`file_shares`、`download_events` 与 `artifact_jobs` 历史审计信息，满足可观测与问题追溯要求。
