# 分支管理（BRANCHING）

> 分支模型与发版衔接的单一真源。发版收口细节见 `docs/RELEASING.md`，日常开发回路见 `docs/DEVELOPMENT.md`，提交约定见 `CONTRIBUTING.md` §5。
> 单人维护项目，不用 PR：**develop 上开发 → 验收 → merge 到 main → main 打 tag → CI 出包**。

## 1. 分支拓扑

| 分支 | 角色 | 生命周期 | 保护 |
|---|---|---|---|
| `main` | 发版基准。只放**已验收**的内容；tag 在这里打，CI 从这里出包 | 永久 | 禁强推、禁删除 |
| `develop` | 集成主干。新功能、修复、依赖升级都在这里开发、验收 | 永久 | 禁强推、禁删除 |
| `feature/*` `fix/*` `chore/*` `docs/*` `refactor/*` `test/*` `ci/*` | 短期开发分支，从 `develop` 切出 | 合并后删除 | 不保护 |
| `dependabot/*` | 依赖升级自动分支，验证后合入 `develop` | 合并后删除 | 不保护 |

`main` 与 `develop` 的唯一区别：**`main` 上的内容都经过人工验收，`develop` 上的没有**。发版前 develop 收敛、验收通过后整批 merge 到 `main`，再在 `main` 上打 tag。

不要引入第三条长期分支（`release/*` / `hotfix/*`）：单人维护、发版频率低，两条已足够；额外分支只增加同步负担。

## 2. 开发期流程

```bash
git fetch origin
git switch develop && git pull --ff-only origin develop
git switch -c feature/my-change        # 命名 type/短横线摘要，与提交前缀一致
# ... 开发，按影响面跑 python tools/affected.py --run ...
git switch develop
git merge --no-ff feature/my-change    # 或 rebase；合并后保留分支历史
git branch -d feature/my-change
git push origin develop                # push 触发 checks.yml 门禁
```

- **在 develop 上开发、合并、验收**。`main` 只接收验收通过的内容——这是过去"都在 main 上开发"的病根所在。
- 提交信息 `type(scope): 摘要`，与 `CONTRIBUTING.md` §5 一致；一个改动一件事。
- push 到 develop 会触发 `checks.yml`（`check.py --ci` 便携门禁）；跨模块 / 改契约 / 发版前另在本地跑完整 `python tools/check.py`（CI 子集不含 Rust 与 qjs-runner）。
- Dependabot 的 PR 目标已设为 `develop`；验证通过后合入 develop，再随下一批发版。
- **未验收的内容留在 develop，不进 main**。

## 3. 分支保护（已配置）

`main` 与 `develop` 均只开启防误操作保护：

- 禁止 force push（`allow_force_pushes: false`）；
- 禁止删除分支（`allow_deletions: false`）。

不设 PR 审查、不设必需状态检查：单人项目自审是形式主义，没有实际审查价值；CI 由 push 自动触发，结果在 Actions 可见即可。

### 3.1 何时启用 PR

**当前阶段只有一人维护，不开 PR。** 当出现协作者（第二个有写入权限的人）时，再开启 PR 流程：

- 给 `main` / `develop` 的保护加上 `required_pull_request_reviews` 与必需状态检查 `portable offline gate`；
- 协作者的改动走短期分支 → PR 到 `develop` → 审查 + CI 通过后合并；
- `main` 仍只接收验收通过的 `develop`，发版打 tag 的流程不变。

在此之前，任何"先提个 PR 自审"做法都不要做——没有审查对象，只会拖慢开发。

## 4. 发版流程（验收 → merge → main 打 tag → CI）

完整顺序，仅在人工验收通过后执行：

```bash
# 1) develop 已收敛到待发布状态，且你已验收通过。

# 2) 把 develop 合入 main。main 源自 develop，正常可 ff-only；
#    若已有分叉，用 --no-ff 的 merge commit 也行——tag 在下一步于 main
#    的新提交上打，不依赖这一步的 SHA。
git switch main && git pull --ff-only origin main
git merge --no-ff develop               # 或 --ff-only
git push origin main                    # push 触发 checks.yml 门禁

# 3) 在 main 上收口：版本三处 + AGENTS.md 版本行 + CHANGELOG 提升 → 一笔提交 + tag。
python tools/release_prep.py X.Y.Z
python tools/release_prep.py --verify X.Y.Z

# 4) 推提交与 tag，release.yml 由 tag 触发出包并挂 Release。
git push --follow-tags origin main

# 5) 把发版提交同步回 develop，避免 develop 落后一个版本提交。
git switch develop && git merge --ff-only main && git push origin develop
```

**为什么 tag 打在 main、CI 从 main 出包没问题**：`release.yml` 由 `v*` tag 触发，只校验 tag 指向提交的内容（版本三处一致 + CHANGELOG 段非空，见 `tools/release_prep.py::tag_problems`），不关心 tag 来自哪条分支。`checks.yml` 在 `main` / `develop` 的 push 上跑门禁。tag 与 CI 都在 main 是标准做法，无需特殊处理。

**为什么发版提交不走 PR**：`release_prep.py` 要求 tag 精确落在"最后一次把 `package.json` 版本写成该版本号的提交"上；PR squash 会改写 SHA，让 `--verify` 的 bump 定位与 tag 指向脱节。所以版本提交在 main 本地生成并原样推送。

## 5. 何时用哪条分支

| 场景 | 起点 | 目标 | 备注 |
|---|---|---|---|
| 新功能 / bug 修复 / UI 调整 | `develop` | `develop` | 绝大多数日常工作 |
| 依赖升级（Dependabot） | `dependabot/*` | `develop` | `.github/dependabot.yml` 已配 target |
| 文档、测试、CI 改动 | `develop` | `develop` | 同样走 develop，不因"只是文档"直接推 main |
| 验收通过后合入发版基准 | `develop` | `main` | 你验收后执行，merge 非 squash |
| 在 main 打 tag 出包 | `main` | — | `release_prep.py` + `push --follow-tags` |
| 线上紧急修复 | `develop` | `main` | 先修在 develop、验收、merge、打 tag |

## 6. 禁止事项

- 未经你验收就把 develop 合到 `main`。
- 在 develop 上开发完直接推 `main`（发版收口除外）。
- squash 版本提交，或把 tag 移到版本提交之后的 HEAD。
- 强推、删除 `main` / `develop`（保护规则会拦）。
- 长期保留已合并的短期分支。
