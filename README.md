# dsh-west-worktree

一个本地 DSH 插件包 + 独立 CLI：为每个任务创建独立的 west 多仓库工作区，每个仓库一条 git worktree。插件从 `.west/config` 自动识别源工作区，新工作树默认创建在源工作区同级的 `<源目录名>-wt/<任务名>`，无需手动配置路径。

## 功能

- **任务级隔离**：为 west manifest 中的每个项目创建一条共享对象库的 git worktree 和一条 `<branchPrefix>/<任务名>` 分支（默认 `wt/<任务名>`），并生成可直接使用的 `.west` 配置与构建目录。
- **DSH 集成**：提供「新建 west 工作树」「删除 west 工作树…」菜单、创建进度、创建提示和删除确认对话框。
- **管理页面**：侧栏插件列表中的「West 工作树」入口会打开主区域管理页，按源工作区分组显示仓库完整性、未提交改动、运行中会话、目录缺失状态；支持搜索、新建、删除、复制路径、打开目录、打开已有会话，以及批量清理目录已丢失的失效登记。
- **助手工具与 CLI**：DSH 工具 `west_worktree` 和 Python CLI 支持 `info` / `list` / `status` / `create` / `remove`。
- **创建工作区根配置**：镜像根层非项目文件（点文件、agent 条目、链接），并运行 `.west/hooks/post-create.*` 钩子；支持 `.west/mirror-exclude` 排除规则和疑似凭据条目告警。

## 安装到 DSH

已发布到 npm：[`dsh-west-worktree`](https://www.npmjs.com/package/dsh-west-worktree)。

- 在 DSH 中使用 `plugin_manager install_bundle`，目标填 `dsh-west-worktree`；
- 或在 DSH Profile 中执行 `npm install dsh-west-worktree`；
- 也可以 Plugins > Add plugin 选择本仓库目录。

安装后在桌面端 Profile 中启用。改动影响该 Profile 下的所有会话。

## 在 DSH 中使用

1. 在侧栏某个 west 工作区的「更多」菜单（或右键）里点「新建 west 工作树」。
2. 填任务名、分支前缀（默认取上次点「设为默认」保存的值，否则取插件配置 `branchPrefix`，首次为 `wt`；创建时可直接修改，点输入框旁的「设为默认」可保存为下次的默认值），选择基线（当前 HEAD / west.yml 固定版本），点「创建并打开会话」。
3. 插件为每个仓库创建 git worktree，新目录会加为工作区并打开新会话。镜像/钩子告警、跳过的非 git 项目、复用的同名分支、manifest 回退会显示在弹窗里。
4. 删除：在工作树工作区的「更多」菜单（或右键）里点「删除 west 工作树…」。有未提交改动或根目录多余文件时会拒绝并提供强制删除；有会话正在该工作树里运行时会拒绝，需先停止会话。
5. 管理：侧栏「新会话」下方插件列表里的「West 工作树」入口会打开主区域管理页。页面按源工作区分组显示状态（仓库完整性、未提交改动、运行中会话、目录丢失），支持搜索、刷新、新建、删除、复制路径、打开目录，以及批量清理失效登记。每行「打开」会优先打开该工作树已有的最近会话，没有会话时才新建；用户选择的源工作区和侧栏入口位置（靠前 / 默认 / 靠后）会被记住。

非 west 工作区不会显示创建工作树的菜单入口；只有本插件创建并在登记表里的工作树才会显示删除入口。侧栏收起时插件入口自动只显示图标。更详细说明见 [使用说明](docs/DETAIL.zh.md)。

## 命令行

```powershell
python cli\west_wt.py info                        # 显示识别到的 west 工作区和工作树根目录
python cli\west_wt.py list
python cli\west_wt.py status                      # 工作树状态：仓库完整性、未提交改动
python cli\west_wt.py create my-task               # -> <源目录名>-wt\my-task
python cli\west_wt.py create my-task --root ..\worktrees # 可选，自定义根目录
python cli\west_wt.py create my-task --branch-prefix work/wt # 可选，自定义分支前缀
python cli\west_wt.py create my-task --base manifest
python cli\west_wt.py create my-task --no-mirror --no-hooks
python cli\west_wt.py remove my-task               # 有未提交改动会拒绝
python cli\west_wt.py remove my-task --force
```

`--json` 让每个命令只输出一个 JSON 对象；失败时输出 `{"ok":false,"error":...}` 并退出 1，能用 `--force` 解决的拒绝会额外带 `"forceable":true`。

## 运行环境与兼容性

- DSH 插件要求：`engines.dsh` 为 `^0.4.0-rc.1`（当前在 DSH 0.4.0-rc.1 上开发验证）。
- Python 3.8+、`git` 和 `west`（在 PATH 中，或能被同一个 Python 导入）。DSH Host 默认依次尝试 `python`、`python3`、`py`；可在插件配置的 `python` 字段指定解释器。
- 插件配置支持 `branchPrefix`（默认 `wt`），新工作树分支为 `<branchPrefix>/<任务名>`，例如 `work/wt/my-task`；也可在创建弹窗里点「设为默认」保存默认前缀（优先于插件配置）。已有工作树保留登记的分支不受影响。
- 已在 Ubuntu 和 Windows 的 GitHub Actions 上运行测试。

## 工作区根镜像与钩子

创建完成后：

- 镜像源工作区根层的非项目条目（文件、点文件、agent 条目；指向工作区内部的符号链接/junction 会改指向新工作树，指向外部的链接保持原目标）。
- 然后执行 `<源>/.west/hooks/post-create.*`（支持 `.cmd`/`.bat`/`.ps1`/`.py`/`.sh`，工作目录是新工作树，环境变量为 `WEST_WT_SOURCE`、`WEST_WT_TARGET`、`WEST_WT_SLUG`、`WEST_WT_BRANCH`、`WEST_WT_BASE`）。钩子失败只作为警告，不会回滚。
- `--no-mirror` 和 `--no-hooks` 跳过对应步骤。
- 根条目名匹配 `<源>/.west/mirror-exclude` 中 glob 模式（每行一个，`#` 为注释）的会被跳过；镜像了疑似凭据名称（`.env`、`*.pem`、`*.key`、`*secret*` 等）时会在结果和弹窗里告警。
- 从衍生工作树创建时，镜像和钩子都使用原始源工作区。
- 镜像的是文件副本：其中的绝对路径（例如 `.mcp.json` 里的数据目录）仍指向源工作区，除非 post-create 钩子重新生成。

## 安全边界与行为

- 工作树共享源仓库的对象库，不会 clone 或 fetch；每个工作树有自己的 `.west/config`、每个仓库的任务分支和独立构建目录。
- 若任务分支已存在但没有被存活的工作树检出，`create` 会先清理失效记录，再复用分支，保留已有提交；只有分支正在另一个存活工作树里被检出时才冲突。输出会报告复用数量。
- `--base manifest` 在本地解析固定版本；解析不到时该项目回退到当前 HEAD，并在 `warnings` 和 `manifestFallbacks` 里列出。
- `remove` 拒绝未提交改动；非强制删除会先检查未提交改动和根目录多余文件，通过后才删除工作树、分支和目录，被拒绝时状态不变。删除前校验 `.west/wt-source.json` 仍指向源工作区。
- 不带 `--force` 时，已合并的分支自动删除，未合并分支保留并列出；带 `--force` 会丢弃未合并分支。DSH Host 和 `west_worktree` 工具会在工作树内有会话运行中回合时拒绝删除。
- `.west/worktrees.json` 是登记表；`.west/west-wt.lock` 串行化操作，锁记录持有者 PID，进程退出后立即接管。
- 任务名必须以字母或数字开头，只能包含字母、数字、`.`、`_`、`-`，最长 64 个字符；不能含 `..`、以 `.` 或 `.lock` 结尾，也不能是 Windows 保留设备名（`CON`、`NUL`、`COM1` 等）。
- `remove` 把 `.west` 和镜像过来的根条目（以及钩子在这些名字下重新生成的内容）视为脚手架；其他根文件会阻止非强制删除。删除过程不跟随符号链接或 junction。
- 工作树只隔离文件系统，不隔离硬件或其他共享资源。

## 维护

插件目录结构、本地测试、CI 和 npm 发布流程见 [维护与发布](docs/MAINTAINING.md)。
