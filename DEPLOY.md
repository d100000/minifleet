# 本地部署

面板入口为 [http://127.0.0.1:5830/](http://127.0.0.1:5830/)。HTML、CSS 和 JavaScript 位于 `frontend/`，由独立静态服务提供。Node.js 后端监听 `127.0.0.1:5831`，通过专用账号连接本机 MySQL。两个服务都通过当前 macOS 用户的 LaunchAgent 运行，登录后自动启动。

## 初次安装

在已安装 Node.js 22.12+、npm、Python 3.9+ 和运行中 MySQL 8.0.16+ 的 Mac 上，进入项目目录并执行：

```bash
python3 scripts/manage.py setup
```

安装器通过本机 socket 使用 MySQL 管理账号建库、建表并授权。管理员默认使用 `root`，可通过 `MACMINI_DB_ADMIN` 指定已配置凭据的管理员。应用连接数据库时使用单独的 TCP 账号，权限限于业务数据读写。重复运行安装会复用原有库、账号及密钥。

已有面板使用相同的 setup 命令升级。安装器暂停旧 API，先加密备份并恢复到隔离数据库核对，再执行可重跑的迁移。已有机器归唯一管理员，原机器编号、唯一码和租约保持关联，原 Mac 和 Claude 资料迁入各自的设备账号。管理员可在「全部设备」中交接给运营者。

## 首次登录

使用登录名 `admin` 和 `.local/admin-initial.txt` 中的临时密码登录。该文件仅当前 macOS 用户可读。设置新密码后重新登录。管理员在「人员管理」添加运营者并为每个人设置临时密码。运营者首次登录也需要改密。

登录后从「我的设备」建档，负责人默认为本人。管理员通过「全局管理 → 全部设备」查看全量或按负责人筛选。代他人建档时选择「代运营建档」。管理员忘记密码时，在运行服务的 Mac 上执行 `python3 scripts/manage.py reset-admin` 生成新的临时凭据并撤销原会话。

管理员在「模型接口」设置完整的 Chat Completions 地址、模型名及所需密钥。用合成数据测试通过后启用。在设备表单点击「粘贴并解析」，核对映射和账号目标，再填入表单并保存。未配置模型时直接手填即可。

## 日常操作

在项目目录中执行相应命令。

| 操作 | 命令 |
| --- | --- |
| 查看前后端健康状态 | `python3 scripts/manage.py status` |
| 重启前后端 | `python3 scripts/manage.py restart` |
| 停止前后端并取消登录自启 | `python3 scripts/manage.py stop` |
| 恢复服务及登录自启 | `python3 scripts/manage.py start` |

停止面板会保留数据并让现有 MySQL 服务继续运行。后端的健康检查地址为 [http://127.0.0.1:5831/api/health](http://127.0.0.1:5831/api/health)。如果状态显示未就绪，可查看 `.local/api.err.log` 和 `.local/frontend.err.log`，并确认本机 MySQL 服务正在运行。

## 凭据与备份

`.local/backend.env` 保存该安装对应的数据库名、账号、密码和凭据加密密钥。该文件只允许当前系统用户读写，并已从版本控制中排除。备份时应导出该业务库，同时将配置文件保存在受保护的位置。恢复 UU、macOS 和 Claude 加密字段需要原有密钥。

本机支持多个独立业务账号。浏览器的普通窗口通常共享会话，并行使用不同身份时请采用不同浏览器配置文件。默认服务绑定回环地址。异机使用时应由管理员设置 HTTPS 同源反向代理，将页面与 /api/ 分别转发至本机 5830 和 5831，向上游发送对应的本机 Host，并将后端 FRONTEND_ORIGIN 配为外部 HTTPS 源。MySQL 继续仅接受本机连接。迁移项目目录前请在旧目录运行 `stop`，迁移数据库及原配置后在新目录运行 `start`。

加密备份使用 `python3 scripts/manage.py backup`，写入 `.local/backups`。用 `python3 scripts/manage.py verify-backup --file <备份文件>` 在临时库验证恢复。另处保管密钥与备份以便原机器损坏后恢复。在线审计保留完整历史。用 `python3 scripts/manage.py audit-history --file <备份文件> --machine <机器内部编号>` 或 `--request <请求编号>` 检索备份中的审计事件。

## 界面资源

设备插图根据 [Apple Mac mini 官方模型](https://www.apple.com/105/media/us/mac-mini/2026/2140fd43-1461-420d-942c-6f254535a9a4/ar/mac-mini-silver.usdz) 在本地渲染。导航图标采用 Lucide，授权信息随前端资源提供。页面运行时使用本地文件。
