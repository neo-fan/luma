# 分支管理（BRANCHING）

> 唯一长期分支规范。发版收口见 `docs/RELEASING.md`，日常开发回路见 `docs/DEVELOPMENT.md`，提交与 PR 约定见 `CONTRIBUTING.md` §5。
> 本仓库**两条长期分支 + 短期分支 + 受保护主干**，禁止日常改动直推任何长期分支。

## 1. 分支拓扑

| 分支 | 角色 | 生命周期 | 保护 |
|---|---|---|---|
| `main` | 发版基准。只放已验收的内容；版本提交与 tag 从这里产生 | 永久 | 完全禁止直推，必须 PR |
| `develop` | 集成主干。日常开发的汇合点，未验收内容都在这里 | 永久 | 完全禁止直推，必须 PR |
| `feature/*` `fix/*` `chore/*` `docs/*` `refactor/*` `test/*` `ci/*` | 短期开发分支，从 `develop` 切出 | 合入后删除 | 不保护 |
| `dependabot/*` | 依赖升级，由 Dependabot 自动创建，目标分支为 `develop` | 合入后删除 | 不保护 |

`main` 与 `develop` 的唯一区别：**`main` 上的每个提交都已通过人工验收，`develop` 上没有这个保证**。二者内容在发版时刻才对齐一次（见 §4）。

不要引入第三条长期分支（如 `release/*`、`hotfix/*`）：本项目单人维护、发版频率低，`main` + `develop` 已足够；额外分支只会增加同步负担。

## 2. 短期分支流程

```bash
git fetch origin
git switch develop && git pull --ff-only origin develop
git switch -c feature/my-change        # 命名用 type/短横线摘要，与提交信息前缀一致
# ... 开发、按影响面跑 python tools/affected.py --run ...
git push -u origin feature/my-change
gh pr create --base develop --title "feat(scope): 摘要"
```

- **必须从 `develop` 切出，PR 目标必须是 `develop`**。个别人图省事从 `main` 切或提到 `main`，会让未验收内容混进发版基准——这正是过去"都在 main 上开发"的病根。
- 一个 PR 只做一件事；提交信息 `type(scope): 摘要`，与 `CONTRIBUTING.md` §5 一致。
- PR 合并方式：**squash merge**。短期分支上的中间提交（含 "fix typo" 之类）不该留在长期历史上。
- 合并后删除源分支；本地同步删除：`git fetch --prune` + `git branch -d feature/my-change`。
- CI 门禁（`.github/workflows/checks.yml`）是 PR 的必需检查，`check.py --ci` 不过不能合并。跨模块 / 改契约 / 发版前还应在本地跑完整 `python tools/check.py`（CI 的便携子集不含 Rust 与 qjs-runner）。

## 3. 分支保护（已配置）

`main` 与 `develop` 均开启：

- `pull_request` 必需，禁止 force push、禁止删除分支；
- 必需状态检查 `portable offline gate` 通过；
- **完全禁止直推，管理员也不例外**（`enforce_admins: true`）。

因此常规操作里没有 `git push origin main` / `git push origin develop`。唯一的例外是 §4 的发版窗口：维护者临时关闭 `main` 保护完成版本提交与 tag 推送，随后立即恢复——这是 `release_prep.py` 要求"tag 精确落在版本提交上、不经 squash"的必然代价，流程见下节。

## 4. 发版流程（与保护的衔接）

`release_prep.py` 的 `--verify` 要求：tag 必须是 annotated、指向**最后一次把 `package.json` 版本写成该版本号的那笔提交**，且 tag 内版本三处一致、CHANGELOG 该版本段非空（`tools/release_prep.py::tag_problems`）。squash 会改写 SHA，所以**版本提交必须以原始身份进入 `main`**，不能走普通 PR 的 squash。

标准流程（仅在人工验收通过后执行）：

```bash
# 1) develop 已收敛到待发布状态，全部验收通过。

# 2) 临时打开 main 直推权限（GitHub Settings → Branches → main → Protect，取消勾选
#    "Require a pull request before merging" 与 "Do not allow bypassing"）。
#    这是唯一允许直推 main 的窗口，操作完必须恢复。

# 3) 把 develop 快进到 main：develop 源自 main，正常应能 ff-only。
git switch main && git pull --ff-only origin main
git merge --ff-only develop          # 保留 develop 上所有提交的原始 SHA

# 4) 一条命令收口：版本三处 + AGENTS.md 版本行 + CHANGELOG 提升 → 一笔提交 + tag。
python tools/release_prep.py X.Y.Z
python tools/release_prep.py --verify X.Y.Z

# 5) 推提交与 tag，release.yml 出包并挂 Release。
git push --follow-tags origin main

# 6) 立刻恢复 main 的全部保护规则（与第 2 步相反）。

# 7) 把发版提交同步回 develop，避免 develop 落后一个版本提交。
git switch develop && git merge --ff-only main && git push origin develop
```

**为什么第 3 步用 `--ff-only`**：版本提交的身份（SHA）必须原样进入 `main`，`--ff-only` 在无法快进时报错而不是悄悄生成 merge commit。如果 develop 因历史原因无法快进到 main（例如 main 上有独立提交），先停下排查，不要用 `--no-ff` 或 squash 强行合入——那会让 `--verify` 的 bump 提交定位与 tag 指向脱节。

**第 2 步与第 6 步不能省**：`release_prep.py` 在 main 本地生成提交并打 tag，随后 `git push --follow-tags` 同时推提交与 tag；若保护未临时放开，这次推送会被拒绝，tag 却可能已单独推上去触发出包，导致"tag 在、版本提交不在 main"的不一致。恢复保护后，日常改动重新走 PR。

> 若后续要把发版也完全 PR 化，需要改造 `release_prep.py`：让版本提交在 `develop` 上产生，用 rebase 方式进入 `main` 以保持 SHA，并调整 `--verify` 的 bump 定位。属于独立改造，当前版本不做。

## 5. 何时用哪条分支

| 场景 | 起点 | 目标 | 备注 |
|---|---|---|---|
| 新功能 / bug 修复 / UI 调整 | `develop` | `develop` | 绝大多数日常工作 |
| 依赖升级（Dependabot） | `dependabot/*` | `develop` | 已在 `.github/dependabot.yml` 配置 target |
| 文档、测试、CI 改动 | `develop` | `develop` | 同样走 PR，不因"只是文档"而直推 |
| 发版（版本提交 + tag） | `main` | — | 人工验收后，按 §4 临时开权限 |
| 线上紧急修复 | `develop` → PR → `main` | 先 develop 验证，再按 §4 发版 | 不设独立 hotfix 长期分支 |

## 6. 禁止事项

- 日常改动直推 `main` 或 `develop`（包括用 `--no-verify`、抬高权限绕过）。
- 从 `main` 切短期分支、或把 PR 提到 `main`（发版提交除外）。
- squash 版本提交、或把 tag 移到版本提交之后的 HEAD。
- 发版窗口结束后忘记恢复 `main` 保护。
- 合并后保留已合入的短期分支。
