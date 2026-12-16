# GitHub Actions 与运行配置

本页只记录 Actions 的触发、输入、凭据、产物与排障；本地命令见 [README](../README.md)。

## `Scheduled sync` 工作流

`.github/workflows/scheduled-sync.yml` 每天**上海时间 23:30**（当日 15:30 UTC）定时运行，也支持手动触发。作业使用 Node.js 24，执行 `npm ci` 与 `npm run verify:all`，验证通过后才运行同步。

手动输入：

| 输入                 | 影响链路        | 行为                                                                                     |
| -------------------- | --------------- | ---------------------------------------------------------------------------------------- |
| `neodb_tmdb_full`    | NeoDB → TMDB    | 取消 `SYNC_NEODB_TMDB_MAX_ITEMS` / `SYNC_NEODB_TMDB_MAX_PAGES`，并在本次运行关闭增量跳过 |
| `bangumi_neodb_full` | Bangumi → NeoDB | 遍历全部收藏页，并通过游标续跑                                                           |

两项默认关闭；它们解决的是不同的“全量”：

- ⑤ 的 `neodb_tmdb_full` 取消条数/页数上限并关闭增量；
- ④ 的 `bangumi_neodb_full` 只改变分页范围，④ 本来每轮就逐条比对。

工作流权限只有 `contents: read`，并设置 `concurrency: sync`、`cancel-in-progress: false`，避免两次同步争用 `.cache` 状态或重复写入。

## `Repository keepalive` 工作流

`.github/workflows/repository-keepalive.yml` 独立运行，每 **周一 03:17 UTC** 检查一次默认分支最后一次提交时间：

- 距最后一次提交不足 45 天：跳过，不产生提交；
- 超过 45 天：创建一个空提交并推送到 `main`；
- 手动触发时可在默认分支传 `force=true`，立即验证提交与推送是否正常；在非默认分支触发会被 job 的 `if` 跳过。

它只用于避免公开仓库因 60 天无活动而自动禁用 `Scheduled sync` 等定时工作流。`Scheduled sync` 本身不负责保活，仍保持 `contents: read`；`Repository keepalive` 单独使用 `contents: write`，并设置独立的 `concurrency: keepalive`，因此不会与同步任务争用锁或修改同步逻辑。

手动验证：

```bash
gh workflow run repository-keepalive.yml -f force=true
gh run list --workflow repository-keepalive.yml --limit 5
git log origin/main -1 --format='%cI %s'
```

检查状态：

```bash
gh api repos/sachikoakina/Audiovisual-Transporter/actions/workflows \
  --jq '.workflows[] | [.name, .state, .path] | @tsv'
```

期望 `Scheduled sync` 与 `Repository keepalive` 都是 `active`；出现 `disabled_inactivity` 时需要手动启用，并强制执行一次 `Repository keepalive`。

## `Pull request verification` 与 Dependabot

`.github/workflows/pull-request-verify.yml` 在 `pull_request` 上运行：

```text
npm ci
npm run typecheck
npm run lint
npm run verify:all
```

Dependabot 的 npm 更新仍由 `.github/dependabot.yml` 每周检查，但 ESLint 相关依赖被放在同一个 PR 中，避免 `@eslint/js` 与 `eslint` 主版本错位。PR 必须通过 `Pull request verification` 后再合并；当前不启用自动合并。

## Secrets 与 Variables

仅为启用的链路配置凭据：

| 凭据                                           | 用途                     |
| ---------------------------------------------- | ------------------------ |
| `DOUBAN_USER_ID`                               | 读取个人豆瓣 RSS         |
| `NOTION_TOKEN` + `NOTION_*_DATABASE_ID`        | 创建 Notion 页面         |
| `NEODB_API_TOKEN`                              | 读取/写入 NeoDB          |
| `BANGUMI_ACCESS_TOKEN`                         | 读取/更新 Bangumi 收藏   |
| `TMDB_API_KEY`                                 | 访问 TMDB API            |
| `TMDB_SESSION_ID` 或用户级 `TMDB_ACCESS_TOKEN` | 写入 TMDB 评分/watchlist |

开关、分类白名单、合并策略、节流、上限与状态文件路径通过仓库 Variables 传入。完整名称、默认值与可选项以 [`.env.example`](../.env.example) 为准，`npm run verify:docs` 会做双向核对。

## 作业摘要与 artifact

同步结束时，即使失败也会尝试发布 `$GITHUB_STEP_SUMMARY`。JSON 报告上传为：

```text
sync-report-<run_id>-<YYYYMMDDTHHmmssZ>   保留 7 天
```

随后 `Sync review queue` 在 `Scheduled sync` 完成事件后运行：

1. 读取该次同步步骤（`npm run sync`）日志与 `sync-report.json`；
2. 恢复上一轮 `review-state-*`；
3. 合并新增/移除/未覆盖条目，写 `review-state`；
4. 上传 `review-state-<sync_run_id>-<UTC>-stock`，保留 90 天。

摘要中的“本轮运行”同时显示 UTC 与上海时间；机器字段、artifact 名和排序只用 UTC。

计数表下方若存在成功写入，按实际写入链路动态生成「写入条目」子节；每条为 `名称 — 源端链接 —— 目标端链接`（例如 `名称 — 豆瓣链接 —— Bangumi 链接`），没有写入时不生成空区块。每条写入链路使用原生 `<details>` 包裹，链路名（如 `豆瓣 → NeoDB（N）`）放在 `<summary>` 中作为折叠触发器；默认不带 `open`，因此每次渲染都折叠并隐藏条目。展开后内部按分类分组：`#### 电影（N）`、`#### 电视剧（N）`、`#### 书籍（N）` 等，没有的分类不生成空标题。若存在未匹配/失败/跳过明细，则在写入条目之后、逐链路明细之前出现二级标题 `## 链路明细`（没有明细时不输出该标题），再按链路列出 `### 来源 → 目标`。明细采用“链路 → 分类 → 结局 → 书架”：分类使用默认折叠的 `<details>`，内部按 `unresolved / failed / skipped` 分 `####` 标题，书架再使用 `<details>` 或单书架粗体行。未分类只用 `**未分类（N）**`，不生成分类 `<details>`；单书架使用 `&nbsp;&nbsp;&nbsp;&nbsp;└ ` 前缀的粗体行。明细条目统一为 `源平台 · 标题 — 源端链接`，`failed / skipped` 在其后追加原因；例如 `豆瓣 → Bangumi` 给豆瓣链接，`NeoDB → TMDB` 给 NeoDB 链接。

## 待核对名单的移出规则

名单由 `scripts/review-queue.mjs` 的 `merge()` 维护。条目不会因为“本轮没出现在日志里”就立即删除；必须同时满足：

1. 上一份 `review-state` 中存在该条目；
2. 本轮日志没有再次出现同一个 key；
3. 本轮没有触发 `degraded` 冻结；
4. 该条目所属链路在 `sync-report` 中有 coverage；
5. 条目身份在该链路的 `scannedIds` 中；
6. 该链路解析到的 `unresolved` 条数不少于报表统计，避免“只解析到一部分”被当成缺席；
7. `missedRuns + 1 >= 2`，即连续第二轮“被扫描到但未再出现”。

```text
上一份条目
  ├─ 本轮再次出现 → 保留，missedRuns = 0
  └─ 本轮未出现
       ├─ degraded → 冻结，不计缺席
       ├─ 无 coverage / identity 不在 scannedIds → 冻结，missedRuns = 0
       ├─ 来源解析条数少于报表 unresolved → 冻结，missedRuns = 0
       └─ 有 coverage、identity 在 scannedIds、解析条数足够
            ├─ missedRuns = 1 → 保留
            └─ missedRuns = 2 → 移出
```

验证器在 `enforce` 模式下确认 `resolved` 时可以在当轮直接移出，并单独标记为
`verified-resolved`；不要把它和“连续两轮缺席”混为一谈。

### 会触发移出的场景

| 场景                          | 说明                                             | 移出原因             |
| ----------------------------- | ------------------------------------------------ | -------------------- |
| 连续两轮扫描到但不再报错      | 条目已修复、已匹配，或不再产生该档位记录         | `two-covered-misses` |
| `unresolved` 变为可匹配       | 日志不再输出 `No ... match` / `neodb-unresolved` | `two-covered-misses` |
| `failed` / `skipped` 恢复正常 | 本轮被扫描到，但没有再次失败或跳过               | `two-covered-misses` |
| 目标端已存在对应条目          | ②③④⑤ 的匹配成功后不再进入名单                    | `two-covered-misses` |
| 验证器确认已解决              | `enforce` 模式且验证结果为 `resolved`            | `verified-resolved`  |

`MIN_ROUNDS` 只决定条目何时显示为已入名单，不改变移出条件。

### 不会移出的场景

| 场景                                                           | 行为                                                                 |
| -------------------------------------------------------------- | -------------------------------------------------------------------- |
| 没有 `sync-report.json`                                        | `coverage = null`，全部冻结                                          |
| 链路未启用 / report 中没有该链路                               | 无 coverage，全部冻结                                                |
| identity 不在 `scannedIds`                                     | 未真正检查到，冻结且 `missedRuns = 0`                                |
| `SYNC_NEODB_TMDB_MAX_ITEMS` / `SYNC_NEODB_TMDB_MAX_PAGES` 截断 | 只有被扫描到的条目可能移出；未扫描的冻结                             |
| 链路 `aborted` / 401 / 403                                     | 未扫描的条目冻结；已扫描的仍按规则处理                               |
| `degraded`                                                     | 本轮 observed 为空、上一份非空、report 仍统计 unresolved>0；整轮冻结 |
| 本轮再次出现                                                   | `missedRuns` 清零，保留                                              |
| 中间夹一轮未覆盖                                               | 未覆盖轮把 streak 清零，需要重新连续两轮                             |
| 上一份 state 为空                                              | 没有可移出条目                                                       |
| state 丢失/损坏                                                | `loadState()` 返回空数组；这是“未恢复”，不是“移出全部”               |

注意：`capped` / `truncated` / `aborted` 不会整体冻结链路；代码只检查该条目是否在 `scannedIds` 中。**被扫描到的条目仍可能移出，没扫描到的才冻结。**

### 判断时应核对

| 字段                | 含义                                                                                 |
| ------------------- | ------------------------------------------------------------------------------------ |
| `removed`           | 本轮真正移出的条目                                                                   |
| `removedReasons`    | 本轮的移出原因计数：`two-covered-misses` / `verified-resolved`                       |
| `removals.jsonl`    | 跨轮追加的移出账本，含条目身份、原因、missedRuns、runUrl；仍受 90 天 artifact 链限制 |
| `uncovered`         | 因未扫描或来源解析不足而冻结的条目数                                                 |
| `degraded`          | 是否因解析异常整轮冻结                                                               |
| `coverage.sources`  | 有覆盖信息的链路数                                                                   |
| `coverage.complete` | 是否所有链路都完整扫描；仅用于摘要说明，不参与单条移出判断                           |
| `missedRuns`        | 单条连续缺席次数                                                                     |
| `scannedIds`        | 该链路本轮真正检查过的 identity                                                      |

`removals.jsonl` 随 `review-state` artifact 一起上传；artifact 过期后账本无法恢复，因此它是“artifact 生命周期内的跨轮账本”，不是独立永久存储。

快速判断：

```text
removed > 0
  → 先看 removedReasons：
     two-covered-misses → 连续两轮在 scannedIds 中但未再出现
     verified-resolved  → 验证器当轮确认已解决

removed = 0，uncovered > 0
  → 多数是没扫描到，不是修好了

removed = 0，degraded 非空
  → 日志解析异常，整轮冻结

removed = 0，无 coverage
  → 没有 report，无法判断，全部冻结

removed 很大，missedRuns 普遍为 2
  → 真实老化/修复，或 scannedIds 覆盖范围异常
```

没有代码层的“手动移出”入口；直接编辑 `review-state` 或删除 artifact 不属于同步规则。

### 定向复核（可选）

`REVIEW_VERIFY_MODE` 开启后，`Sync review queue` 在 `merge` 之后、写 state 之前复核候选：

```text
只读日志 + report
  → 选出“已覆盖但未再出现”的 unresolved 候选
  → 调 scripts/review-verify.ts（tsx）
  → 逐条查目标端
  → 写回结果
```

| 模式      | 行为                                                                                  |
| --------- | ------------------------------------------------------------------------------------- |
| `off`     | 不执行，保持现有两轮规则                                                              |
| `shadow`  | 查询并记录统计，不修改名单（不写 `lastVerifiedAt`/`missedRuns`，每轮都会重新查询）    |
| `enforce` | `resolved` 移出；其余保留并写回 `lastVerifiedAt`/`missedRuns`，按重试间隔跳过未到期项 |

复核条件（`shadow` 与 `enforce` 共同适用）：

- `kind = unresolved`；
- 本轮 `scannedIds` 覆盖；
- 日志未再次出现；
- 无 `sync-report`、`degraded`、sync 未成功时不执行。

`enforce` 额外遵守 `REVIEW_VERIFY_RETRY_DAYS`（未到期的条目不重复查询）并启用 `deferRemoval`；`shadow` 不写回 `lastVerifiedAt`，因此不受该重试间隔限制。

结果（`enforce` 写回；`shadow` 仅记录统计）：

| 结果               | 动作                                      |
| ------------------ | ----------------------------------------- |
| `resolved`         | 移出                                      |
| `still-unresolved` | `missedRuns=0`，保留，写 `lastVerifiedAt` |
| `ambiguous`        | 保留，标记歧义                            |
| `error`            | 保留，下一轮重试                          |

复核是轻量只读检查：③ 只重跑精确标题搜索，⑤ 只重跑精确标题 + 年份级，不复现外链/IMDb/ext-map/ISBN/季父剧等全部匹配层级；`resolved` 仅作线索，以同步链路为准。复核只读，不写 NeoDB/Bangumi/TMDB/Notion；失败不阻断 state 上传。  
`Sync review queue` 默认（`REVIEW_VERIFY_MODE=off`）不需要 `npm ci`；仅启用 `shadow|enforce` 时安装开发依赖，并只需只读凭据（`NEODB_API_TOKEN`、`BANGUMI_ACCESS_TOKEN`、`TMDB_API_KEY`）。配置见 [配置说明](configuration.md)。

## 缓存与游标

同步状态、年份缓存和全量游标在临时 runner 上不会自动持久化。工作流只为 Bangumi 全量模式恢复/保存游标；review-state artifact 承载的是待核对名单状态，与 `.cache` 同步缓存用途不同。

## 排障顺序

1. **同步步骤（`npm run sync`）日志**：看第一个 `failed` / `aborted` / `No TMDB match` / `duplicate target`。
2. **`sync-report.json`**：看 `failedItems`、`unresolvedItems`、`capped`、`truncated`。
3. **Job Summary**：看每条链路的 `scanned/written/unchanged/skipped/unresolved/failed` 是否对账。
4. **review-state**：看条目是否进入待核对名单、`missedRuns` 是否已满足移除条件。
5. **Review Queue 日志**：看解析器是否漏掉日志行、artifact 读取是否失败。

认证失败先换对应 Secret；单条 4xx 看 `failedItems.reason`；目标端无条目属于 `unresolved`，不是 CI 故障。

## 常见失败分类

| 现象         | 含义               | 处理                                                      |
| ------------ | ------------------ | --------------------------------------------------------- |
| `401/403`    | 凭据失效           | 更新对应 Secret；该路径本轮中止                           |
| `failed`     | 单条请求/写入失败  | 看 reason；可重跑                                         |
| `unresolved` | 目标端没有确认匹配 | 人工核对/补目录；不单独失败                               |
| `capped`     | 本轮达到条数预算   | 属正常；需要全量时手动触发 `neodb_tmdb_full`              |
| `truncated`  | 分页未走完         | 看 `SYNC_NEODB_TMDB_MAX_PAGES` 或分页错误；该路径冻结老化 |
