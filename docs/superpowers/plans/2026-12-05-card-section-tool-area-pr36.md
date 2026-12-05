# PR36 实施计划：Card、Section 与工具区视觉收尾

- 日期：2026-12-05
- 仓库：975915748/turing-lab
- 基线：main `c3e80a2d7ab293ac37ed1390caa7e9fcc32340a8`（2026-12-05 更新）
- 分支：`refactor/card-section-tool-area-pr36-20261205`

## 范围

按《04-视觉第三批.md》执行，只整理现有前端 Card、Section、Row、Divider 与真实交互对象的 hover / focus。保留主题、导航、Dimension 装饰、现有折叠状态和业务交互。

## 实施

- [x] 盘点通用 Card hover、focus-within、伪元素、减少动态效果和工具页面模板。
- [x] 将整体上浮限制到显式标记的 `.card.interactive`；保留 `.card:focus-within` 的键盘焦点上下文反馈，不把父 Card 标记成可点击对象。
- [x] Section 标题继续使用 Dimension 装饰线，普通分区仅移除多余卡片阴影。
- [x] 为普通工具分区建立无阴影的 Section 与 Row 样式。
- [x] 将个人中心、模型调用记录、房间管理、准备、裁判与工作区普通内容改为 Section / Row。
- [x] 保留 AI 参赛者 / AI 裁判分组、个人模型对象、原折叠状态、导航卡片和重要结果 Card。
- [x] 更新静态 CSS 回归测试与真实浏览器验收场景。
- [x] 更新静态资源版本，避免旧 CSS / JS 缓存。

## 验收

- [ ] GitHub Actions：Python / Playwright 全套测试、JavaScript 语法检查、生产 Docker 构建与容器导入。旧 head 的 FastAPI / OpenTelemetry 兼容性阻断已由当前 main 的依赖约束修复；必须以重新同步后的 PR head CI 结果验收。
- [ ] 浏览器场景：个人模型与 AI 人设折叠、按钮 hover、普通 Section 不位移。
- [ ] 390 / 740 / 900 / 桌面宽度，浅色 / 深色主题，22px 字号无横向溢出。
- [ ] 人工目检大厅、账号设置、模型、好友 / 私信、比赛轮次 / 准备 / AI 席位 / 参赛者 / 裁判页。

## 边界

不修改后端、数据库、迁移、比赛规则、积分算法、权限、API、部署配置或生产数据；不合并、不部署。
