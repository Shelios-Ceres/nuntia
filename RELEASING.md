# 发布清单（给维护者）

这份清单写给 Nuntia 的维护者，按顺序做。`<version>` 表示新版本号（例如 `0.2.0`），换成你定的值。命令都按 bash 写；在 Windows 上请用 Git Bash，不要用 PowerShell 或 cmd（`NUNTIA_HOME=… 命令` 这种写法、`grep`、`tar` 在那里不成立）。

> **对外发布的每一步，都要维护者本人亲自操作。** 包括：创建公开仓库、`git push`、`npm publish`、打 tag、建 GitHub Release。脚本或 agent 可以帮你准备和检查（比如下面的第 1 到 6 步），但不要让它们代你执行这些对外的步骤；它们一旦执行就收不回来。

## 0. 准备

- 有 npm 账号，并且在命令行登录过：

  ```bash
  npm whoami
  ```

- 包名 `nuntia` 还没被占用。下面的命令返回 `E404`，说明名字是空的（2026-11 实测为空，发布前再确认一次）：

  ```bash
  npm view nuntia name
  ```

- 本机装有 Node.js 24 或更新版本（`node -v`）。`~/.nuntia/leak-words.txt` 是你自己的私人词表（第 6 步用），格式见 README 的 Development 一节。

## 1. 定版本号，并改全所有位置

版本号不是只写在一个地方。下面这些位置都要改成 `<version>`：

| 位置 | 内容 |
|---|---|
| `package.json` | 字段 `version` |
| `package-lock.json` | 两处：文件开头的 `version`，以及 `packages` 里 `""` 那一项的 `version` |
| `plugins/antigravity/plugin.json` | 字段 `version`。`npm run package:agy` 用它给插件 ZIP 命名 |
| `src/cli/index.ts` | `nuntia help` 的标题行，`Nuntia (青鸟 · agent-relay) CLI v0.1.0` |
| `src/mcp/server.ts` | MCP server 的 `version`（`new McpServer` 的参数里） |
| `scripts/package-agy-plugin.mjs` | 读不到 `plugin.json` 的版本时的兜底值（`pluginMeta.version \|\| "0.1.0"`） |
| `plugins/antigravity/README-INSTALL.md` | 文中示例命令里的 ZIP 文件名 `nuntia-agy-plugin-<version>.zip`（两处） |

`package.json` 和 `package-lock.json` 可以一条命令一起改，不会打 tag，也不会提交：

```bash
npm version <version> --no-git-tag-version
```

其余位置手动改。改完再搜一遍有没有漏的（旧版本号 `0.1.0` 在 README 里作为“从哪个版本升级”出现，那几处是对的，不用改；`CHANGELOG.md` 里讲 0.1.0 的内容同理）：

```bash
git grep -n "0\.1\.0"
```

## 2. 更新 CHANGELOG

把 `CHANGELOG.md` 里的 `## [未发布]` 改成 `## [<version>] - <YYYY-MM-DD>`。文件开头那句“版本号到正式发布时再定”也要改掉。需要的话，在它上面再加一个空的 `## [未发布]`，留给下一轮。

## 3. 换掉 `package.json` 里的占位地址

现在 `repository.url` 还是占位值（`OWNER`）。建好公开仓库之后，把这三项换成真实地址（`homepage`、`bugs` 如果还没有，就补上）：

```json
{
  "repository": { "type": "git", "url": "git+https://github.com/<owner>/<repo>.git" },
  "homepage": "https://github.com/<owner>/<repo>#readme",
  "bugs": { "url": "https://github.com/<owner>/<repo>/issues" }
}
```

同时把 `README.md`（“From a source checkout”一节）和 `README.zh-CN.md`（“从源码仓库安装”一节）里的 `git clone` 占位地址换成同一个地址，并确认没有别处还留着 `OWNER`：

```bash
git grep -n "OWNER"
```

## 4. 在干净的 clone 里完整检查

先把上面 1 到 3 步的改动提交到本地仓库，再克隆一份新的（不要在开发用的工作目录里做，那里可能有没提交的改动和旧的 `node_modules`、`dist`）：

```bash
git clone <仓库地址或本地仓库路径> nuntia-release-check
```

```bash
cd nuntia-release-check
```

按顺序执行，任何一步失败都先停下来查原因：

```bash
npm ci
```

```bash
npm run typecheck
```

```bash
npm test
```

```bash
npm run package:agy
```

`npm run package:agy` 会在 `dist/` 里生成 `nuntia-agy-plugin-<version>.zip`，并自动用你的 `~/.nuntia/leak-words.txt` 扫描里面的文本文件；命中就会报错并指出文件。

## 5. 打包，并在临时目录里装一遍

仍然在干净的 clone 里：

```bash
npm pack
```

生成 `nuntia-<version>.tgz`。先看一眼包里装了什么，确认只有预期的文件（`dist/*.mjs`、`plugins/`、`scripts/`、README、CHANGELOG、LICENSE、`THIRD-PARTY-NOTICES.md`、`package.json`）：

```bash
tar -tzf nuntia-<version>.tgz
```

然后装到一个临时 prefix 里，这样不会动你机器上已有的全局安装：

```bash
npm i -g --prefix <临时目录> ./nuntia-<version>.tgz
```

运行装好的命令。Windows 上命令直接在 `<临时目录>` 下，macOS 和 Linux 上在 `<临时目录>/bin` 下。下面以 Windows 的位置为例；`NUNTIA_HOME` 指到一个临时目录，避免 `doctor` 往你真实的 `~/.nuntia` 里建文件：

```bash
<临时目录>/nuntia help
```

```bash
NUNTIA_HOME=<另一个临时目录> <临时目录>/nuntia doctor
```

检查：`help` 第一行显示的是 `v<version>`；`doctor` 输出一段 JSON 且没有报错。

## 6. 用私人词表扫描 tarball 和 git 历史

没有现成的脚本做这一步，下面的命令用 Git Bash（或 macOS、Linux 的终端）。先把词表里的注释行、空行和 Windows 换行符去掉；空行如果留在里面，`grep -f` 会匹配到每一行：

```bash
tr -d '\r' < ~/.nuntia/leak-words.txt | sed -e 's/^[[:space:]]*//;s/[[:space:]]*$//' | grep -v '^#' | grep -v '^$' > <临时目录>/words.txt
```

扫描 tarball。（在 Windows 的 Git Bash 里，`tar` 会把带盘符的路径，例如 `C:/...`，当成远程主机而报错。`.tgz` 文件要用相对路径，也就是在 clone 目录里直接写文件名，像下面这样。）解开后只列出命中的文件名，不打印命中的内容（词本身可能就是私人信息）；没有任何输出，就是没命中：

```bash
mkdir <临时目录>/unpacked && tar -xzf nuntia-<version>.tgz -C <临时目录>/unpacked
```

```bash
grep -rliIF -f <临时目录>/words.txt <临时目录>/unpacked
```

再扫一遍本机路径。README 里安全模型的例子（`C:\Users\x`）是预期的命中，其余都要查：

```bash
grep -rlIE '[A-Za-z]:[\\/]+Users|/Users/|/home/[a-z]' <临时目录>/unpacked
```

扫描 git 历史，包括所有分支和 tag 上的代码改动、提交说明、作者信息和分支名、tag 名。**如果之前做过历史改写，请先确认并删除本地历史改写备份 tag（例如 `backup/...`），并执行 `git reflog expire --expire=now --all && git gc --prune=now` 清理不可达对象后再扫描，否则 `git log --all` 会继续扫出旧历史。** 下面每条命令输出的是命中的**行数**，是 0 才对：

```bash
git log --all -p | grep -ciF -f <临时目录>/words.txt
```

```bash
git log --all --format='%an %ae %cn %ce %s%n%b' | grep -ciF -f <临时目录>/words.txt
```

```bash
git for-each-ref --format='%(refname)' | grep -ciF -f <临时目录>/words.txt
```

命中不是 0 的话，去掉 `-c` 看具体是哪几行。历史里的命中要在**推送到公开仓库之前**处理：改写历史，或者确认这个词可以公开。推送之后再改写，旧内容在别人的 clone 和镜像里已经收不回来了。

如果要把插件 ZIP 也作为 GitHub Release 的附件，第 4 步里 `npm run package:agy` 的扫描已经覆盖了它里面的文本文件。

## 7. 试发布，再正式发布

先试发布。它会走完打包流程并列出会发布的文件，但不会真的发布：

```bash
npm publish --dry-run
```

确认文件列表和版本号都对，再正式发布（有双因素验证的话，按提示输入一次性验证码）：

```bash
npm publish
```

发布之后，同一个版本号不能再改内容；发现问题只能发新版本。发布后看一眼：

```bash
npm view nuntia version
```

## 8. 打 tag，建 GitHub Release

tag 打在第 4 步检查通过的那个提交上：

```bash
git tag -a v<version> -m "v<version>"
```

```bash
git push origin v<version>
```

在 GitHub 上建 Release：选这个 tag，标题写 `v<version>`，正文把 `CHANGELOG.md` 里 `## [<version>]` 对应的那一段原样粘进去（含不兼容改动的说明）。用 `gh` 的话，先把那一段存成一个文件，再执行：

```bash
gh release create v<version> --title "v<version>" --notes-file <正文文件>
```

最后确认：Release 页面显示正确；CI 在这个提交上是绿的；用一台干净的机器（或临时 prefix）执行 `npm i -g nuntia` 和 `nuntia doctor`，能装、能跑。
