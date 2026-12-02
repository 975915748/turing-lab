# 房间导航第一批 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans. Steps use checkbox syntax for tracking.

**Goal:** 用一套权限感知房间导航替换两层菜单，保持所有比赛、角色和旧入口行为。

**Architecture:** 在原生前端建立单一页面配置与统一旧状态归一入口；复用现有 API/render helper，按工作区拆分中央内容。保留终态和真人裁判专用分流，所有耦合前端由一个 owner 完成。

**Tech Stack:** FastAPI（不变）、SQLite（不变）、原生 JavaScript/CSS、Playwright、pytest。

**Spec:** `docs/tasks/2026-12-02-ui-navigation-layout-refactor.md`

## Global Constraints

- 基线 `5fd675132f104ba1bc7910be2359d8423f35643e`，功能分支 `refactor/room-navigation-phase1-20261202`。
- 本次仅第一批。顶栏、大厅排序、个人中心与通用 Card 清理留后续。
- 不改 app.py/API/DB/WS/model prompt，不碰生产/密钥，不调用付费模型，不合并/部署。
- can_manage 区别于 is_admin，保留匿名裁判分流、终态、隐藏/减少动态效果、语义色和草稿安全。

## Review Focus

- 历史轮次/场次与新旧路由、个人中心返回；应恢复原合法工作区。
- 关闭/清空记录/真人裁判 payload 不能走不存在轮次或完整身份结果 renderer。
- readiness/自动生成/恢复重试等内部入口不能因 ID 迁移失效。
- community 和 Dimension 观察器依赖不能在仅替换中央区后失联。
- WS更新、切页、换账号/房间时的草稿、焦点和异步归属不变。

## Task 1: 统一导航、迁移调用者并交付可用房间工作区

**Files:** Modify `static/app.js`, `static/community.js`（必要时）, `static/dimension-ui.js`, `static/style.css`, `static/dimension-ui.css`, `static/index.html`, `README.md`；新增/更新 `tests` 中房间导航与相关浏览器用例；同步两份人工任务书入口。

**Interfaces:** 新 `roomNavigation(room)` 返回页面ID/标题/分组/可见性，等价结构允许；统一 normalize 处理 legacy view+scene，所有页面入口调用同一状态提交点。Renderer只消费已合法页面和服务端payload，不发隐含比赛操作。后端 suggested_view 不改，由前端映射。

- [ ] 写并运行失败的真实浏览器导航用例：分组直达、无横向二级菜单、新旧URL刷新、historical round + profile return、终态/裁判盲视图、社区草稿、readonly personas、390/740/900px。
- [ ] 在 app.js 实现单一配置和归一映射，迁移所有入口与合法默认。复用现有草稿/epoch；按当前工作区拆renderer，避免每个页面重复巨型template。
- [ ] 同步 community DOM消费者与装饰当前页、窄屏导航及缓存；保持 scope 不扩张至顶栏/大厅/个人中心。
- [ ] 完成普通房主实际开局、下一轮、恢复/取消、判决揭晓、手动模式与导出可达性；补受影响权限和快照fixture，不以重定义规则通过测试。
- [ ] 跑新导航及现有host/community/persona/model/uid/exit受影响浏览器用例，重用无需再跑的已验证数据；JS语法及相关接口/静态检查。目检实际多页面双端截图。
- [ ] 更新 README 与人工任务书中的第一批入口文案；按文档技能渲染受影响DOCX。记录报告、提交、独立6.1-Sol审查；原owner返修真实发现后提交PR并等待最新完整CI，不合并部署。

## Execution record

进度与证据由任务根 `room-navigation-phase1-progress.md` 记录。代码写入只由单一实现owner，root负责环境/独立审查/视觉验收和PR交付。使用现有已隔离专用检出，不新建重复工作区。
