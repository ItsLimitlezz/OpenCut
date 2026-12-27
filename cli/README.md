# `occ` CLI

`occ` 无需打开应用即可读写本地工程库（`--data-dir` 可指定库路径），也可以通过 `occ remote`
操作另一台机器上的服务。完整命令列表见 `occ --help`。

## 构建

`npm run build:cli` 在 `cli-dist/` 中生成以下入口文件（另有服务使用的两个 worker）：

- `occ.mjs`：入口，包含 `occ remote` 所需的全部代码，只依赖 Node 内置模块。
- `occ-library.mjs`：`occ backup`、`occ user` 和 `occ where`。依赖很少，启动快，因为服务器更新时会在停机期间运行它们。
- `occ-local.mjs`：其余命令，由 `occ.mjs` 按需加载，需要完整安装（`node_modules`、`public` 等）。

只使用 `occ remote` 的机器装好 Node 24 后，复制 `occ.mjs` 这一个文件即可。因此 `cli/main.ts` 和
`cli/commands/remote.ts` 引用的模块（包括动态 `import()`）不得依赖 npm 包，`cli/bundle.verify.ts` 会检查这一点。
每个文件各有一份 `cli/errors.ts`，跨文件判断错误类型时要看 `name`，不能用 `instanceof`。

## 服务与密钥：`occ serve`、`occ key`

```sh
occ serve --port 5199 --socket /run/occ/occ.sock
occ status
occ logs --lines 50 --level error
occ key create laptop --scopes read,edit --expires-in 30d > laptop.token
occ key list
occ key revoke <id>
```

- `occ serve` 只监听本机回环地址；加上 `--socket <path>` 后同时监听 Unix socket，供 SSH 端口转发使用。
- `occ serve --web-origin https://edit.example.org` 另外在本机 5200 端口（`--web-port`）为有账号的用户提供网页编辑器，
  由前面的反向代理负责 TLS 并保留 Host；`--web-dir` 指定构建好的编辑器目录，默认 `dist`。
- `occ user add <login>` 为网页编辑器添加账号并输出一次性邀请链接；第一个账号需要 `--admin`。`occ user grant <login> <project>
  --role owner|editor|viewer` 授予工程权限，收回权限（`revoke`）、停用账号和注销会话立即生效。账号只能在服务器的终端中管理，
  完整步骤见 [docker/WEB.md](../docker/WEB.md)。
- `occ status` 查询本机服务是否就绪、磁盘剩余空间和未完成的任务；未就绪时退出码为 1，没有响应时为 6。
- `occ logs` 读取资料库中的服务日志，服务停止后也可用；日志中不含密钥。
- `occ key create` 的 stdout 只有 token，且只显示这一次；其余信息写到 stderr。`--scopes all` 表示除 `operate` 外的全部权限，
  `--project <project>` 把密钥限制在一个工程内。
- `occ key revoke` 立即生效，无需重启服务。

## 备份与恢复：`occ backup`、`occ media relink`

```sh
occ backup create --to /backup
occ backup list --from /backup
occ backup verify --from /backup
occ backup restore --from /backup --replace
occ media relink /footage --apply
occ backup prune --from /backup --keep 14
```

- `create` 可在服务运行时执行；`restore` 前必须停止服务。原有内容移到 `replaced-<时间>` 目录，不会删除。
- 恢复中断后工程库无法打开，再次运行 `occ backup restore` 即可完成。
- 原位导入的素材默认不在备份中（`--with-originals` 可一并保存）。素材换了位置或文件名时，用
  `occ media relink` 按大小和校验和找回；不加 `--apply` 只显示结果。
- 恢复后密钥默认全部吊销（`--keep-keys` 保留），未完成的任务不会再次发送付费请求。
  详见 [docker/HEADLESS.md](../docker/HEADLESS.md#backup-and-restore)。

## 远程操作：`occ remote`

```sh
export OCC_URL=http://127.0.0.1:15199
export OCC_TOKEN_FILE=~/laptop.token
occ remote ops
occ remote read_timeline --project <id>
occ remote render_frames --project <id> --out ./frames
occ remote upload clip.mp4 --project <id>
occ remote wait <job id> --project <id>
occ remote download <artifact id> --project <id> --out ./
```

- 任意操作：`occ remote <operation> --args '<json>'`，参数也可以写成 `@file` 或 `-`（stdin）。
- 连接：`--url` / `OCC_URL`，`--token-file` / `OCC_TOKEN_FILE`。未指定 URL 时连接本机服务。
- `--timeout <秒>` 限制整条命令的时间；默认没有总时限。
- URL 必须是 `https://`，或指向回环地址的 `http://`（例如 SSH 隧道）。
- 结果始终以 JSON 写到 stdout；进度和错误写到 stderr，加 `--json` 时每行一个 JSON 对象。

远程连接的完整步骤见 [docker/REMOTE.md](../docker/REMOTE.md)。

## 退出码

| 退出码 | 含义 |
| --- | --- |
| 0 | 完成 |
| 1 | 其他失败 |
| 2 | 命令或参数错误 |
| 3 | 工程已被修改、正忙，或当前状态不允许此操作 |
| 4 | 密钥缺失、无效或权限不足 |
| 5 | 任务失败或已取消 |
| 6 | 没有收到服务的有效响应，或已达到 `--timeout` 的时限 |

所有命令在使用 `--json` 时，错误都以 `{"error":{"code","message"}}` 的形式写到 stderr。

## MCP 客户端接入：`occ mcp`

MCP 客户端只支持 stdio 启动命令时，用 `occ mcp` 作为桥接：

```json
{
  "mcpServers": {
    "openchatcut": {
      "command": "occ",
      "args": ["mcp"]
    }
  }
}
```

`occ mcp` 通过 stdio 收发 JSON-RPC，把请求转发到本机 HTTP MCP 端点
`http://127.0.0.1:5199/api/external-mcp/mcp`（并自动带上当前 profile 的 MCP token）。

- 端点已启动时：直接桥接。
- 端点不可达时：自动尝试启动 CTD Edit Studio——已安装的桌面端（macOS/Windows/Linux）、
  源码目录中已构建的开发态 electron，或 Vite dev server；等待就绪后继续。
- stdout 只输出协议 JSON，日志与错误全部走 stderr；stdin 关闭时释放远端 MCP 会话。

常用参数与环境变量：

| 选项 | 环境变量 | 说明 |
| --- | --- | --- |
| `--url <url>` | `OPENCHATCUT_MCP_URL` | 指定 MCP 端点；只写 origin 会自动补 `/api/external-mcp/mcp` |
| `--launch <command>` | `OPENCHATCUT_MCP_LAUNCH` | 自定义启动命令（shell 字符串），优先级高于自动探测 |
| `--timeout <ms>` | `OPENCHATCUT_MCP_LAUNCH_TIMEOUT` | 等待端点就绪的超时，默认 60000ms |
| `--no-launch` | `OPENCHATCUT_MCP_NO_LAUNCH=1` | 禁止自动拉起；不可达时直接报错 |
| `--token <token>` | `OPENCHATCUT_MCP_TOKEN` | 覆盖 MCP bearer token |

注意：`occ mcp` 的 token 解析与 `occ` 其他命令一致（当前 profile 的
`~/.openchatcut/mcp-token`，或 `OPENCHATCUT_MCP_TOKEN`）。如果启动的应用使用另一个
HOME / dev profile，请让两边使用相同的环境，或直接用 `--url` + `--token` 指向已运行实例。
