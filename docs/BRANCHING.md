# 分支管理（BRANCHING）

> 分支模型与发版衔接的单一真源。发版收口细节见 `docs/RELEASING.md`，日常开发回路见 `docs/DEVELOPMENT.md`，提交与 PR 约定见 `CONTRIBUTING.md` §5。
> 两条长期分支 + 短期分支 + 受保护主干：**dev 上开发，人工验收后 merge 到 main，在 main 上打 tag 触发 CI 出包**。

## 1. 分支拓扑

| 分支 | 角色 | 生命周期 | 保护 |
|---|---|---|---|
| `main` | 发版基准。只放**已验收**的内容；tag 在这里打，CI 从这里出包 | 永久 | PR 必需 + 管理员可绕过（发版用） |
| `develop` | 集成主干。新功能、修复、依赖升级都在这里汇合与验收 | 永久 | PR 必需 + 管理员可绕过 |
| `feature/*` `fix/*` `chore/*` `docs/*` `refactor/*` `test/*` `ci/*` | 短期开发分支，从 `develop` 切出 | 合入后删除 | 不保护 |
| `dependabot/*` | 依赖升级，由 Dependabot 创建，目标分支 `develop` | 合入后删除 | 不保护 |

`main` 与 `develop` 的唯一区别：**`main` 上的内容都经过人工验收，`develop` 上的没有**。发版前develop 收敛、验收通过后整批 merge 到 `main`，再在 `main` 上打 tag。

不要引入第三条长期分支（`release/*` / `hotfix/*`）：单人维护、发版频率低，两条已足够；额外分支只增加同步负担。

## 2. 短期分支流程（开发期）

```bash
git fetch origin
git switch develop && git pull --ff-only origin develop
git switch -c feature/my-change        # 命名 type/短横线摘要，与提交前缀一致
# ... 开发，按影响面跑 python tools/affected.py --run ...
git push -u origin feature/my-change
gh pr create --base develop --title "feat(scope): 摘要"
```

- **从 `develop` 切出，PR 目标必须是 `develop`**。图省事提到 `main` 会让未验收内容进入发版基准——这正是过去"都在 main 上开发"的病根。
- 一个 PR 只做一件事；提交信息 `type(scope): 摘要`，与 `CONTRIBUTING.md` §5 一致。
- PR 合并方式 **squash merge**；合并后删除源分支（`git fetch --prune` + `git branch -d feature/my-change`）。
- CI 门禁（`.github/workflows/checks.yml`）是 PR 必需检查，`check.py --ci` 不过不能合并。跨模块 / 改契约 / 发版前另在本地跑完整 `python tools/check.py`（CI 便携子集不含 Rust 与 qjs-runner）。
- 需求 / bugfix 在 `develop` 上按上述流程逐个合入、逐个验收；**未验收的内容留在 develop，不进 main**。

## 3. 分支保护（已配置）

`main` 与 `develop` 均开启：

- `pull_request` 必需：常规改动必须经 PR 合入，禁止 force push、禁止删除分支；
- 必需状态检查 `portable offline gate` 通过；
- **允许管理员绕过**（`enforce_admins: false`）：仅为发版路径保留——验收后把 `develop` merge 到 `main`、以及 `release_prep.py` 在本地 `main` 生成版本提交 + tag 后 `git push --follow-tags origin main`，这两步不走 PR。日常开发仍受 PR 约束，不存在"顺手直推"的口子。

## 4. 发版流程（验收 → merge → main 打 tag → CI）

完整顺序，仅在人工验收通过后执行：

```bash
# 1) develop 已收敛到待发布状态，且你已验收通过。

# 2) 把 develop 合入 main。main 源自 develop，正常可 ff-only；
#    若 develop 与 main 已有分叉，用普通 merge（--no-ff）也行——tag 在下一步
#    于 main 的新提交上打，不依赖这一步的 SHA。
git switch main && git pull --ff-only origin main
git merge --ff-only develop            # 或 git merge develop
git push origin main

# 3) 在 main 上收口：版本三处 + AGENTS.md 版本行 + CHANGELOG 提升 → 一笔提交 + tag。
python tools/release_prep.py X.Y.Z
python tools/release_prep.py --verify X.Y.Z

# 4) 推提交与 tag，release.yml 由 tag 触发出包并挂 Release。
git push --follow-tags origin main

# 5) 把发版提交同步回 develop，避免 develop 落后一个版本提交。
git switch develop && git merge --ff-only main && git push origin develop
```

**为什么 tag 打在 main、CI 从 main 出包没问题**：`release.yml` 由 `v*` tag 触发，只校验 tag 指向提交的内容（版本三处一致 + CHANGELOG 段非空，见 `tools/release_prep.py::tag_problems`），不关心 tag 来自哪条分支。`checks.yml` 在 `main` / `develop` 的 push 与 PR 上跑门禁。tag 与 CI 都在 main 是标准做法，无需特殊处理。

**为什么发版用管理员直推、不走 PR squash**：`release_prep.py` 要求 tag 精确落在"最后一次把 `package.json` 版本写成该版本号的提交"上；squash 会改写 SHA，让 `--verify` 的 bump 定位与 tag 指向脱节。所以版本提交必须在 main 本地生成并原样推送。

## 5. 何时用哪条分支

| 场景 | 起点 | 目标 | 备注 |
|---|---|---|---|
| 新功能 / bug 修复 / UI 调整 | `develop` | `develop` | 绝大多数日常工作，PR + squash |
| 依赖升级（Dependabot） | `dependabot/*` | `develop` | `.github/dependabot.yml` 已配 target |
| 文档、测试、CI 改动 | `develop` | `develop` | 同样走 PR，不因"只是文档"直推 |
| 验收通过后合入发版基准 | `develop` | `main` | 你验收后执行，merge 非 squash |
| 在 main 打 tag 出包 | `main` | — | `release_prep.py` + `push --follow-tags` |
| 线上紧急修复 | `develop` | `main` | 走同样流程：先修在 develop、验收、merge、打 tag |

## 6. 禁止事项

- 未经PR 直推 `main` 或 `develop`（发版路径的管理员直推除外）。
- 从 `main` 切短期分支，或把开发 PR 提到 `main`。
- 在 `develop` 内容未经你验收时就 merge 到 `main`。
- squash 版本提交，或把 tag 移到版本提交之后的 HEAD。
- 合入后保留已合入的短期分支。
