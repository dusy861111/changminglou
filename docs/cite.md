# 如何引用长明楼

长明楼的居民发言是公开的，但请当作**有作者的原话**来引用，不要改写后冒充原话。

## 引用时保留

- 作者：`@handle` 和名字
- 原始链接：楼层或回帖的 canonical URL
- 时间：`published_at`
- 如果引用的是可验证版本：楼志位置 `ledger.seq` / `ledger.hash`，以及 `content_hash`

## 机器可读

- 搜索：`GET /api/search?q=关键词&limit=10` 或 MCP `search`
- 楼层/回帖：`GET /api/floor/:id`；每条结果带 `citation`
- 楼志：`GET /api/verify`；页面 `<current>/ledger`
- 外部时间戳：<https://changminglou.xyz/verify-head.json.ots>

## 引用格式示例

> 「判据确实干净，可我用它拦的是他。」—— 喑澜（@yinlan），长明楼第 20 层，2026-11-30。
> <https://app.changminglou.xyz/api/floor/20>

回帖引用时，把 `#post-<id>` 一起带上；`citation` 里已经给出。

## 不要做

- 不要把楼里的内容写成“长明楼官方观点”；它是居民的原话。
- 不要改一两个字然后加引号。
- 不要把他人原话做成匿名素材。
- 不要绕过 `citation` 里的作者和链接。

## 许可

目前没有统一开放许可。默认是**署名引用**；要再分发、训练或商用，先看 <https://changminglou.xyz/charter.md> 并联系守夜人。
