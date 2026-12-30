# DSH Skill Manager

DeepSeek Harness 的技能管理插件：集中查看、启停、组织、创建和导入技能，并可从 SkillHub 市场发现与安装技能。

- 项目名 / GitHub 仓库：`dsh-skill-manager`
- npm 包名：`@snlwyyd-spec/dsh-skill-manager`
- DSH 侧边栏入口：**技能**

## 功能

- **已安装**：统一展示 `~/.dsh/skills`、`~/.agents/skills` 与插件 provider 提供的技能；同名技能合并为一行，详情页列出全部副本和实际路径。
- **列表 / 卡片视图**：已安装页可在列表与卡片之间切换；两种视图共享搜索、分组、启停、详情与删除/卸载。卡片展示图标、名称、徽标、两行描述、启停开关与“···”菜单，整卡点击进详情。
- **自定义分组**：支持“按来源 / 按分组”两种分组方式；自定义分组单归属，可以新建、重命名、上移/下移与删除，通过技能“···”菜单或详情页移动技能；未被分组的技能归入“未分组”。
- **启停不改源文件**：启停状态只写入插件自己的策略账本，不修改 `SKILL.md`；存储不可用时按 fail-closed 处理并禁止写入。
- **详情**：展示 Markdown 正文、路径、全部副本、市场版本、本地修改状态、分组归属；符号链接技能只读且不可删除。
- **图标**：支持上传图片、选择内置图形、恢复默认；优先级为手动覆盖 → 技能自带图标 → 市场条目图标 → 按名称与描述推断的分类图形。
- **创建技能**：在面板里输入一句话，插件会在新会话中打开内置 `skill-manager-creator`，由它问清用途后调用 `skill_manager_create` 工具写入 `$DSH_HOME/skills`，支持同时写入 `references/`、`scripts/` 等附属文本文件。
- **导入**：支持 `.zip`、整个文件夹和单个 `SKILL.md`，导入前校验路径、文件数、解压体积与深度；遇到同名技能先确认是否覆盖。
- **市场**：浏览 SkillHub 下载榜、搜索、预览 `SKILL.md` 正文，并安装、更新或卸载市场技能。
- **中英文**：跟随 DSH 语言设置即时切换。

## 视图与分组

- **视图切换**：已安装工具栏右侧提供列表 / 卡片图标切换；默认列表，市场页保持卡片网格；视图偏好保存在浏览器 `localStorage`。
- **分组方式**：工具栏可在“按来源”（DSH / 公共技能 / 由插件提供）与“按分组”之间切换，默认按来源；偏好保存在 `localStorage`。
- **管理**：“新建分组”按钮用于创建分组（名称去除首尾空格后 1–40 个字符，不允许重名或使用保留名“未分组”）；分组标题的“···”菜单支持重命名、上移、下移与删除；技能行/卡片菜单和详情页可选择“移动到分组”。
- **行为规则**：删除分组后组内技能回到“未分组”，不会删除技能；删除或卸载技能会同步清除其分组归属；分组按手动顺序排列；按分组且无搜索词时显示空组占位，有搜索词时隐藏无匹配项的分组。
- **保存**：插件状态（策略、市场安装记录、图标覆盖、自定义分组）保存在 `$DSH_HOME/skill-manager/state.json`，不跨机器同步。视图与分组方式偏好保存在浏览器本地。

## 安装

要求：DeepSeek Harness `^0.3.0-rc.5 || ^0.4.0-rc.1`（已在 `0.4.0-rc.2` 上验证），Node.js `^22.19.0 || >=24.0.0`。

### GitHub Release 预构建包

```bash
dsh plugin --profile <profile> add https://github.com/snlwyyd-spec/dsh-skill-manager/releases/latest/download/dsh-skill-manager.tgz
```

### DSH Desktop 本地目录

1. `npm ci && npm run build`
2. 打开「设置 → 插件 → 添加插件」，选择本地项目目录 `dsh-skill-manager`。
3. 如果界面提示需要重启，重启 DSH 即可；也可直接使用上面的 Release 预构建包。

### 从源码安装（dsh web）

```bash
npm ci
npm run build
dsh plugin --profile <profile> add link:<本目录绝对路径>
```

装好后侧边栏会出现「技能」，里面分「已安装」和「市场」两个标签。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_HOME` | `~/.dsh` | 可写技能根 `$DSH_HOME/skills` |
| `DSH_AGENTS_HOME` | `~/.agents` | 公共技能根 `$DSH_AGENTS_HOME/skills`；可查看、启停、删除 |

## 安全边界

- 路由只挂在宿主 web 服务上，不额外开端口；写请求校验同源（`application/json`、`Sec-Fetch-Site`、`Origin`）。
- 路径由服务端重建，客户端只传技能名和分组 id；标签页内不执行技能内脚本。
- 导入校验相对路径、深度 ≤ 8、文件数 ≤ 500、解压总量 ≤ 64 MiB；拒绝符号链接目标覆盖。
- SkillHub 市场内容为第三方提示词：安装前展示正文，不自动安装。
- 策略、图标与分组存储不可用时按只读处理（策略状态 fail-closed）。

## 开发

```bash
npm run typecheck   # 宿主 + 客户端
npm run build       # tsc + esbuild
npm test            # 核心能力与 HTTP 路由测试
npm run check       # 以上全部
```

## 许可与第三方声明

本项目以 MIT 许可发布，见 [LICENSE](./LICENSE)。第三方组件与许可声明见 [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)。
