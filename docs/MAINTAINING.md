# 维护与发布

本文面向维护者，说明项目结构、测试和发布流程。用户使用说明见 [README](../README.md)。

## 目录结构

- `cli/west_wt.py` — 独立 Python CLI（`info` / `create` / `list` / `remove`），无第三方依赖。
- `index.js` — DSH Host 插件：`west_worktree` 工具、`/west-worktree/api` 接口、west 工作区识别、活跃会话检查。
- `client.js` — DSH 客户端插件：工作区菜单入口、主区域管理页面和创建/删除弹窗。
- `cordis.patch.yml` — 插入插件行；不需要预先写配置。
- `tests/test_west_wt.py` — Python 单元测试和真实 git 仓库的集成测试。
- `tests/host.test.mjs` — Host 插件的 Node 测试（活跃会话统计与删除拒绝）。

## 本地开发

将当前目录作为插件包安装到 DSH Profile，例如对当前绝对路径调用 `plugin_manager install_bundle`；修改文件后重新启用插件行或重新安装即可加载新代码。

## 测试

```powershell
python -m unittest discover -s tests -v
npm run check
npm pack --dry-run
```

- Python 测试覆盖任务名校验、工作区根条目镜像（文件、忽略项、junction 重定向、exclude 排除规则、疑似凭据告警）、符号链接安全的删除、真实 git 仓库的创建/删除/状态查询流程、创建进度事件、失效锁接管、标记校验，以及 `"forceable"` JSON 拒绝。
- `npm run check` 运行 JS 语法检查和 Host 插件测试（运行中会话统计、删除拒绝、概览接口）。
- 发布前用 `npm pack --dry-run` 确认内容；不要在包内包含 `tests/__pycache__/*.pyc` 等临时文件。

## CI

- `CI` 在每次推送到 `main` 和 Pull Request 时运行 Python 测试、`npm run check` 和 `npm pack --dry-run`；矩阵覆盖 Ubuntu 和 Windows。
- `release` 在推送 `v*` tag 时通过 Trusted Publishing（GitHub OIDC）发布到 npm。tag 必须与 `package.json` 的版本一致；已发布的版本会跳过。

## 发布步骤

1. 修改 `package.json` 的 `version`（同时保持 `engines.dsh` 与当前支持的 DSH 版本一致）。
2. 运行全部测试和打包检查。
3. 提交改动，`git tag vX.Y.Z`，再 `git push origin main --tags`。
4. 确认真实 tag 对应的 CI 和 release workflow 都成功，并在 npm 上确认新版本已生效。

## npm 一次性配置

npmjs.com：包 **dsh-west-worktree** → Settings → Trusted publishing → GitHub Actions：user `anwesc`、repository `dsh-west-worktree`、workflow `release.yml`，并允许 `npm publish`。
