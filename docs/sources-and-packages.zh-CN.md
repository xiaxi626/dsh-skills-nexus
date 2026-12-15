# 来源与包

> **中文** | [English](sources-and-packages.md)

技能如何进入 nexus，以及如何打包搬运。

## 来源通道

技能通过五条通道进入 nexus。每条通道都会在 `manifest.json` 中产生一个条目；条目的可更新性取决于它是否携带 git 源。

| 通道 | 命令 | 身份来源 | 可更新 | 典型场景 |
|---|---|---|---|---|
| A | `add <spec>` | 克隆所得的 `url + ref + commit` | 是 | 公开或私有 git 仓库 |
| B | `import <dir>` | 从 `.git` remote 或元数据探测；无则空 | 探测到 → 是；否则冻结 | 磁盘上已有的技能、遗留目录 |
| C | `export` / `import <pkg>` | 包内的 `nexus-package.json` 标签 | 来源可达 → 是；`--locked` 恢复精确 commit；否则冻结 | 跨机器迁移、可复现恢复、离线交付 |
| D | `adopt <name> --url` | 用户显式给出 | 操作完成后 → 是 | 冻结条目后来找到了它的仓库 |
| E | `link <source>` | 本地目录路径（无 git） | 否（外部条目） | 引用用户已有的目录中的技能 |

## 通道 A：git 源（`add`）

```bash
dsh-skills-nexus add github:owner/repo
dsh-skills-nexus add github:owner/repo --ref v1.0 --subdir skills/foo --name my-skill
dsh-skills-nexus add https://gitlab.com/group/project   # 任意 git 主机
```

`add` 克隆仓库，用官方 DSH filesystem provider 相同的规则发现技能，归一化 frontmatter，在 `~/.dsh/skills/` 创建符号链接，并在条目中记录 `url`、`gitUrl`、`ref`、`commit`。条目从一开始就可更新。

| 参数 | 作用 |
|---|---|
| `--ref <分支/标签/提交>` | 锁定版本（默认：远端默认分支） |
| `--subdir <路径>` | 安装集合仓库的某个子目录 |
| `--name <名称>` | 覆盖条目名（默认：仓库 slug 或 subdir 末段） |
| `--yes` | 跳过确认提示 |

多个 spec 独立安装：`add A B` 克隆两个仓库。每仓库参数（`--name`、`--ref`、`--subdir`）只适用于单个仓库，与多个 spec 同时使用时会被拒绝。

完整的克隆 → 归一化 → 链接流程及文件系统布局见 [ARCHITECTURE.zh-CN.md](ARCHITECTURE.zh-CN.md)。

## 通道 C：包（`export` / `import`）

包是**搬运容器**，不是第二种安装格式。它携带技能文件*和*一份 `nexus-package.json` 标签，记录每个条目的来源（`url` / `gitUrl` / `ref` / `commit` / `subdir`）、启用状态、以及它拥有的链接。导入方优先按记录的来源重新获取；文件是后备。

### 导出

```bash
dsh-skills-nexus export <name>... -o <file>
dsh-skills-nexus export --all                          # 所有受管条目
```

产出一个包（`.zip` 归档或目录树，由输出文件扩展名决定）。包结构：

```
nexus-package.json          # 带来源元数据的标签
skills/<name>/...           # 每个技能一条完整文件树
```

导出内容 = 条目技能根（`subdir` 之后的部分）的原文。**包内一律不含 `.git`、不含任何凭据。**

| 参数 | 作用 |
|---|---|
| `<name>...` | 按名称导出指定条目 |
| `--all` | 导出所有受管条目（含禁用条目） |
| `-o <file>` | 输出路径（默认：单条目 `<name>.zip`，`--all` 时为 `nexus-export-<YYYYMMDD>.zip`） |

标记为 `ownership: 'external'` 的条目恒定跳过——它指向用户自己的目录，nexus 既不读也不搬。跳过的条目记入标签的 `skipped[]` 数组。

### 导入

```bash
dsh-skills-nexus import <file|dir>
dsh-skills-nexus import <file> --dry-run                 # 仅预览
dsh-skills-nexus import <file> --locked                  # 恢复记录的精确 commit
dsh-skills-nexus import <file> --no-remote               # 强制落快照
```

接收一个包（zip 或目录）并从中重建条目。

| 参数 | 作用 |
|---|---|
| `--dry-run` | 预览将要发生什么，不触碰 nexus 状态 |
| `--locked` | 把 labelled entry 恢复到记录的精确 commit；要求安全且非空的 `gitUrl`/`ref` 与 40–64 位完整 SHA |
| `--no-net-check` | 跳过远端可达性检测（零等待，离线安全） |
| `--no-remote` | 即使标签记录了可达 url，也强制落快照 |
| `--name <名称>` | 覆盖条目名（仅适用于单条目包） |
| `--subdir <路径>` | 只从包中导入一个候选根 |
| `--each` | 每个候选根一个条目（N 个条目 = N 份独立副本） |
| `--force` | 替换已注册的同名条目 |

**候选根扫描（剥壳）。** 第三方包的布局千奇百怪——常见模式是 `skills/<name>/SKILL.md` 外面多一层包装目录。导入通过逐层剥壳扫描候选根，每层剥一个包装目录，复用 `add` 使用的同样三条发现规则：

```
root = 解压根; peel = 0
循环:
  skills = locateSkillFiles(root)
  如果找到 skills: 候选根 = root; 跳出
  如果 root 恰有 1 个子目录且 peel < 3: root = 该子目录; peel++; 继续
  跳出 → 无候选
```

| 包内形态 | 剥壳次数 | 结果 |
|---|---|---|
| `SKILL.md` | 0 | 候选根 = 解压根 |
| `alpha/SKILL.md`（+ `beta/SKILL.md`） | 0 | 候选根 = 解压根，2 个技能 |
| `skills/alpha/SKILL.md` | 1 | 候选根 = `skills/`，技能 = `alpha` |
| `export-2026/skills/alpha/SKILL.md` | 2 | 候选根 = `export-2026/skills/` |

剥壳上限：3 层（最深命中 4 层）。超过上限且更深处确有 `SKILL.md` 时，报错 `skill-nested-too-deep`（附实际深度与位置，以及 `--subdir` 提示）。

**逐条目判定。** 对每个候选根，导入器检查标签记录的 url 是否可达：

| 条件 | 结果 |
|---|---|
| `--locked` + 完整的 labelled source metadata | 跳过可达性探测；浅获取记录的 commit 并 detached checkout，安装后的 manifest 写入 `locked: true` |
| 标签含 url，url 可达 | 从 git 重新克隆——可更新条目 |
| 标签含 url，url 不可达 | 快照（冻结），附 `(url unreachable)` 说明 |
| 标签含 url，检测超时（默认 5s） | 快照，附 `(url check timed out)` 说明 |
| 无标签（裸包） | 快照，附 `(source unknown)` 说明 |

`--locked` 与 `--no-net-check`、`--no-remote` 互斥，裸包也不能使用。只有远端明确报告记录的 commit 不可获取时，精确恢复才回退包内快照；网络、认证、本地对象和含糊的 Git 错误仍会失败。`--no-net-check` 完全跳过可达性检测；普通导入的所有条目显示 `(not checked)` 而非 `unreachable`。

**状态还原。** 标签记录导出时的 `enabled` 和链接名。导入时原样还原——源机器上禁用的技能在目标机器上保持禁用。

**范围选择**（与 git 的 `--subdir` 对称）：

| 形式 | 语义 | 条目数 |
|---|---|---|
| 默认 | 整包一个条目 | 1 |
| `--subdir <路径>` | 只装一个候选根 | 1 |
| `--each` | 每个候选根一个条目 | N（N 份独立副本） |

**清单变体。** 如果包只含标签而没有任何技能内容，导入不创建任何条目或链接——它报告"该包不含技能内容"，并把标签中的每个条目列为建议动作（add / adopt / 落快照）。是否执行由用户决定。

### `--dry-run` 输出契约

`import --dry-run` 打印（并支持 `--json` 供机器消费）：

```
package: claude-skills.zip (zip) · manifest: none (source unknown)
  skills/alpha      name=alpha-skill   will import as snapshot (source unknown)
  skills/beta       name=beta-skill    will import as snapshot (source unknown)
```

普通导入按「包里有没有标签、标签里的 url 此刻是否可达」判定。`--locked` 则不探测远端，而是校验标签并规划记录的精确 commit：

| 条件 | 输出 |
|---|---|
| `--locked` + 合法 labelled entry | `will clone locked commit <commit> from <url> (source ref: <ref>; snapshot fallback only if that commit is unavailable)` |
| 标签 + url 可达 | `will clone from <url> (<ref>)` |
| 标签 + url 不可达 | `will import as snapshot (<url> unreachable)` |
| 标签 + 检测超时 | `will import as snapshot (<url> check timed out)` |
| 无标签（裸包） | `will import as snapshot (source unknown)` |

## 通道 D：补正身份（`adopt`）

```bash
dsh-skills-nexus adopt <name> --url <git-url> [--ref <r>] [--subdir <p>] [--force] [--prune]
```

给冻结条目（无 git 源）一个身份，把它变成与 `add` 创建的完全同质的可更新条目。条目保留其名称和 `path`；只有克隆被替换。

前置：条目当前无 git 源。用 `--force` 对已有 git 源的条目换源。

| 参数 | 作用 |
|---|---|
| `--url <仓库>` | **必需。** 要克隆的仓库——adopt 从不猜测 |
| `--ref <ref>` | 分支、标签或提交（默认：远端默认分支） |
| `--subdir <路径>` | 仓库相对的技能根 |
| `--force` | 对已有 git 源的条目换源 |
| `--prune` | 成功后删除预 adopt 备份 |

**七步编排**（与 `switch-version` 同构）：

1. 解析 `url/ref`，克隆到临时目录 `repos/.adopt-stage-*`
2. 用与安装相同的规则发现技能；与条目当前技能集比对——不一致默认拒绝（`--force` 绕过）
3. 备份当前目录：`repos/<path>` → `repos/<path>.pre-adopt-<ts>`
4. 临时目录就位为 `repos/<path>`
5. 重建链接：删旧集，按新发现结果建新集
6. 更新 manifest：写入 `url/gitUrl/ref/commit/subdir`，刷新 `updatedAt`
7. `--prune` 时删除备份，否则报告备份路径

**失败回退。** 任一步失败：恢复备份目录，还原旧链接集，manifest 不变，非零退出并输出原因。回退是 best-effort（吞掉自身的错误，与 `rollbackSwitch` 同款模式）。

**边界。** 不改条目名。不改链接名（重建所需的除外）。**不猜测 url**——调用方必须显式给出。

## 通道 E：外部引用（`link`）

```bash
dsh-skills-nexus link trae-cn                       # 发现 ~/.trae-cn/skills/ 下的技能
dsh-skills-nexus link trae                          # 发现 ~/.trae/skills/ 下的技能
dsh-skills-nexus link qoder                         # ~/.qoder 下的用户级技能 + 市场插件技能
dsh-skills-nexus link qoder-cn                      # 同一布局的 Qoder CN，根目录为 ~/.qoder-cn
dsh-skills-nexus link codebuddy                     # 发现 ~/.codebuddy/skills/ 下的技能
dsh-skills-nexus link workbuddy                     # 发现 ~/.workbuddy/skills/ 下的技能
dsh-skills-nexus link shared                        # 发现 ~/.agents/skills/ 下的技能
dsh-skills-nexus link kimi-code                     # 发现 ~/.kimi-code/skills/ 下的技能
dsh-skills-nexus link windsurf                      # 发现 ~/.codeium/windsurf/skills/ 下的技能
dsh-skills-nexus link zcode                         # 发现 ~/.zcode/skills/ 下的技能
dsh-skills-nexus link openclaw                      # 发现 ~/.openclaw/skills/ 下的技能
dsh-skills-nexus link trae --source-dir /path        # 覆盖来源根目录，不是 skills/
dsh-skills-nexus link --project --from trae          # 链入项目级 .trae/skills 各技能包
dsh-skills-nexus link --project --from shared        # 项目级 .agents/skills
dsh-skills-nexus list --project --sources qoder,trae # 只读发现报告
dsh-skills-nexus remove --group trae --yes           # 卸载链接，保留外部目录
dsh-skills-nexus remove --group qoder --yes          # 同上，清理全部 qoder 条目
dsh-skills-nexus link trae-cn --dry-run             # 预览但不创建条目
dsh-skills-nexus link trae-cn --group custom        # 覆盖 L1 组名
dsh-skills-nexus link trae-cn --force               # 冲突时替换已有条目
```

`link` 从用户已有的外部目录中发现技能，创建*外部条目*——`ownership: 'external'` 的 manifest 记录，符号链接到那些目录。nexus 不克隆、不更新、不删除目标目录。`remove` 只删除链接和 manifest 条目，不删除目录。

支持的来源：

| 来源 | 默认根目录 | 环境变量覆盖 | 发现范围 |
|---|---|---|---|
| `trae-cn` | `~/.trae-cn` | `TRAE_CN_DIR` | `<root>/skills/` 的一层 |
| `trae` | `~/.trae` | `TRAE_DIR` | `<root>/skills/` 的一层 |
| `qoder` | `~/.qoder` | `QODER_DIR` | `<root>/skills/` 的一层 + 每个市场插件声明的技能目录 |
| `qoder-cn` | `~/.qoder-cn` | `QODER_CN_DIR` | 同 `qoder`：用户级 `<root>/skills/` + 每个市场插件声明的技能目录 |
| `codebuddy` | `~/.codebuddy` | `CODEBUDDY_DIR` | `<root>/skills/` 的一层 |
| `workbuddy` | `~/.workbuddy` | `WORKBUDDY_DIR` | `<root>/skills/` 的一层 |
| `copilot` | `~/.copilot` | `COPILOT_HOME` | `<root>/skills/` 的一层 |
| `claude-code` | `~/.claude` | `CLAUDE_CONFIG_DIR` | `<root>/skills/` 的一层 |
| `pi` | `~/.pi/agent` | `PI_CODING_AGENT_DIR` | `<root>/skills/` 的一层 |
| `codex` | `~/.codex` | `CODEX_HOME` | `<root>/skills/` 的一层（Codex 仍在读的旧个人位置；其当前用户级根是 `~/.agents`，由 `shared` 承载） |
| `cursor` | `~/.cursor` | `CURSOR_DIR` | `<root>/skills/` 的一层 |
| `shared` | `~/.agents` | `SHARED_DIR` | `<root>/skills/` 的一层 |
| `opencode` | `~/.config/opencode` | `OPENCODE_CONFIG_DIR` | `<root>/skills/` 的一层 |
| `gemini` | `~/.gemini` | `GEMINI_DIR` | `<root>/skills/` 的一层 |
| `zcode` | `~/.zcode` | `ZCODE_DIR` | `<root>/skills/` 的一层 |
| `openclaw` | `~/.openclaw` | `OPENCLAW_STATE_DIR` | `<root>/skills/` 的一层 |
| `augment` | `~/.augment` | `AUGMENT_DIR` | `<root>/skills/` 的一层 |
| `kimi-code` | `~/.kimi-code` | `KIMI_CODE_DIR` | `<root>/skills/` 的一层 |
| `windsurf` | `~/.codeium/windsurf` | `WINDSURF_DIR` | `<root>/skills/` 的一层 |

优先级：`--source-dir` > `--trae-cn-dir`（兼容别名）> 当前来源环境变量 > 默认根。
覆盖指定的是单个根目录——对 `qoder` / `qoder-cn` 来说是各自的 agent 根（`~/.qoder` / `~/.qoder-cn`），不是它下面的 `skills/`；覆盖路径不存在时报错，不回退默认目录。
当前没有任何来源使用 `rootCandidates`：十九个来源都只有一个默认根，有序多根能力留给“客户端有多处 global 位置”的情形。
内置技能、插件技能、workspace 级目录与嵌套布局仍不在发现范围内——包括 Kimi Code 顶层的扁平 `.md` 技能。
`KIMI_CODE_HOME` 与 `GEMINI_CLI_HOME` 刻意不作为扫描根：它们替换的是客户端自己的数据根/home，客户端搬家后要用 `--source-dir` 显式跟随。
每个来源只扫自己的 vendor 根——兼容目录（`~/.agents`、`~/.claude`、`~/.codex`）一律不并入，所以 `~/.agents` 只以 `shared` 出现一次。

### 各来源的项目级技能目录（参考资料）

下表是上述 19 个来源各自在**项目根目录**下约定的技能文件夹。项目技能作用域发现已敲定的 W1 + W2 + W3 映射——W1：`qoder`/`qoder-cn`（`<project>/.qoder/skills`）、`trae`/`trae-cn`（`<project>/.trae/skills`）与 `shared`（`<project>/.agents/skills`）；W2：`codebuddy`、`claude-code`、`copilot`、`cursor`、`opencode`、`gemini`、`zcode`、`augment`；W3：`kimi-code`、`pi`、`windsurf`——入口是 `list --project --sources` 与 `link --project --from`。其余行（`workbuddy`、`codex`、`openclaw`）仍是参考资料：`workbuddy` 等待确认项目路径，`codex` 的 `.agents/skills` 由 `shared` 承载，`openclaw` 是工作区级。每个平台只列一个敲定路径，平台自身兼容的其他目录不列；`<project>` 指项目根目录。

同一套发现也支撑项目面板与 `GET /project/list?sources=<csv|all>`（不带查询参数时旧报告
形状不变）；`POST /project/link { root, source }` 链接单个来源。未知 ID 返回
`400 invalid-source`，目录缺失返回 `400 no-source`，来源根逃出项目返回
`400 unsafe-source`；只读报告会把同样的逃逸记为 `sources[].state = "unsafe"`，不会跟随。
CLI、HTTP 与面板共用同一个计划器，三者的计划不会漂移。已登记工作区入口通过
`GET /workspace/project?sources=` 复用同一套发现，并通过
`POST /workspace/project/link { workspace, source }` 链接单个来源；来源目录保持只读，
写入目标仍只有 `.dsh/skills{,-disabled}`。

| 平台（source） | 项目级技能文件夹 | 用户级技能文件夹（对照） |
|---|---|---|
| `trae-cn` | `<project>/.trae/skills/` | `~/.trae-cn/skills/` |
| `trae` | `<project>/.trae/skills/` | `~/.trae/skills/` |
| `qoder` | `<project>/.qoder/skills/` | `~/.qoder/skills/` |
| `qoder-cn` | `<project>/.qoder/skills/` | `~/.qoder-cn/skills/` |
| `codebuddy` | `<project>/.codebuddy/skills/` | `~/.codebuddy/skills/` |
| `workbuddy` | `<project>/.workbuddy/skills/` | `~/.workbuddy/skills/` |
| `copilot` | `<project>/.github/skills/` | `~/.copilot/skills/` |
| `claude-code` | `<project>/.claude/skills/` | `~/.claude/skills/` |
| `pi` | `<project>/.pi/skills/` | `~/.pi/agent/skills/` |
| `codex` | `<project>/.agents/skills/` | `~/.agents/skills/` |
| `cursor` | `<project>/.cursor/skills/` | `~/.cursor/skills/` |
| `shared` | `<project>/.agents/skills/` | `~/.agents/skills/` |
| `opencode` | `<project>/.opencode/skills/` | `~/.config/opencode/skills/` |
| `gemini` | `<project>/.gemini/skills/` | `~/.gemini/skills/` |
| `zcode` | `<project>/.zcode/skills/` | `~/.zcode/skills/` |
| `openclaw` | `<workspace>/skills/` | `~/.openclaw/skills/` |
| `augment` | `<project>/.augment/skills/` | `~/.augment/skills/` |
| `kimi-code` | `<project>/.kimi-code/skills/` | `~/.kimi-code/skills/` |
| `windsurf` | `<project>/.windsurf/skills/` | `~/.codeium/windsurf/skills/` |

出处：本表以官方文档为准，部分参考了国内官方中文文档及论坛，具体见下列几项：

- `trae-cn`、`windsurf`：Trae CN 文档（docs.trae.cn）、Windsurf 文档（docs.windsurf.com）。
- `workbuddy`：WorkBuddy 官方页面只说明「用户目录 + 项目目录」两级结构；字面路径来自中文技术资料（非官方）。
- `codex`：Codex 中文教程 codex-cnblog.com/docs/build-skills（非 OpenAI 官方）——REPO 为 `$REPO_ROOT/.agents/skills`，USER 为 `~/.agents/skills`，另有 ADMIN 级 `/etc/codex/skills`；没有 `.codex/skills` 这一项。
- `pi`：docs.pi.dev/latest/skills 与 pidocs.seepine.com/skills.html——项目级 `.pi/skills/`，仅在项目被信任后加载，不含 `agent/` 一层；用户级 `~/.pi/agent/skills/`。`.pi/skills/` 根目录下的独立 `.md` 文件也会被发现为技能。

| 参数 | 作用 |
|---|---|
| `--source-dir <path>` | 覆盖当前来源根目录（支持空格及 `--source-dir=<path>` 写法） |
| `--trae-cn-dir <path>` | 向后兼容别名；两者同时提供时 `--source-dir` 优先 |
| `--group <name>` | 覆盖 L1 组名（默认：来源值） |
| `--dry-run` | 预览计划但不创建条目或 symlink |
| `--force` | 名称冲突时替换已有 manifest 条目 |
| `--json` | 输出机器可读报告 |

### Qoder 系来源的扫描方式

一个 Qoder 根目录下同时存在两种布局，所以 `qoder` 与 `qoder-cn` 共用一个发现函数（`src/qoder.ts`），不走固定子目录扫描器。两个客户端布局一致，只差根目录（`~/.qoder` vs. `~/.qoder-cn`）：

1. **用户级技能**——`<root>/skills/` 的一层；段名为 `skills`。
2. **市场插件**——插件清单只读不写：`<root>/plugins/installed_plugins_v2.json`。对每条已启用且目录仍在的记录，声明的技能目录依次取 `<installPath>/.qoder-plugin/plugin.json`、`<installPath>/plugin.json`，都没有时按 `./skills/` 惯例。`skills` 支持字符串或数组，相对 `installPath` 解析。声明目录自身带 `SKILL.md` 时算单个技能，否则只读一层。
3. **插件名**——清单键中最后一个 `@` 之前的部分（`superpowers@qoder-marketplace` 里是 `superpowers`）——成为 `groupPath` 的第二段。

同名技能只保留一条：用户级优先；插件之间清单顺序先到先得。清单缺失、`installPath` 缺失、安装目录已不存在、`enabled: false` 均静默跳过。

### 为什么不纳管内置插件

`qoder-bundler` 发布的是随 Qoder 客户端一同下发的插件。它们的 `SKILL.md` 假定自己处在插件根与 Qoder 宿主环境里：用 `../..` 定位插件根、读 `${QODER_PLUGIN_ROOT}`、调用 `~/.qodersec/bin`。单独链接后它们整体不可用，而且缓存内容会随客户端升级被改写。`~/.qoder-cn` 下发的也是同一个 publisher——该根内的 4 个内置插件全部是 `@qoder-bundler`，因此一条排除规则同时覆盖两个根。这与 Trae 来源既有的规则一致——只纳用户自有的 `skills/`，不纳 `builtin_skills/`：随客户端下发的归客户端。

### 插件升级后怎么办

`installPath` 通常带版本层（`…/superpowers/6.3.0`），升级会换目录，旧链接随之悬空。`doctor` 会把这类条目报成 `missing-target`（外部来源创建的链接不参与 orphan 扫描），但它给出的修复提示是 `update <name>`，对 external 条目无效。正确的处置是重新执行一次 link：

```bash
dsh-skills-nexus link qoder --force
dsh-skills-nexus link qoder-cn --force
```

`--force` 原地替换已有条目，扁平名不变，所以 `list`、`enable`/`disable`、`remove` 照旧可用。

### 同一技能多来源共存

在同时装了两份 superpowers 的机器上，`link trae` 与 `link qoder` 都会发现它。两者同时链接时，同一个 `SKILL.md`（frontmatter `name` 相同）会以两个扁平名各进 DSH 一次。建议同一套技能只保留一个来源。

同一技能在两个 Qoder 客户端各装一份属于预期情形：`qoder` 与 `qoder-cn` 是各自独立的来源，两份会分别成为 `qoder.*` 与 `qoder-cn.*` 条目，互不吞并。只想要一份生效时，用 `disable` 关掉另一份即可。`codebuddy` 与 `workbuddy` 同样是各自独立的来源，命名空间各自为 `<source>.skills.*`，两侧各自成条。

### 命名规则

每个发现的技能成为一个条目，带：

- `groupPath = [group ?? source, segment, dirName]` — 固定子目录来源如 `['trae-cn', 'skills', 'brainstorming']`，插件技能如 `['qoder', 'superpowers', 'brainstorming']`
- `name = groupPath.join('.')` — 如 `trae-cn.skills.brainstorming`、`qoder.superpowers.brainstorming`、`workbuddy.skills.demo`
- `externalDir` — 技能目录的绝对路径
- `ownership: 'external'`

### 组批量开关

外部条目携带层级 `groupPath`。`enable` 和 `disable` 命令接受 `--group <path>` 批量切换 `groupPath` 以给定前缀开头的每个条目：

```bash
dsh-skills-nexus enable --group trae-cn/skills     # 开启所有 trae-cn 技能
dsh-skills-nexus disable --group trae-cn            # 禁用 trae-cn 下的所有条目
dsh-skills-nexus disable --group qoder/superpowers  # 单个插件，而不是整个来源
dsh-skills-nexus disable --group qoder-cn           # 只动 CN 客户端，不影响 qoder
```

`remove` 也接受同样的前缀做批量删除。前缀以 `/` 分隔、逐段精确匹配（与 `enable`/`disable` 同一规则），与名字 patterns 互斥；匹配多个条目前会先确认（或用 `--yes` 跳过）。匹配不到任何条目是错误，而不是空成功。

```bash
dsh-skills-nexus remove --group trae-cn/skills     # 删除所有 trae-cn 技能
dsh-skills-nexus remove --group trae-cn --yes      # ……跳过确认提示
dsh-skills-nexus remove --group codebuddy --yes    # 同理，清理 CodeBuddy 条目
dsh-skills-nexus remove --group workbuddy --yes    # ……以及 WorkBuddy
```

国际版来源的组操作将 `trae-cn` 换成 `trae`；link 时指定过 `--group` 则使用自定义 L1 组名。
对 Qoder 系来源，第二段是插件名：`--group qoder`（或 `--group qoder-cn`）覆盖整个来源，`--group qoder/<插件>` 只针对一个插件。
Web 面板提供 Trae CN / Trae / Qoder / Qoder CN / CodeBuddy / WorkBuddy 预览及可选的服务端根目录输入，随后对预览的来源执行链接；分组条目渲染在 L1 组头下，带组级 Switch（✓/○/◐ 表示 on/off/mixed）。

HTTP `POST /skills-nexus/link` 接受 `{ source, sourceDir?, traeCnDir?, group?, force?, confirm? }`。
`sourceDir` 优先于旧 `traeCnDir`；省略 `confirm`（或传 `false`）进行预览，传 `true` 则作为任务执行。
客户端 `linkPreview` / `linkLocal` 通过 options 透传 `sourceDir`。

### 外部条目 vs 管理条目

| | 管理条目 | 外部条目 |
|---|---|---|
| 创建者 | `add`、`import`、`adopt` | `link` |
| `ownership` | `'managed'` | `'external'` |
| 目录归属 | nexus（在 `repos/` 下） | 用户 |
| 可更新 | 是（git pull） | 否（无 git 源） |
| `remove` 删除目录 | 是 | 否（只删链接 + manifest） |
| `groupPath` | 未设置 | 层级路径数组 |

## 包格式：`nexus-package.json`

```json
{
  "schema": "dsh-skills-nexus/package",
  "version": 1,
  "exportedAt": "2026-10-02T00:00:00Z",
  "generator": "dsh-skills-nexus 0.4.0",
  "skipped": [
    { "name": "local-notes", "reason": "external (link-only)" }
  ],
  "entries": [
    {
      "name": "daily-trend-writer",
      "url": "github:trae-community/trae-skills",
      "gitUrl": "https://github.com/trae-community/trae-skills.git",
      "ref": "main",
      "commit": "0123456789abcdef0123456789abcdef01234567",
      "subdir": "skills/daily-trend-writer",
      "enabled": true,
      "skills": [
        {
          "root": "skills/daily-trend-writer",
          "name": "daily-trend-writer",
          "description": "...",
          "links": ["daily-trend-writer"]
        }
      ]
    }
  ]
}
```

| 字段 | 必需 | 规则 |
|---|---|---|
| `schema` / `version` | 是 | `version` 更大 → 拒绝并提示升级；更小 → 尽力而为 |
| `entries[].name` | 是 | 建议条目名；`--name` 或冲突策略可覆盖 |
| `entries[].gitUrl` / `ref` / `subdir` | 否 | 有则优先走 git 通道；无则落快照 |
| `entries[].commit` | 普通导入不要求 | 精确版本；`--locked` 要求 40–64 位完整 SHA 并据此恢复 |
| `entries[].enabled` | 否 | 导出时的启用状态；导入时**还原**（缺省视为启用） |
| `entries[].skills[]` | 否 | 候选技能与链接名；供 `--dry-run` / 面板预览使用 |
| `skipped[]` | 否 | 导出时跳过的条目及原因；导入侧据此提示用户手工处理 |
| 未知字段 | — | 忽略（向前兼容） |

**安全（导出侧）。** 包内一律不含 `.git`（遍历时跳过）。条目路径中的绝对路径、`..`、`:` 段、NUL 字节和空名被拒绝（zip-slip 防御）。符号链接被跳过。带凭据的 URL（`https://user:token@host`）被拒绝。

**安全（导入侧）。** 解包时沿用同一套限制。外部包一律不得携带 `.git`（发现即拒绝该条目）。`--locked` 调用 Git 前，会用普通参数安全边界校验记录的 URL 与 ref，并只接受完整十六进制 commit SHA。

## 条目的三种存储形态

manifest 中每个条目取三种形态之一，决定 `remove` 如何处置它：

| 形态 | 目录归谁 | 可更新 | `remove` 的处置 | 判据 |
|---|---|---|---|---|
| git 克隆 | nexus（`repos/<path>`） | 是 | 删链接 + 删克隆 + 反注册 | `gitUrl` 非空 |
| 快照副本 | nexus（`repos/<path>`） | 否 | 同 git 克隆 | `gitUrl` 为空 |
| 外部目录 | **用户自己的** | 否 | **只删链接与注册，绝不删目录** | `ownership: 'external'` |

显式 package lock 仍是 git clone，但 `update` 只校验记录的 commit，不推进 source ref。`list` 以 `LOCK=yes` 展示，`doctor --updates` 将这个 manifest 标记与普通 detached tag/commit pin 区分。成功执行 `switch-version` 后显式锁被清除。

可更新性判据是 `src/manifest.ts` 中的 `hasGitSource(entry)`——当 `gitUrl.length > 0` 时为真。外部条目的 `gitUrl`、`ref`、`commit` 均为空，因此 `hasGitSource` 对它恒为假，`update` / `switch-version` 总是以 `400 not-a-git-clone` 拒绝。

## 不变量

- **可更新当且仅当有 git 源。** 条目记录了 `gitUrl`（且 `ref` 非空）→ `update` / `switch-version` 可用。无 git 源 → 以 `400 not-a-git-clone` 拒绝。
- **`path` 唯一。** 两个条目不能共享同一个克隆目录。
- **导入不覆盖既有条目名**，除非给出 `--force`。
- **`remove` 绝不删除 nexus 不所有的目录。** 外部条目只失去链接与注册。
- **`adopt` 失败是原子的。** 目录、链接、manifest 恢复到操作前的状态。
- **包永不携带 `.git` 或凭据。** 包是信封，不是仓库。

## 错误码

所有错误沿用既有方言（`status + { error, data? }`）：

| 场景 | CLI | HTTP |
|---|---|---|
| 对无 git 源条目 `update` / `switch-version` | 明确文案 + 退出 1 | `400 not-a-git-clone` |
| 包内没有任何 `SKILL.md` | `no-skill-found` + 退出 1 | `400 no-skill-found` |
| 找到了但层级过深 | `skill-nested-too-deep`（含位置、深度与 `--subdir` 提示） | `400 skill-nested-too-deep` |
| 包无 `nexus-package.json` | 提示"来源未知（将落快照）"，**不算错误** | 同左（仍 2xx） |
| 同名冲突 | 拒绝；`--force` 可覆盖 | `409 already-registered` |

## 面板同构

Settings 面板镜像命令面：

| 命令 | 面板位置 | 备注 |
|---|---|---|
| `import` | "import package" 行：选文件 → `--dry-run` 预览（四态 + 候选根）→ 确认导入 | 预览显示"可更新 / 快照"的区别 |
| `adopt` | 每条目"attach source"动作（url + 可选 subdir） | 仅在无 git 源条目上出现 |
| `export` | "export all" 按钮 | 写 zip 到 `~/.dsh/skills-nexus/exports/`；面板以服务端正路径展示可复制 notice——没有下载按钮 |
