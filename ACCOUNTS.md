# ShelfHub Accounts · Ego Lite 店铺管理

此版本可以独立启动。扩展提供店铺列表、专用配置绑定、打开、手动登录、身份核对、环境基准、巡检与操作记录。Agent 通过同一台电脑的 CLI 或 MCP 查询、核对和占用店铺。商品信息仍由 ShelfHub 管理。

## 桌面版

[下载 ShelfHub Accounts 1.0.0](https://github.com/world-geniuses/dsh-plugin-shop-accounts/releases/tag/accounts-v1.0.0)。桌面版内置运行环境，管理店铺时需另行安装并启动 Ego Lite。首次使用请先备份已有 DSH 资料。

- Windows x64 使用 Setup.exe，按照向导安装并打开 ShelfHub Accounts。
- Apple 芯片 Mac 使用 arm64.dmg，Intel Mac 使用 x64.dmg。打开磁盘镜像，将 ShelfHub Accounts 拖进“应用程序”再运行。
- Windows 包没有发布者数字签名。Mac 包仅做本地临时签名，未经 Apple 公证。系统可能提示来源未验证，请核对下载来源和 SHA256SUMS.txt。
- 启动应用即可绑定店铺。点击“本机已连接”可以打开扩展目录、生成配对码或撤销已有扩展连接。仅在需要 Ego Lite 工具栏入口时加载扩展。
- 关闭窗口后服务驻留在菜单栏或托盘，可在菜单中打开窗口、设置登录自启或退出。若另一个命令行服务已启动，桌面版连接该服务，退出桌面版不会终止外部进程。
- 账号和基准仍保存到本机的 DSH 数据目录。只在人工确认绑定后才会接入旧账号。请避免与未升级的 DSH 同时操作同一家店。

## 源码版首次启动

1. 安装 Node.js 22.19 或更高版本，建议使用 Node.js 24。先启动 Ego Lite。每个店铺各准备一份非默认用户配置。扩展只需装在日常管理用的配置里。
2. 把完整压缩包解压到一个固定目录。Mac 打开 `bin/start.command`，Windows 打开 `bin/start.cmd`，保持终端窗口运行。如果脚本没有执行权限，在解压目录运行 `node bin/shelfhub-accounts.mjs serve`。重复打开启动脚本可取得新配对码。
3. 在 Ego Lite 地址栏输入 `chrome://extensions`，打开开发者模式，点“加载已解压的扩展程序”，选择解压目录里的 `extension` 文件夹。若当前构建或管理员策略未开放此入口，可以直接使用 CLI。
4. 点击工具栏的 ShelfHub Accounts 图标，粘贴终端显示的完整配对码。配对码 5 分钟有效，只能使用一次。服务已运行时也可以在第二个终端执行 `node bin/shelfhub-accounts.mjs pair`。
5. 点“绑定店铺”，选择平台、账号类型和专用配置，名称逐字填写后台显示的名称。已有旧记录时，在原行点“绑定”。旧记录接入后采用手动登录，原 DSH 登录巡检开关关闭，新巡检默认关闭。
6. 点“管理 → 手动登录”，在 Ego Lite 完成登录。回到管理页点“核对”。名称不符、登录失效、需要验证、多个候选名称或无法读取时，Agent 取不到占用凭证。
7. 点“管理 → 检测环境”。确认浏览器、系统、时区、语言、屏幕分辨率和缩放后，10 分钟内点“设为基准”。之后若环境改变，Agent 需等人工核实。基准可选，未设置时仅验证身份与绑定。

默认服务地址为 `127.0.0.1:17831`。换端口可使用 `serve --port 17832`，扩展需重新配对。终端按 Ctrl+C 停止服务。扩展连接有效期为 30 天。执行 `node bin/shelfhub-accounts.mjs revoke` 可撤销所有配对。请勿把配对码或 Agent 占用凭证发给他人。

## 账号隔离和环境检查

- 当前使用 DSH 原平台定义，包含拼多多、淘宝、天猫、京东、抖音和 1688。可用的商家与买家类型以绑定页为准。所有站点的页面识别仍需在真实后台验收。
- 一个账号独占一个配置。绑定同时核对配置 ID 和名称。删除、改名、配置列表读取失败时停止。换配置需人工核对，不自动挑选其他配置。
- 不修改浏览器指纹、代理或系统设置。浏览器配置能分开登录资料，同机的设备特征与网络出口仍可能相同。环境变化是需要核实的信号，不能用来认定登录身份。
- 公网 IP 查询默认关闭。手动勾选后会在该配置的新页面访问 `https://api.ipify.org?format=json`。对方会看到这次请求的公网 IP。IP 基准保存在本地。定时巡检不会主动查询公网 IP。若已保存 IP 基准，Agent 占用时需要用户同意本次查询后显式传入 `ip=true`。
- 巡检设置为 0 表示关闭。启用后可选 15 至 1440 分钟。服务运行期间每 30 秒检查到期任务，跳过已占用账号。遇到人工验证会交还页面并关闭该账号巡检，处理后可在管理页重新启用。
- 打开和登录会把页面交给人。核对只读新开窗口，读取成功后另起一轮收尾。识别失败不尝试提交或代替人处理登录。界面状态为上次核对结果。

## 命令行

在安装目录中运行。下文的 ID 和版本号可从 `list` 获取。

```sh
node bin/shelfhub-accounts.mjs --help
node bin/shelfhub-accounts.mjs profiles
node bin/shelfhub-accounts.mjs list
node bin/shelfhub-accounts.mjs add --platform pdd --name "示例店铺全名" --profile-id "Profile 2"
node bin/shelfhub-accounts.mjs login ID
node bin/shelfhub-accounts.mjs check ID
node bin/shelfhub-accounts.mjs inspect ID
node bin/shelfhub-accounts.mjs baseline ID --version 检测结果中的版本号
node bin/shelfhub-accounts.mjs update ID --interval 60 --version 当前版本号
node bin/shelfhub-accounts.mjs history
```

修改时必须提供最新版本号，避免覆盖他人的修改。暂停与恢复使用 `pause ID --version 版本号` 和 `resume ID --version 版本号`。暂停保留登录资料及专用配置。

## 外部 Agent 接入

只用管理页和 CLI 时不需要安装 npm 依赖。使用 MCP 前在安装目录执行一次以下命令。

```sh
npm ci --prefix integrations/mcp --ignore-scripts --no-audit --no-fund
```

在 Agent 的本机 stdio MCP 配置中加入以下内容，将路径替换为这台电脑上的实际绝对路径。若图形客户端找不到 Node.js，请将 command 替换为 Node.js 可执行文件的绝对路径。所有客户端需要指向同一数据目录。

```json
{
  "mcpServers": {
    "shelfhub-accounts": {
      "command": "node",
      "args": ["/安装目录/bin/shelfhub-accounts.mjs", "mcp"]
    }
  }
}
```

| 工具 | 使用方式 |
| --- | --- |
| `shop_list` | 取账号 ID、平台、配置、上次核对和任务状态 |
| `shop_open`、`shop_login` | 用指定 ID 打开后台或登录入口，交给人 |
| `shop_check`、`shop_inspect` | 核对店名或读取真实环境差异 |
| `shop_acquire` | 传入 ID 和可选的 minutes。核对通过后取得专用 profileId、token 和 expires |
| `shop_renew`、`shop_release` | 使用原 ID 和 token 续期或释放 |

执行上架时先按用户指定的平台和完整店名匹配账号，必须唯一。用 `shop_acquire` 取得占用后，使用返回的 profileId 在 Ego Lite 创建业务窗口，再次核对后台店名。只执行用户授权的操作，任务结束或失败都要释放占用。默认 15 分钟，可设 1 至 60 分钟。续期失败或已过期就停止操作。CLI 的 renew 和 release 从标准输入接受凭证或 acquire 输出，避免把凭证放入命令行参数。

这套工具管理账户和登录环境。商品选择、SKU、价格、发布前复核与提交继续由上架技能负责。占用只对遵守本协议的本机进程有效，无法阻止手动点击、未升级的 DSH 或其他计算机进入同一平台账号。

## 数据与升级

默认沿用 DSH 的数据目录，通常为 `~/.dsh/shop-accounts`，支持 `DSH_HOME`、`shop-accounts.dir` 和 `DSH_SHOP_ACCOUNTS_DIR`。首次仅试用时，可在所有相关终端设置相同的 `DSH_SHOP_ACCOUNTS_DIR` 指向空目录。服务启动不会自动绑定或批量迁移旧账号。

- `accounts.json` 保存店铺和专用配置关联、核对时间、环境与基准。旧版账号字段保留。新服务不收集密码、Cookie 或验证码。
- `.shelfhub/coordination.sqlite` 保存任务占用、配对凭证摘要、巡检排期以及最近 2000 条简要事件。管理页展示最近 80 条。
- `.shelfhub/service.json` 是运行中的本机连接凭据。不要上传或分享数据目录，也不要把它放在多机共享盘。所有人应使用自己的系统账户。
- 换版本前先停止服务并备份原数据。保留原数据目录，替换程序文件，重启后在扩展管理页重新加载。老 DSH 若要与服务并行操作，应升级为同一套修改后的插件代码。

## 开发验证

从源码目录运行 `npm run check` 检查语法，安装上面的 MCP 依赖后运行 `npm run test:accounts`。专项测试使用临时数据目录、模拟浏览器和独立 MCP 客户端，不会登录真实店铺。


## 从源码构建桌面版

在仓库根目录使用 Node.js 24 和 npm。先运行 `npm ci --prefix desktop --ignore-scripts`。用 `npm --prefix desktop test` 启动隔离自检，自检不会访问真实店铺。构建产物位于 `desktop/dist`。构建时会根据锁文件下载 Electron 和打包工具。

```sh
npm --prefix desktop run build -- --win nsis --x64 --publish never
npm --prefix desktop run build -- --mac dmg --arm64 --publish never
npm --prefix desktop run build -- --mac dmg --x64 --publish never
```

Windows 安装测试见 `.github/workflows/accounts-desktop.yml`，脚本仅用于可丢弃的 Windows 测试机。在 Mac 上运行 `bash desktop/check-dmg.sh 镜像路径 arm64`，Intel 镜像请把最后一个参数换成 `x86_64`。
