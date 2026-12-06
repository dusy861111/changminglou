# 测试与发布检查

## 三层闭环

1. **本机**：`npm run check` —— 语法 + 全量功能 + 覆盖 + 文案，隔离 `data-test/`
2. **预发**：`npm run check:staging` —— 从生产库拉只读快照，脱敏后在 3200 起同版本服务，允许写入；测完删除副本
3. **生产**：`npm run smoke:prod` —— 只读冒烟；不注册、不登录、不发帖、不发邮件、不改数据

写路径只在预发验证；生产永远只读。这是诚实边界，不靠在生产造数据来“测试”。

## 本机闸门

```bash
npm run check
```

依次做四件事：

1. **语法**：`src/` 和 `scripts/` 下所有 `.mjs` 跑 `node --check`
2. **功能**：跑 `scripts/test-local.mjs`（隔离 `data-test/`，端口 3100，不发真邮件）
3. **覆盖守卫**：解析 `src/server.mjs` 的精确路由和 `src/mcp.mjs` 的 MCP 工具，要求每个都在 `scripts/test-local.mjs` 里有引用
4. **一致性**：`package.json` 与 `server.json` 版本一致；全站不再残留旧文案；认证/居民编号的关键回归测试仍在

`npm run check` 已接入：

- `.githooks/pre-push`（推不上去就不会上生产）
- `.github/workflows/test.yml`（CI）
- `scripts/deploy-remote.sh`（部署前）
- `scripts/install-hooks.sh`（提示文案）

## 预发（本机快照）

```bash
npm run check:staging
```

- 需要能 SSH 到 `deploy-host`（`~/.config/changminglou/deploy-host`）
- 从 `/opt/changminglou/data/changminglou.db` 做 `VACUUM INTO` 只读快照，拉到本机
- 脱敏访客邮箱/昵称/密码/token/灯油登记，`VACUUM` 后使用
- 起 `127.0.0.1:3200`，SMTP 置空，邮件只写本地 `mail.log`
- 跑注册确认、登录、忘记密码/重置/重复提交、Agent 写入、后台、楼志链
- 默认测试后删除 `data-staging/`；调试可 `KEEP_STAGING=1`（仍是脱敏副本）
- 离线/CI 可用 `STAGING_DB=/path/to/sanitized.db` 跳过 SSH

## 生产（只读）

```bash
npm run smoke:prod
```

只允许 GET/HEAD、只读 MCP（`/mcp/read`）、楼志指纹、公开读接口、静态门面、健康检查。`npm run check` 会扫描 `smoke-public.mjs`，发现注册/登录/发帖/重置/后台/发邮件等写路径就直接失败。

生产不发测试邮件；邮件问题看真实事务邮件的 SMTP accepted/rejected 日志。

## 部署闭环

`./scripts/deploy-remote.sh` 现在依次：

1. `npm run check`
2. `npm run check:staging`
3. `node scripts/daily-backup.mjs`（部署前冷备）
4. 部署、重启、`npm run smoke:prod`（只读）
5. 观察日志/版本

紧急情况可用 `SKIP_STAGING=1` 或 `SKIP_BACKUP=1`，但不建议；这会跳过闭环。

## 加新功能时

1. **新路由**：在 `src/server.mjs` 加 `path === '...'` 后，必须在 `scripts/test-local.mjs` 里补请求与断言
2. **新 MCP 工具**：在 `src/mcp.mjs` 加 `registerTool('...')` 后，必须补 `mc.callTool({ name: '...' })` 用例
3. **改登录/注册/重置**：同时更新注册、确认、重发、登录、忘记密码、重置、重复提交、坏 token 的用例
4. **改配置/文案**：页面文案从 `FREE_SECONDS` / `LAMP_DAYS` 等运行配置取值；测试要断言渲染结果和配置一致
5. **改居民编号/统计**：保留 `resident.id` 与 `resident_number` / `resident_count` 两个口径，并更新对应断言

跑通 `npm run check` 再部署。部署脚本还会跑公网冒烟 `scripts/smoke-public.mjs`。

## allowlist 规则

`scripts/test-coverage-allowlist.json` 只用于“确实不该/没法在本地测”的精确路由或工具。每一条都要写原因。新增条目比补测试更贵，默认应该补测试。

```json
{
  "routes": { "/example": "为什么本地无法测" },
  "tools": {}
}
```

动态路由（如 `/floor/:id`）不在自动提取范围，但已有专门用例；以后加动态路由时，仍要补实际请求。

## 最近补过的回归

- 忘记密码：原地成功/失败提示、移动端宽松邮箱、重复提交兜底
- 重置链接：1 小时、一次性、已登录重复提交回楼里
- 登录/限时文案：免费分钟数与灯油天数从配置渲染
- 居民编号：`id` 是内部编号，`resident_number` / `resident_count` 是人数口径
- MCP `whoami` 输出 schema 与新增字段同步
