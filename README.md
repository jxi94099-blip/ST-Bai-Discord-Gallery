# 柏宝绘 · Discord 图库投递

在 SillyTavern 的魔法棒菜单打开「柏宝绘 · 图库投递」，从已保存的柏宝绘图片里挑选，上传到你配置的 Discord 帖子回复区。可以手动选择帖子或按图库角色分发，并选择把图片合并到同一条评论，或逐张回复。

## 安装

本扩展包含酒馆界面和上传服务端。

### Windows 一键安装服务端

1. 界面扩展从酒馆「扩展 → 安装扩展」安装，地址是 [项目仓库](https://github.com/jxi94099-blip/ST-Bai-Discord-Gallery)。已安装的用户可以在酒馆更新扩展。
2. 下载并解压 [1.3.0 完整安装包](https://github.com/jxi94099-blip/ST-Bai-Discord-Gallery/blob/main/downloads/st-bai-discord-gallery-1.3.0.zip?raw=true)，在运行酒馆的电脑上双击 `Install-Server.cmd`。如果提示选择目录，粘贴包含 `server.js` 的酒馆根目录。
3. 看到安装成功后，重启酒馆，再从魔法棒菜单打开「柏宝绘 · 图库投递」。

安装器也随 GitHub 扩展一同安装。可在已安装的扩展文件夹直接双击 `Install-Server.cmd`，它会自动定位酒馆根目录。安装器复制服务端程序并开启 `enableServerPlugins`。如果要修改现有 `config.yaml`，它会先备份该文件。原有的帖子、发送记录和 Webhook 配置保存在 `plugins/bai-discord/data`，升级后可以继续使用。

### 手动安装

以下路径以 SillyTavern 安装目录为起点。也可以运行 `node install-server.cjs "酒馆根目录"` 安装服务端，界面仍可在酒馆中安装。

| 安装包内目录 | 复制后的目录 |
| --- | --- |
| `client/bai-discord` | `public/scripts/extensions/third-party/bai-discord` |
| `server/bai-discord` | `plugins/bai-discord` |

若只给一个酒馆账号安装界面，可以把第一项放到 `data/<账号目录>/extensions/bai-discord`。使用自定义数据目录时，按实际目录替换 `data`。同一个账号只安装一份界面。

在酒馆根目录的 `config.yaml` 中找到 `enableServerPlugins`，改为 `enableServerPlugins: true`，保存后重启酒馆。浏览器刷新后，在魔法棒菜单打开「柏宝绘 · 图库投递」。如从旧版升级，保留 `plugins/bai-discord/data`。

需要有文件管理权限的自托管酒馆。客户端使用酒馆自带图片接口列出 `柏宝绘_` 图库目录，服务端从当前账号的图片目录读取选中的附件。已保存的楼层图进入柏宝绘图库后也会出现在这里。

## 第一次发送

1. 在 Discord 打开**帖子所在的论坛频道**，进入「编辑频道 → 整合 → Webhook」，新建后复制 Webhook URL。创建需要「管理 Webhook」权限，可以由服务器管理员提供。
2. 打开具体帖子，使用「复制链接」拿到帖子链接。
3. 酒馆里点「添加帖子」，填显示名称、链接和 Webhook 地址。同一论坛频道里的其他帖子可以从下拉菜单复用这个 Webhook。跨频道时按频道配置。
4. 在图库里选择图片，点击「核对并上传」。确认窗口会列出目标帖子和张数。多选时可以切换「评论发送方式」。上传后可以点「查看」打开 Discord 的实际回复。

默认「逐张发送」，按选图顺序每张发一条评论。「合并发送」会尽量把同一帖子里的图片放进一条评论，并保留帖子内的选图顺序。每条最多 10 张，超过附件数量或体积限制时会自动拆分。发完会显示实际发送的图片数和评论数。

如果希望按角色分发，保存帖子时选一个「自动分发角色」。每个角色可绑定一个帖子。选择多名角色的图片后，把目标切换到「按角色分发」，确认窗口会列出每个帖子收到的张数。手动选择目标帖子时，可以发送任意角色的图片。

## 上传结果和凭据

- 上传确认页默认勾选「移除生图参数」。它会清理 PNG、JPEG、WebP 和 GIF 附件中的常见提示词、工作流、EXIF、XMP 等元数据，保留压缩图像数据、色彩配置和显示所需的旋转方向。酒馆原图不会被改写。取消勾选可发送原文件。
- 写进像素的隐写元数据和已经画进图里的文字仍会保留。若附件结构无法安全处理，插件会停止发送这张图并提示原因。升级时请同时替换界面扩展和服务端插件，保留 `plugins/bai-discord/data`。
- 同一图片内容发往同一个帖子时，插件会显示先前的消息链接。失败的图片留在已选列表，可修正问题后重试。若发送结果未确认，先打开帖子核对，再用对应记录的「核对后重试」。
- 支持 PNG、JPEG、WebP 和 GIF。插件限制单图 20 MiB，目标频道还可能有自己的附件限制。Discord 收到的是图片附件。Webhook 上传成功后，消息显示为 Webhook 的身份。
- Webhook URL 的凭据保存在酒馆服务端的 `plugins/bai-discord/data`，按酒馆账号分开存储。界面只显示 Webhook 名称和频道编号尾数。移除引用它的最后一个帖子时，插件会删除该账号保存的凭据。请把插件数据目录当作包含密码的目录保存。
- 保存帖子时会验证 Webhook 是否有效及是否与帖子属于同一个 Discord 服务器。Discord 会在第一次实际发送时检查帖子是否属于该频道。已归档的帖子可能因收到回复而重新打开，锁定的帖子会由 Discord 拒绝。

[Discord Webhook 文档](https://docs.discord.com/developers/resources/webhook#execute-webhook) · [SillyTavern 服务端插件文档](https://docs.sillytavern.app/for-contributors/server-plugins/)
