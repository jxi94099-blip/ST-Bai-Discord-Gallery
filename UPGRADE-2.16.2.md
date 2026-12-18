# 图库投递 2.16.2 升级与验收

如果已经装上服务端 2.12.1，此次只需更新前端。

本版配套服务端为 **2.12.1**。通过 Git 安装的用户可在酒馆里按下方顺序点「更新」。[打开正式发布页](https://github.com/jxi94099-blip/ST-Bai-Discord-Gallery/releases/tag/v2.16.2)。

## 先装哪一个？

- **只用设置备份或浏览器直连**：装前端即可。

## 通过 Git 更新

1. 如果需要更新服务端，在 Luker 的「服务端插件」找到图库投递，点「更新」，然后重启酒馆。原生 SillyTavern 或通过终端安装的用户可[运行新版安装命令](README.md#sillytavern-服务端安装终端)。
2. 在酒馆的「扩展」列表找到「图库投递」，点「更新」。各设备刷新酒馆页面。

## 使用 ZIP 手动更新

1. 暂停自动投递，关闭旧标签页。停止酒馆，备份原扩展、原插件及其完整 `data` 目录及配置。
2. 解压[服务端安装包](https://github.com/jxi94099-blip/ST-Bai-Discord-Gallery/releases/download/v2.16.2/st-bai-discord-vps-2.12.1.zip)，把 `bai-discord` 放到酒馆根目录的 `plugins` 下。原本就是 `plugins/bai-discord` 时只覆盖程序文件，**保留 data**。原本通过 Luker Git 安装在别的目录时，找原插件的 `server/bai-discord/index.mjs`，原地更新其同级文件和相应的包版本；不要同时装第二套。确认 `enableServerPlugins: true`。Docker 需持久化插件数据目录。
3. 解压[扩展安装包](https://github.com/jxi94099-blip/ST-Bai-Discord-Gallery/releases/download/v2.16.2/st-bai-discord-gallery-2.16.2.zip)。已安装的扩展在原目录覆盖文件，确认 `manifest.json` 与 `index.js` 同级，不要再嵌套一层。首次安装可将 `ST-Bai-Discord-Gallery` 文件夹放入当前酒馆账号的 `extensions` 目录（常见为 `data/<账号>/extensions/`）。
4. 重启酒馆，刷新所有设备的页面。登录后核对 `/api/plugins/bai-discord/relay/key` 返回的 `serviceVersion` 为 `2.12.1`。如仍提示找不到服务端，核对插件加载日志和实际目录，勿重复安装。

也可以把[服务端 TGZ 安装包](https://github.com/jxi94099-blip/ST-Bai-Discord-Gallery/releases/download/v2.16.2/st-bai-discord-gallery-2.12.1.tgz)放入含 `server.js` 的酒馆根目录，在该目录执行

```sh
npx --yes --ignore-scripts --package=./st-bai-discord-gallery-2.12.1.tgz bai-discord-install .
```

这是服务端 ZIP 的替代方案，不用做两遍。安装器会启用服务端插件，若修改已有 `config.yaml` 会先备份。不会替你开启多用户模式。原来已使用 SQLite 的安装请继续用支持 `node:sqlite` 的 Node.js。持久化目录需由同一酒馆服务进程独占。

## 设置备份

在「发送到 → 设置备份」输入独立的备份密码（10–256 位）。「保存到本机」保留一份加密快照，覆盖上次快照；「导出加密文件」将当前本机设置下载为 JSON。清除本机数据会清除本机快照，不会删除已下载的文件。请把密码和备份分开保存，密码不能找回。

备份包含本机个人帖子、角色及文件夹绑定、个人 Webhook（含用于投递的凭据）和主题。使用独立随机盐、PBKDF2-SHA256（600,000 次）及 AES-256-GCM。文件不含图片、服务端管理员目标、发送网络、发送回执、待核对记录、自动发送规则、队列、删图保护和执行设备标识。**不要把文件或密码交给别人。**

导入前先另存当前配置。请只导入你自己信任的文件。暂停这台设备的自动发送，确认没有待删图任务，手动使用浏览器直连。切换发送网络本身可能转移旧队列，先核对再操作。进入「设置备份 → 导入与恢复」，填写密码并选「预览本机备份」或选择文件后点「预览导入文件」。核对替换前后数量，再点「确认替换本机设置」。预览不会写入。文件最大 1 MiB；若会改变已有队列的投递目标（含按角色分发的待发图片）、登录已切换、设置发生变化或存储不足，会阻止覆盖。恢复后核对帖子和 Webhook，再按需手动切回原网络。

## 最小验收

导出测试设置，分别验证错误密码会被拒绝、取消预览不改数据、正确密码可恢复设置，并核对帖子数量、回执和队列。无需真的往 Discord 发图。

回退时先停止测试酒馆，恢复升级前程序与相应数据备份。回退前请先导出现有重要设置，留存完整新版数据，避免丢失升级后的变更。
