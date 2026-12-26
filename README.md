![MorphoGem](https://raw.githubusercontent.com/MorphoDiana/MorphoGem/dev/docs/images/morphogem-banner.jpg)

# MorphoGem · 蝶双星

**从一张立绘出发，制作可动的 2.5D 皮套，或能逐件修改的 3D 角色与道具。**

[下载 Windows 版](https://github.com/MorphoDiana/MorphoGem/releases) · [中文教程](https://github.com/MorphoDiana/MorphoGem/blob/dev/docs/TUTORIAL.zh-CN.md) · [English guide](https://github.com/MorphoDiana/MorphoGem/blob/dev/docs/TUTORIAL.en.md) · [开发源码](https://github.com/MorphoDiana/MorphoGem/tree/dev)

MorphoGem 把原画、拆件、视图和成品放在一张节点图里。你可以先让 AI 主控列出制作计划，确认后再开工，也可以在画布上只重做某件配饰，保留其余部件。

| 想做的作品 | 在工作台中可以做什么 |
| --- | --- |
| 3D 角色或道具 | 从多视图建立白模，在 Blender 中完成 UV、上色和材质，检查部件拼装，导出 FBX、GLB 或 Blend。可选用 Tripo 生成网格。 |
| 2.5D 皮套 | 检查分层、转头、眨眼和口型，使用摄像头或鼠标驱动预览，导出分层 PSD。导出 VTube Studio 模型还需兼容的 PSD2Live。 |
| 同一角色的两种版本 | 用「一图双出」模板共享立绘，分别制作 3D 和 2.5D 资产。用 `.mgem` 交换工程，用 `.mgmod` 分享模板与拆件规则。 |

第一次打开开发版，可以先在 **2.5D 皮套** 视口加载内置演示，试着移动鼠标。AI 生成需要配置本机 CLI 或 API 渠道，部分服务会计费。已发布安装包的功能以对应版本为准。

**MorphoGem is a bilingual, node-based studio for 3D characters, props and layered 2.5D avatars.** Start with the built-in avatar demo, or bring your own artwork and review each part as you build. The [developer guide](https://github.com/MorphoDiana/MorphoGem/blob/dev/README.md) covers local setup, dependencies and tests.

## 仓库导航

- `main` 展示项目介绍。[开发分支 `dev`](https://github.com/MorphoDiana/MorphoGem/tree/dev) 保存源码、文档和测试，开发与贡献请以此为基础。
- [`release`](https://github.com/MorphoDiana/MorphoGem/tree/release) 预留给发布版本。安装程序在 [GitHub Releases](https://github.com/MorphoDiana/MorphoGem/releases) 下载。

MorphoDiana × Gemini · [MIT 许可](https://github.com/MorphoDiana/MorphoGem/blob/dev/LICENSE) · [第三方声明](https://github.com/MorphoDiana/MorphoGem/blob/dev/THIRD_PARTY_NOTICES.md)

横幅与图标基于 **ZipZipPipe** 的 Gemini 同人插画，融入蓝色闪蝶元素。感谢 **Charakuru** 对早期工作流的启发。
