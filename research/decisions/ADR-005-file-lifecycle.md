# ADR-005: 文件 7 天保留期、分享独立有效期与指数退避容错清理

- **状态**：已采纳（Accepted）
- **日期**：2026-12-22
- **关联模块**：`apps/xiaoman-delivery/src/services/expiration-service.ts`

## 背景与问题

在 `CloudPaste` 源码审计中，我们发现其将分享链接过期/次数耗尽直接等同于删除底层文件（当 `file_path` 为空时直接物理删除存储对象），导致一个分享链接过期就毁掉了用户的原始产出物；而在 `R2-Explorer` 中则完全没有后台定时清理，过期文件永久占用 R2 容量。同时，R2 与 D1 跨服务删除在网络抖动时可能出现“D1 记录删了但 R2 删除失败”的永久孤儿对象泄漏。

## 决策

1. **文件生命周期与分享生命周期彻底分离**：
   - 正式交付文件（`category = 'generated' | 'exports' | 'user-uploads'`）自 `created_at` 起默认保留 **7 天 (`604,800` 秒)**；预览及转换中间文件（`category = 'previews'`）默认保留 **24 小时 (`86,400` 秒)**。
   - 分享链接（`file_shares`）默认有效期 **24 小时 (`86,400` 秒)**。分享过期、次数耗尽或被撤销，**绝不触发底层文件删除**；只要文件仍在 7 天有效期内，随时可签发新的分享 Token（但默认不延长文件原本的 7 天到期时刻）。
   - 一旦底层文件到达 `expires_at`（7 天），立即拒绝签发任何新分享，并使所有关联分享同步不可用。
2. **先物理删除 R2、后更新状态 + 指数退避重试 + 保留 D1 审计**：
   - Cron (`*/15 * * * *`) 扫描过宽限期 (`CLEANUP_GRACE_MS = 5 min`) 的到期文件及已主动删除文件；
   - 必须先确认 `R2.deleteObject(objectKey)` 成功后，才将 `storage_objects.cleanup_status` 标记为 `'deleted'`；
   - 若 R2 删除异常，保留 `'retry_wait'` 状态并按 `5m * 2^attempts`（上限 6h）推迟 `next_retry_at`，防止单个故障对象阻塞整个清理队列；
   - 物理对象删除后，D1 中保留 `artifacts` (`status = 'expired' | 'deleted'`) 与 `download_events` 脱敏审计记录，不盲目 `DELETE FROM artifacts` 抹除审计线索。

## 后果与收益

- **正面收益**：既严格落实了“正式文件保留 7 天、临时文件保留 24 小时”的合规与存储成本控制要求，又保证了跨 R2/D1 故障下的无孤儿对象最终一致性与完整审计可追溯性。
