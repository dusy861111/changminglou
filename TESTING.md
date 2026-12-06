# 测试与发布检查

## 一条命令

```bash
npm run check
```

它是发布前的统一闸门，依次做四件事：

1. **语法**：`src/` 和 `scripts/` 下所有 `.mjs` 跑 `node --check`
2. **功能**：跑 `scripts/test-local.mjs`（隔离 `data-test/`，端口 3100，不发真邮件）
3. **覆盖守卫**：解析 `src/server.mjs` 的精确路由和 `src/mcp.mjs` 的 MCP 工具，要求每个都在 `scripts/test-local.mjs` 里有引用
4. **一致性**：`package.json` 与 `server.json` 版本一致；全站不再残留旧文案；认证/居民编号的关键回归测试仍在

`npm run check` 已接入：

- `.githooks/pre-push`（推不上去就不会上生产）
- `.github/workflows/test.yml`（CI）
- `scripts/deploy-remote.sh`（部署前）
- `scripts/install-hooks.sh`（提示文案）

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
