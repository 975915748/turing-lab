# PR34：一次性账号恢复码实施计划

- 基线：d539f87ca29d24a0f79618b9ed8b827e5c08c3c1
- 范围：仅实施上传的 02-一次性恢复码.md，不启动其他批次。

## 设计落地

1. account_recovery_credentials 每账号一行，保存 SHA-256 摘要、创建时间和单调递增版本；恢复码由 secrets.token_hex(32) 生成，显示为 8 组十六进制字符。
2. account_recovery_attempts 只保存 UID / 客户端来源的哈希限流键和 15 分钟计数；每次请求清理过期窗口。生成、撤销和匿名恢复的写请求均计入总量：每 UID 10 次、每来源 40 次；所有失败（包括当前密码、恢复码和新密码校验失败）每 UID 5 次、每来源 20 次。超长 UID 先截断工作量并映射到独立哈希桶，避免与真实 UID 限流键碰撞。
3. 来源只读取 ASGI request.client.host，不采信任意 X-Forwarded-For。
4. 生成 / 撤销先在无写锁读取密码哈希并验证，随后在 BEGIN IMMEDIATE 中复核会话与密码哈希，避免持有长写锁执行 PBKDF2。
5. 匿名恢复先预留限流额度、读取并校验摘要、在锁外计算新密码哈希，再以事务复核版本与摘要并消费；同一摘要只能成功一次。
6. 成功后同事务更新密码、删除恢复凭证、撤销全部会话并清理登录失败计数；提交后调用既有 Hub 撤销路径。
7. 管理员重置密码和软删除账号时同步删除恢复凭证；正常修改密码保留恢复凭证并在 UI 提示可轮换。
8. 前端不增加侧栏入口；恢复码仅写入生成成功响应后的当前 DOM，不进入 state、localStorage、URL 或日志；生成响应设置 Cache-Control: no-store。刷新、切号或离开账号设置后不会重新展示。
9. CI 依赖固定 OpenTelemetry API 在 FastAPI 当前 telemetry 调用兼容范围（1.44 至 1.45.x），避免 1.46 的 get_logger 签名变化破坏测试请求。
10. 恢复接口对顶层格式错误的请求也使用不回显原始输入的验证响应，避免框架默认错误载荷泄漏恢复码或密码。

## 验收

- [ ] 后端覆盖无码、错误码、轮换、撤销、软删除、管理员重置、密码修改保留、并发单次消费、UID / IP 限流与窗口恢复。
- [ ] 验证所有旧会话和账号 WebSocket 失效；没有自动创建新会话。
- [ ] 浏览器完成生成 / 复制 / 轮换 / 刷新不重显 / 登出 / 恢复 / 旧密码失败 / 新密码登录 / 旧码失效。
- [ ] 更新 README、Docker 运行模块、CI 导入与语法检查。
- [ ] 本地完整 pytest、JavaScript 语法、Docker 构建与 GitHub Actions CI 均记录真实结果；不把未执行检查写成通过。
- [ ] 创建独立 PR，不合并、不部署。


## Codex review follow-up — d0e45f5

- [x] Serialize generation / rotation / revocation with a region-level single-flight operation; ignore responses after account or account-settings view changes.
- [x] Browser test: attempt revoke while generation is delayed; assert no overlapping DELETE and no stale recovery-code display after leaving and re-entering account settings.
- [x] Recovery reset closes both account-message and room WebSockets.
- [x] Recovery reset invalidates queued model-answer calls before provider dispatch.
- [x] Invalid grouped-format recovery-code input is never echoed in an error response.
