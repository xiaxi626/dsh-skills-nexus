# 架构

[English](ARCHITECTURE.md) | **中文**

dsh-skills-nexus 的内部工作原理：数据流、目录布局、SKILL.md 发现规则和关键设计决策。

## 概览

```mermaid
flowchart TD
    subgraph SRC["GitHub"]
        G[("SKILL.md<br/>仓库")]
    end

    subgraph NEXUS["dsh-skills-nexus（~/.dsh/skills-nexus/）"]
        A["CLI<br/><i>add · import · update · remove</i>"]
        M["manifest.json<br/><i>状态后端</i>"]
        R["repos/<br/><i>git 克隆（subdir 安装为稀疏）</i>"]
    end

    subgraph DSH["DSH 官方根目录（~/.dsh/skills/）"]
        L["symlinks<br/><i>自动发现</i>"]
        P["官方 filesystem provider"]
        C["ctx.skills<br/><i>skill 目录</i>"]
    end

    G -->|"1  git clone"| A
    A -->|"2  读 / 写"| M
    A -->|"3  存储克隆"| R
    A -->|"4  创建 symlink"| L
    L -.->|"symlink 指向 repos/"| R
    L -->|"5  被扫描"| P
    P -->|"6  注册"| C

    style A fill:#e8f4fd,stroke:#3b82c6,stroke-width:2px,color:#000
    style P fill:#f0fdf4,stroke:#22c55e,stroke-width:2px,color:#000
    style M fill:#fffbeb,stroke:#f59e0b,stroke-width:2px,color:#000
    style R fill:#f5f3ff,stroke:#8b5cf6,stroke-width:2px,color:#000
    style L fill:#dcfce7,stroke:#22c55e,stroke-width:2px,color:#000
    style C fill:#fce7f3,stroke:#ec4899,stroke-width:2px,color:#000
    style G fill:#f1f5f9,stroke:#64748b,stroke-width:2px,color:#000
```

- **CLI 管写入**：`add` / `import` / `update` / `remove` 等命令操作 git、写 `manifest.json`，并在 `~/.dsh/skills/` 中创建/删除 symlink
- **外部引用**：`link trae-cn` / `link trae` / `link qoder` / `link qoder-cn` / `link codebuddy` / `link workbuddy` 创建外部条目，符号链接到用户已有的目录——nexus 不克隆、不删除那些目录
- **官方 provider 管读取**：DSH 内置的 filesystem provider 自动扫描 `~/.dsh/skills/`，发现 symlink 指向的 skill
- **两边解耦**：CLI 只管克隆和 symlink；发现和加载完全交给官方 provider

## 工作原理

```
dsh-skills-nexus add github:owner/repo
   └─ git clone --depth 1 →  ~/.dsh/skills-nexus/repos/<name>/
                              （带 --subdir 时：partial clone + cone sparse-checkout，
                               无关目录不检出）
   └─ 归一化 frontmatter     （修正不合法名称为 kebab-case，补全缺失的 description）
   └─ 创建 symlink        →  ~/.dsh/skills/<skill-name>/  →  指向 repos/<name>/
   └─ 追加条目              →  ~/.dsh/skills-nexus/manifest.json

dsh-skills-nexus import package.zip --locked
   └─ 校验 labelled source metadata 与完整 commit SHA
   └─ 浅克隆/获取记录的 commit，再 detached checkout
   └─ 以 locked: true 写入条目；仅当远端明确报告该 commit 不可获取时
      才使用包内载荷

dsh-skills-nexus link <source>  # 任一已注册来源
   └─ 从 SOURCE_CONFIGS 解析根目录（覆盖参数 > 环境变量 > 默认候选）
   └─ 扫描 <root>/skills/ 的一层技能目录
   └─ 对每个发现的技能：
      └─ 创建 ownership: 'external' 的 manifest 条目
      └─ 创建 symlink → ~/.dsh/skills/<name>/ → 指向外部目录
   └─ 条目携带 groupPath 用于层级分组

dsh-skills-nexus link --project /path/to/skill-dir
   └─ 解析 <projectRoot>（cwd 最近的 .git 祖先，或 --project-root）
   └─ 扫描该目录：根 SKILL.md / 一层子目录 / 扁平 .md
   └─ 创建 symlink → <projectRoot>/.dsh/skills/<目录名>/ → 指向技能目录
   └─ 不写 manifest、不克隆、不复制

dsh-skills-nexus link --project --from qoder
   └─ 把来源 ID/别名映射到已敲定的项目目录（W1/W2/W3）
   └─ 只读扫描来源容器（忽略来源根 SKILL.md）
   └─ 每个技能包在 <projectRoot>/.dsh/skills 下创建一条 symlink
   └─ 已有链接只有规范目标仍在该来源内时才改指向

DSH filesystem provider（官方内置）
   └─ 扫描 ~/.dsh/skills/ → 自动发现所有 symlink 指向的 skill
   └─ 读取每个 SKILL.md 的 frontmatter + body
```

关键设计点：

- **用 symlink 替代自定义 provider**：官方 filesystem provider 负责发现、文件监听和错误容错——不用维护自定义 provider 代码。
- **每个 skill 独立的 `resourceBase`**：每个 symlink 指向该 skill 自己的克隆目录，因此相对路径（`references/`、`scripts/`、`assets/`）能正确解析。
- **多 skill 仓库支持**：集合仓库为每个发现的 skill 创建一个 symlink——都展平在 `~/.dsh/skills/` 顶层，官方 provider 单层扫描即可发现。
- **安装时归一化**：修正不合法的 frontmatter 名称，补全缺失的 description，确保官方 provider 不会静默跳过 skill。
- **enable/disable 轻量**：只是创建/删除 symlink，克隆数据始终保留在 `repos/` 中。
- **外部条目（`link` 通道）**：`ownership: 'external'` 的条目指向用户拥有的目录。`entrySkillDir(entry)` 对这些条目返回外部目录（对管理条目返回克隆目录）。`remove` 只删除链接和 manifest 条目，不删除目标目录。外部条目携带 `groupPath` 用于层级分组；`enable`/`disable --group <path>` 按前缀批量切换条目。
- **项目作用域只碰文件系统**：`link --project` / `list --project` / `remove --project` / `doctor --project` 作用于 `<projectRoot>/.dsh/skills`——provider 在 rank 100 扫描、先于用户级根。这里没有 manifest 条目、没有克隆、没有复制：目录本身就是记录。`remove --project` 只删被 `isLinkAt` 证实的链接，用户 vendored 进来的真实目录或文件会被报成 `not-a-link` 并原样保留。链接名取自技能的目录名（provider 就是按目录名识别技能），frontmatter 名只在目录名不含可用 ASCII 字符时兜底。写入按「项目 + 名字」走共享文件锁串行化；因为不碰 manifest，所以不取 manifest 锁。
- **平台项目来源是只读发现**：`list --project --sources` 与 `link --project --from` 把来源 ID/别名映射到已敲定的项目相对目录（W1：`.qoder/skills`、`.trae/skills`、`.agents/skills`；W2：`codebuddy`、`claude-code`、`copilot`、`cursor`、`opencode`、`gemini`、`zcode`、`augment`；W3：`kimi-code`、`pi`、`windsurf`），对来源根和每个技能文件做针对项目的 realpath containment，从不写入来源。来源根是容器，因此它自己的 `SKILL.md` 被忽略；扁平 `.md` 技能只报告、不能按目录链接。来源模式的链接计划比目录模式更严格：只有规范目标已经位于同一来源内的链接才可替换，因此来源之间绝不会互相改指向。同一个计划器支撑 `GET /project/list?sources=` 与 `POST /project/link { source }`；项目面板按报告逐来源分组，只在 `available` 行提供 **link**，CLI、HTTP 与面板不会漂移。
- **显式 package lock 是 manifest 事实**：`import --locked` 检出包记录的精确 commit 后写入 `locked: true`。健康检查不会根据 detached HEAD 推导该字段，因此普通 tag/commit pin 仍可区分；成功执行 `switch-version` 后显式锁被清除。

## SKILL.md 发现规则（每个克隆仓库内）

1. `<repoRoot>/SKILL.md` — 优先级最高；整个仓库作为单个 skill。
2. `<repoRoot>/<name>/SKILL.md` — 仓库按子目录打包多个 skill（仅单层，与官方 filesystem provider 一致；嵌套的 `**/SKILL.md` 被排除）。
3. `<repoRoot>/<name>.md` — 扁平 Markdown 文件（无配套资源）。

扁平扫描会跳过 `README.md` / `CHANGELOG.md` / `LICENSE.md`。

### 支持的 frontmatter 字段

必填：`name`、`description`。可选且被 provider 识别：
`disable-model-invocation`（布尔）、`user-invocable`（布尔）。其余字段
（`whenToUse`、`metadata` 等）会被解析并保留，但 nexus 不做进一步解释。

> **注意**：nexus 在安装时会归一化不合法的 frontmatter 名称（修正为 kebab-case），并补全缺失的 description，确保官方 provider 不会因为 frontmatter 有问题而静默跳过 skill。

## 文件系统布局

```
~/.dsh/
├── skills/                          # DSH 官方 skills 根目录（官方 provider 扫描这里）
│   ├── skill-a/        → symlink →  ~/.dsh/skills-nexus/repos/repo-a/
│   ├── skill-b/        → symlink →  ~/.dsh/skills-nexus/repos/repo-b/skills/foo/
│   └── trae-cn.skills.brainstorming/ → symlink →  ~/.trae-cn/skills/brainstorming/  （外部条目）
│
└── skills-nexus/
    ├── manifest.json                 # 状态后端：CLI 写
    └── repos/                        # git 克隆存放处（subdir 安装为稀疏）
        ├── repo-a/                  # 完整 git 克隆（nexus 管理）
        │   ├── SKILL.md
        │   └── references/…
        └── repo-b/                  # 稀疏克隆：只检出 skills/foo
            └── skills/
                └── foo/
                    └── SKILL.md
```

项目自带一个根，provider 在用户级根之前扫描它：

```
<projectRoot>/
└── .dsh/
    ├── skills/                     # provider rank 100（覆盖用户级根）
    │   ├── my-skill/      → link → /path/to/my-skill/
    │   └── vendored-skill/         # 用户提交的真实文件
    └── skills-disabled/            # 停用的条目（链接与真实目录）；provider 不扫描这里
        └── old-skill/     → link → /path/to/old-skill/
```

**为什么有两层目录？**

- `repos/` 是 nexus 的私有存储——所有 git 克隆都放在这里，保持原始结构不变。CLI 通过 git 对这些目录做 clone / pull / checkout 等操作。克隆由 nexus 管理：`add` / `update` 可能原地归一化 frontmatter（修正非法名称、补全缺失的 `description`），`update` 在拉取前会丢弃本地改动（有警告）——请勿手动编辑克隆。
- `~/.dsh/skills/` 是 DSH 官方的 skills 根目录——官方 filesystem provider 只扫描这一层。nexus 在这里为每个 skill 创建一个 symlink，指向 `repos/` 中的实际目录。这样官方 provider 就能自动发现所有 skill，无需自定义 provider。
- **外部条目**（由 `link <source>` 创建，来源共十九个）符号链接到 nexus 控制范围之外的目录——通常是 `~/.trae-cn/skills/`、`~/.trae/skills/`、`~/.codebuddy/skills/`、`~/.workbuddy/skills/`、`~/.agents/skills/`、`~/.config/opencode/skills/`、`~/.codeium/windsurf/skills/`、`~/.kimi-code/skills/`，或 `~/.qoder/` 与 `~/.qoder-cn/` 下的某个技能（用户级 `skills/`，或市场插件声明的技能目录）。nexus 不克隆、不更新、不删除那些目录。`remove` 只删除链接和 manifest 条目。
- **项目根是独立的**：provider 扫描 `<projectRoot>/.dsh/skills/` 的 rank 高于 `~/.dsh/skills/`。项目作用域只往那里写链接，别的什么都不写——没有 manifest 条目、没有克隆、没有复制——所以删除或移动项目不会留下 nexus 状态。已登记工作区通道还会切换文件夹里**已有的真实条目**；它从不创建或编辑它们。项目页同时也是只读查看器：解析文件夹自身的 `SKILL.md` 与链接目标用于展示；`disable` 把链接或真实条目移到同级的 `.dsh/skills-disabled/`（扫描根之外），`enable` 再移回。条目保留目标/内容，因此不需要状态文件，也从不编辑任何 `SKILL.md`。

### 已登记工作区模式

Project 页签还能直接进入用户没有手填的项目：web 宿主通过 `ctx.get('workspaceRegistry')` 暴露工作区注册表（由 `@deepseek-ai/dsh-web-app` 提供；headless 宿主没有）。`src/workspaces.ts` 是零依赖适配层——`workspaceRegistryOf(ctx)` 反射式读取该服务，因此插件不 import 宿主包；注册表缺失时只报 `available: false`，不降级。

授权是显式的，绝不从路径字符串推断：

- `resolveWorkspaceTarget()` 只接受注册表中**已登记**、且磁盘上仍存在的路径（否则 `unregistered` / `unavailable`）；
- 项目根及其 `.dsh`、`.dsh/skills`、`.dsh/skills-disabled` 各级不得是符号链接或 junction（`unsafe-root`），避免链接把移动操作重定向到项目之外；
- 任何未被某行登记的路径都会被拒绝——注册表是唯一的授权签发者。

`GET /workspace/project` 用与手填项目文件夹相同的 `projectReport(projectRoot, { sources })` 喂给已登记工作区面板：注册路径只作为授权 key，报告实际扫描解析出的 `projectRoot`（最近的 `.git` 祖先）中的 `.dsh` 条目与 14 个已敲定平台项目来源。旧 `/workspace/skills` 路由保留给旧客户端。

工作区项目路由（`/workspace/project/link`、`/toggle`、`/remove`）只在 `<projectRoot>/.dsh/skills{,-disabled}` 下写入：link 平台来源会创建 junction/symlink，toggle 通过 `projectEntryKind` 在两棵根之间移动链接或真实条目，remove 只删除已证明是链接的条目。平台来源目录保持只读，与手填项目文件夹路由完全一致。

旧 `/workspace/toggle` 路由的写操作只有一次 `rename`，且只针对真实目录。链接留在链接通道：`setProjectFilesEnabled()` 对链接返回 `not-files` 而不是移动 junction，`setProjectLinkEnabled()` 对真实目录仍返回 `not-a-link`。位置就是唯一状态，两种模式都不读也不写 manifest。手填 project folder 与链接流程保持不变；已登记工作区块是纯增量，位于 Project 页签中它们之上。

### `.dsh/skills-disabled` 是随项目保存的禁用状态

停用一个条目，就是把它 rename 到同级的 `.dsh/skills-disabled/`——provider 扫描根之外。这个目录是**随项目保存的状态**，不是临时垃圾：

- 在 DSH 里取消工作区登记不会删除它。下一次刷新注册表后该行从面板消失、注册表也不再授权写入，但项目文件夹保留用户的禁用选择；重新登记同一路径后这些选择仍在，enable 即可移回。
- nexus 从不删除禁用条目：没有“取消登记时清理”、没有 keep/delete 设置、也没有状态文件。是否删除由用户决定；如果不想提交，可以把 `.dsh/skills-disabled/` 加进 `.gitignore`。
- 这也是工作区通道不注册自定义 provider 的原因。provider 覆盖层必须压过官方 filesystem provider 和其他技能插件，依赖内部的 rank/layering 规则，而且会让“装了 nexus”改变 DSH 看到的技能集合。rename 只改文件系统，官方和第三方 provider 读到的是同一份事实。
- 如果宿主以后提供原生 disable/override API，nexus 可以在同一套 UI 后面适配；在那之前，位置就是状态。

`src/external.ts` 的来源注册表配置 `envVar`、`defaultDirName` 或有序 `rootCandidates`，以及每个来源自带的 `discover`（`(root) => DiscoveredSkill[]`）。
`trae-cn` 使用 `TRAE_CN_DIR` / `.trae-cn`，`trae` 使用 `TRAE_DIR` / `.trae`，两者都走 `plainDiscovery(['skills'])`。
`qoder` 使用 `QODER_DIR` / `.qoder`，`qoder-cn` 使用 `QODER_CN_DIR` / `.qoder-cn`；两者共用 `src/qoder.ts` 的同一个发现函数，因为两个客户端的布局一致：用户级 `<root>/skills/` + `<root>/plugins/installed_plugins_v2.json` 中列出的市场插件，逐个读插件的 `plugin.json`。
`qoder-bundler` 在两个根里都一律排除——那些插件随客户端下发，依赖 Qoder 宿主运行时。
`codebuddy` 使用 `CODEBUDDY_DIR` / `.codebuddy`，`workbuddy` 使用 `WORKBUDDY_DIR` / `.workbuddy`，两者同样都走 `plainDiscovery(['skills'])`——这两个客户端把用户安装的技能直接放在 `<root>/skills/` 下，根下其他子目录不在契约内。
注册表共十九个来源。除 `qoder` / `qoder-cn` 外全部走 `plainDiscovery(['skills'])`：其中六个复用客户端自己的配置根变量（`COPILOT_HOME`、`CLAUDE_CONFIG_DIR`、`PI_CODING_AGENT_DIR`、`CODEX_HOME`、`OPENCODE_CONFIG_DIR`、`OPENCLAW_STATE_DIR`），其余用按默认目录名派生的 nexus 侧 `*_DIR`（`.kimi-code` → `KIMI_CODE_DIR`）。`KIMI_CODE_HOME` 与 `GEMINI_CLI_HOME` 被排除：它们替换的是客户端自己的数据根/home，不是扫描根。`rootCandidates` 能力保留但目前无消费者；app/CLI/IDE 三个形态各用不同 global 目录的 Antigravity 是它的预期用户。
`--source-dir` 覆盖当前来源根目录，旧 `--trae-cn-dir` 是较低优先级的兼容别名。
`resolveSourceRoots` 按顺序检查全部默认候选，显式参数或环境变量覆盖时只检查该路径。
`discoverSkills` 按绝对目录去重，`planLinkLocal` 对跨根同名管理条目保留第一项，并用发现结果里的 `segment`（固定子目录名或插件名）拼出扁平名：`['trae-cn', 'skills', 'brainstorming']` 与 `['qoder', 'superpowers', 'brainstorming']`。
每个声明目录仍只扫一层，不支持嵌套布局，也从不包含内置技能。
卸载默认组用 `remove --group <source>`，例如 `remove --group trae`、`remove --group shared` 或 `remove --group kimi-code`，外部目录保持不动。

`enable` / `disable` 就是创建/删除 symlink——轻量且原子化，克隆数据始终保留在 `repos/` 中。`remove` 则同时删除 symlink 和克隆目录。

可用 `DSH_HOME`（默认 `~/.dsh`）或 `DSH_SKILLS_NEXUS_HOME`（默认 `<DSH_HOME>/skills-nexus`）覆盖根目录。
