# dsh-west-worktree

一个本地 DSH 插件包 + 独立 CLI：用每个仓库一条 git worktree 的方式，为每个任务创建独立的 west 工作区。无需配置：从 `.west/config` 自动识别源工作区，新工作树默认建在源工作区同级的 `<源目录名>-wt/<任务名>`。

## 目录结构

- `cli/west_wt.py` — 独立 Python CLI（`info` / `create` / `list` / `remove`），无第三方依赖。
- `index.js` — DSH Host 插件：`west_worktree` 工具、`/west-worktree/api` 接口、west 工作区识别。
- `client.js` — DSH 客户端插件：在每个 west 工作区的「更多」菜单里加「新建 west 工作树」（非 west 工作区不显示），在已登记的工作树工作区菜单里加「删除 west 工作树…」，并承载两个弹窗。
- `cordis.patch.yml` — 插入插件行；不需要预先写配置。

## 命令行

```powershell
python cli\west_wt.py info                        # 显示识别到的 west 工作区和工作树根目录
python cli\west_wt.py list
python cli\west_wt.py create my-task               # -> <源目录名>-wt\my-task
python cli\west_wt.py create my-task --root F:\wt # 可选，自定义根目录
python cli\west_wt.py create my-task --base manifest
python cli\west_wt.py create my-task --no-mirror --no-hooks
python cli\west_wt.py remove my-task               # 有未提交改动会拒绝
python cli\west_wt.py remove my-task --force
```

`--json` 让每个命令只输出一个 JSON 对象；失败时输出 `{"ok":false,"error":...}` 并退出 1，能用 `--force` 解决的拒绝会额外带 `"forceable":true`。

需要 Python 3.8+、`git` 和 `west`（在 PATH 中，或能被同一个 Python 导入）。DSH Host 默认依次尝试 `python`、`python3`、`py`；可在插件配置的 `python` 字段指定解释器。

## 在 DSH 中安装

Plugins > Add plugin > 选择本目录（或对当前绝对路径调用 `plugin_manager install_bundle`），然后在桌面端 Profile 中启用这个插件包。改动会作用于该 Profile 下的所有会话。

已发布到 npm：[`dsh-west-worktree`](https://www.npmjs.com/package/dsh-west-worktree)。用 `plugin_manager install_bundle` 并以 `dsh-west-worktree` 为目标安装，或在 DSH Profile 里执行 `npm install dsh-west-worktree`。

## 测试

```powershell
python -m unittest discover -s tests -v
npm run check
```

覆盖范围：任务名校验、工作区根条目镜像（文件、忽略项、junction 重定向、exclude 排除规则、疑似凭据告警）、符号链接安全的删除、真实 git 仓库的创建/删除流程、失效锁接管、标记校验，以及 `"forceable"` JSON 拒绝。`npm run check` 运行 JS 语法检查和 Host 插件测试（运行中会话统计与删除拒绝）。

## 发布

- `CI` 在每次推送到 `main` 和 Pull Request 时运行测试和 `npm pack --dry-run`。
- `release` 在推送 `v*` tag 时通过 Trusted Publishing（GitHub OIDC）发布到 npm。tag 必须与 `package.json` 的版本一致；已发布的版本会跳过。
- npmjs.com 一次性配置：包 **dsh-west-worktree** → Settings → Trusted publishing → GitHub Actions：user `anwesc`、repository `dsh-west-worktree`、workflow `release.yml`，并允许 `npm publish`。
- 发布步骤：修改 `package.json` 版本，提交，`git tag vX.Y.Z`，`git push origin main --tags`。

## 注意事项

- 工作树共享源仓库的对象库，不会 clone 或 fetch。
- 如果某些仓库里已经存在 `wt/<任务名>` 分支，但没有被存活的工作树检出（例如之前手工删掉了工作树目录，或未合并分支被保留），`create` 会先清理失效的 worktree 记录，再把这些分支重新挂到新目录上，而不是失败；只有分支正在另一个存活的工作树里被检出时才会冲突。输出会报告重新挂载的仓库数量。
- `--base manifest` 会在本地解析每个项目固定的版本；解析不到时，该项目回退到当前 HEAD，并在 `warnings` 和 `manifestFallbacks` 里列出，不再静默回退。
- 每个工作树都有自己的 `.west/config`、每个仓库的 `wt/<任务名>` 分支，以及独立的构建目录。
- `remove` 会拒绝有未提交改动的工作树；不带 `--force` 时会删除已合并的分支、保留未合并的分支（在输出中列出），带 `--force` 时一并丢弃未合并分支。非强制删除会在删除任何东西之前先检查未提交改动和多余文件，被拒绝时工作树、分支和登记表都保持不变。删除前还会校验目标目录里的 `.west/wt-source.json` 仍指向源工作区；`--json` 拒绝中凡是能用 `--force` 解决的会带 `"forceable":true`。DSH Host 和 `west_worktree` 工具还会在该工作树内有会话正在运行回合时拒绝删除。
- 登记表位于源工作区的 `.west/worktrees.json`；从另一个工作树创建的目录也登记在那里。
- 任务名必须以字母或数字开头，只能包含字母、数字、`.`、`_`、`-`，最长 64 个字符；不能含 `..`、不能以 `.` 或 `.lock` 结尾，也不能是 Windows 保留设备名（`CON`、`NUL`、`COM1` 等）。
- `.west/west-wt.lock` 用于串行化登记表操作。锁里记录持有者 PID：持有进程已退出时会立即接管，存活进程持有的锁即使很旧也不会被误删。
- 创建完成后，工具会镜像源工作区根层的非项目条目（文件、点文件、agent 条目；指向工作区内部的符号链接/junction 会改指向新工作树），然后执行 `<源>/.west/hooks/post-create.*`（支持 `.cmd`/`.bat`/`.ps1`/`.py`/`.sh`，工作目录是新工作树，环境变量为 `WEST_WT_SOURCE`、`WEST_WT_TARGET`、`WEST_WT_SLUG`、`WEST_WT_BRANCH`、`WEST_WT_BASE`）。`--no-mirror` 和 `--no-hooks` 会跳过这两步。钩子失败只作为警告，不会回滚。从衍生工作树创建时，镜像和钩子都使用原始源工作区（`WEST_WT_SOURCE`）。根条目名匹配 `<源>/.west/mirror-exclude` 中 glob 模式（每行一个，`#` 为注释）的会被跳过；镜像了疑似凭据名称（`.env`、`*.pem`、`*.key`、`*secret*` 等）时会在结果和弹窗里告警。
- 镜像出来的是文件副本：其中的绝对路径（例如 `.mcp.json` 里的数据目录）仍指向源工作区，除非 post-create 钩子重新生成。
- 创建提示（镜像/钩子失败、跳过的非 git 项目、复用的同名分支、manifest 回退）会在工作区打开后继续显示在弹窗里；CLI 通过 `--json` 的 `warnings` 和相关结构化字段返回同样的信息。
- `remove` 把 `.west` 和镜像过来的根条目（以及钩子在这些名字下重新生成的内容）当作自己的脚手架；根目录下其他任何文件都会阻止非强制删除。删除过程从不跟随符号链接或 junction。
- 删除菜单项会先确认，再通过同一个 API 执行 `remove`，然后从侧栏移除该工作树对应的 DSH 工作区（会话记录保留在「未分组」）。拒绝信息带 `"forceable":true`（未提交改动或多余文件）时，弹窗会提供强制删除操作；非强制删除保留了未合并分支时，弹窗会列出这些分支，而不是静默关闭。
- 硬件（串口、开发板）不会被工作树隔离。
