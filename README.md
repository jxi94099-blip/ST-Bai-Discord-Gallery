# 柏宝绘 · Discord 图库投递

从已保存的柏宝绘图库选择图片，发送到指定 Discord 论坛帖子的回复区。可以手动选择帖子，也可以按角色自动分发。

## 安装扩展

1. 在 SillyTavern 打开「扩展 → 安装扩展」，粘贴项目地址。已安装的用户在扩展列表点更新并刷新页面。
2. 点输入框旁的魔法棒，打开「柏宝绘 · 图库投递」。

```text
https://github.com/jxi94099-blip/ST-Bai-Discord-Gallery
```

2.0 版装一个扩展就能用。本地酒馆和云酒馆的安装步骤相同。云酒馆需要开放「安装扩展」，并允许当前浏览器连接 Discord。图库中显示已经保存到柏宝绘目录的图片。

## 第一次发送

1. 在 Discord 进入帖子所在的论坛频道，打开「编辑频道 → 整合 → Webhook」。新建后复制 Webhook URL。创建需要「管理 Webhook」权限，也可以请管理员提供。
2. 打开具体帖子，对帖子点「复制链接」。
3. 在图库投递中点「添加帖子」，粘贴帖子链接和 Webhook URL。同一论坛频道的其他帖子可以复用该 Webhook。
4. 选择图片，点「核对并上传」。上传后点「查看」可打开相应的 Discord 回复。Discord 会显示为 Webhook 的身份。

## 评论方式

- **逐张发送**按选图顺序排队，每张图发一条评论。
- **合并发送**把发往同一个帖子的图片放在一起。每条评论最多 10 张，超过张数或单条附件总大小时会拆分并依次发送。
- 在添加帖子时选「自动分发角色」，可为每个角色绑定一个帖子。批量发送时把目标切到「按角色分发」，确认画面会列出各个帖子将收到的张数。

## 图片和设置

- 「移除生图参数」默认开启。支持 PNG、JPEG、WebP 和 GIF，清理附件里常见的提示词、工作流、EXIF、XMP 等元数据，保留原始压缩图像数据、色彩配置和显示方向。酒馆的原图不受影响。写进像素的隐写参数和图上的文字仍会保留。
- 插件每张图限 20 MiB。Discord 频道可能有更低的附件限制。已发过的图片会显示此前的回复链接，失败的图片会留在选择列表。结果未确认时先到帖子核对，再用「核对后重试」。
- 新设置按酒馆账号保存在当前浏览器。请在信任的酒馆地址填写 Webhook，换浏览器或清理站点数据后需重新添加帖子。已有 1.x 服务端并保存过目标帖子的用户可以继续沿用这些设置。

[2.0.0 下载包](https://github.com/jxi94099-blip/ST-Bai-Discord-Gallery/blob/main/downloads/st-bai-discord-gallery-2.0.0.zip?raw=true) · [Discord Webhook 文档](https://docs.discord.com/developers/resources/webhook#execute-webhook) · [SillyTavern 扩展文档](https://docs.sillytavern.app/for-contributors/writing-extensions/)
