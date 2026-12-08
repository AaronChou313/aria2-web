# AriaDeck

一个简洁、自托管的 **aria2 下载控制台**。在浏览器里添加 HTTP / FTP / 磁力 / 种子任务，查看实时速度、进度与队列，管理暂停、继续、重试和下载记录。

![AriaDeck 控制台](docs/ariadeck.png)

- 无需数据库，无需构建步骤，零 npm 依赖（只用 Node 内置模块）
- 由 Node 服务托管 aria2 子进程；aria2 RPC 只监听 `127.0.0.1`，不会直接暴露到局域网
- 适配局域网和 Tailscale / EasyTier 等组网，手机浏览器也能直接用
- 响应式界面、深色 / 浅色主题、完成通知、搜索和筛选
- 任务会话持久化：服务重启后会继续未完成的下载
- 可选 HTTP Basic 密码保护

## 环境要求

- macOS / Linux / Windows（Node 可用的平台）
- Node.js **20.12+**（推荐 22/24）
- [aria2](https://aria2.github.io/) 1.36+，已加入 `PATH`

```bash
node --version
aria2c --version
```

## 启动

```bash
cd /Users/aaron/Projects/aria2-web
npm start
```

启动后终端会打印访问地址，例如：

```
本地访问   http://127.0.0.1:6800
局域网访问 http://100.66.1.2:6800
局域网访问 http://192.168.31.160:6800
```

用手机或另一台电脑打开局域网 / Tailscale 地址即可。默认端口是 `6800`；如果被占用会自动顺延。

### 当前功能

- **添加任务**：HTTP / HTTPS / FTP / SFTP 链接（支持多行批量）、磁力链接、`.torrent` 文件拖拽上传
- **任务控制**：暂停、继续、移除、失败重试、清除记录
- **筛选与搜索**：全部 / 下载中 / 排队中 / 已暂停 / 已完成 / 失败
- **详情抽屉**：文件列表、来源 URI、保存路径、分片信息、错误信息
- **全局控制**：全部暂停 / 继续、清除已完成记录、磁盘剩余空间
- **设置**：默认下载目录、并发任务数、全局上下行限速、默认分片连接数、做种时间
- **体验**：深浅色主题、实时吞吐图、完成桌面通知、键盘快捷键（`N` 新建、`/` 搜索、`Esc` 关闭）

> “移除任务”和“清除记录”都**不会删除磁盘上已下载的文件**，只操作 aria2 队列 / 历史记录。

> 浏览器系统通知需要安全上下文（`localhost` 或 HTTPS）。通过局域网 / Tailscale 的 HTTP 地址访问时，系统通知可能不可用，但页面内的完成提示始终有效。

## 可选密码保护

默认没有密码，适合可信局域网或 Tailscale 私有网络。若通过公网访问，建议开启：

```bash
WEB_PASSWORD='your-strong-password' npm start
```

或者复制 `.env.example` 为 `.env`，设置 `WEB_PASSWORD` 后正常 `npm start`。浏览器会弹出 HTTP Basic 登录框，用户名任意，密码为设置值。

## 配置

所有配置都可以通过环境变量或 `.env` 文件设置：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `HOST` | `0.0.0.0` | Web 监听地址；改成 `127.0.0.1` 可只允许本机访问 |
| `PORT` | `6800` | Web 端口；被占用时自动尝试下一个 |
| `WEB_PASSWORD` | 空 | 设置后启用 HTTP Basic 认证 |
| `DOWNLOAD_DIR` | `~/Downloads/AriaDeck` | 首次启动的默认下载目录 |
| `DATA_DIR` | `./data` | 会话、设置、aria2 日志目录 |
| `ARIA2_BIN` | `aria2c` | aria2c 可执行文件路径 |

设置页面修改的目录、并发、限速等会写入 `data/settings.json`，重启后继续生效。

## 数据与持久化

```
data/
├── aria2.session    # aria2 的未完成任务会话（自动恢复）
├── settings.json    # 控制台设置
└── aria2.log        # aria2 日志，排查问题时看这里
```

- 服务正常退出（`Ctrl+C` / `SIGTERM`）时会保存会话；aria2 通过 `--stop-with-process` 跟随服务退出。
- 已完成 / 失败任务的历史记录由 aria2 内存维护，**不会跨重启保留**；磁盘上的文件不受影响。
- 下载中的任务会通过 `aria2.session` 在重启后继续。

## 安全说明

- aria2 的 JSON-RPC 端口由服务随机选择，只绑定 `127.0.0.1`，并使用每次启动随机生成的 `rpc-secret`。
- 浏览器只访问 Node 服务，不直接接触 aria2 RPC。
- 默认无认证；**不要在没有密码的情况下直接暴露到公网**。推荐使用 Tailscale 等私有组网，或设置 `WEB_PASSWORD`。
- 非 GET 请求会检查 `Origin`，拒绝跨站写入。
- 下载目录、文件名、限速和设置项都有服务端校验；不支持的 URI 协议（如 `file://`）会被拒绝。

## 开机自启（可选，macOS）

一条命令安装为 macOS 登录服务（LaunchAgent），登录后自动运行，异常退出会自动拉起：

```bash
cd /Users/aaron/Projects/aria2-web
npm run service:install
```

日志在 `data/server.log`。停止并移除：

```bash
npm run service:uninstall
```

> 安装脚本会自动停止同名的旧服务再重新加载，不会影响 `data/` 里的下载会话与设置。

## 开发

```bash
npm run dev   # node --watch server.mjs
```

项目结构：

```
server.mjs          # HTTP 服务、aria2 托管、RPC 代理、API
public/index.html   # 控制台页面
public/styles.css   # 设计系统与响应式样式
public/app.js       # 前端状态、轮询与交互
public/theme.js     # 首屏主题恢复
data/               # 运行时数据（被 .gitignore 忽略）
```

## API 摘要

服务端接口与浏览器 UI 使用同一套 API，便于脚本化：

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/meta` | 版本、设置、磁盘空间、访问地址 |
| GET | `/api/tasks` | 活动 / 等待 / 停止任务 + 全局速度 |
| POST | `/api/tasks` | 添加链接：`{"urls":["..."],"dir":"...","options":{...}}` |
| POST | `/api/torrents` | 上传 `.torrent`（multipart：`file`、`dir`） |
| GET | `/api/tasks/:gid` | 任务详情（文件、来源、分片） |
| POST | `/api/tasks/:gid/{pause,resume,remove,forget,retry}` | 单任务操作 |
| POST | `/api/global/{pause,resume,purge}` | 全局暂停 / 继续 / 清空记录 |
| POST | `/api/settings` | 修改全局设置（JSON） |
| GET | `/api/health` | 健康检查 |

示例：

```bash
curl -X POST http://127.0.0.1:6800/api/tasks \
  -H 'content-type: application/json' \
  -d '{"urls":["https://example.com/file.zip"],"options":{"maxDownloadLimit":"5M"}}'
```
