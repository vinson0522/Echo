# Echo

Echo 是一个**完全本地**的微信聊天记录查看、分析与导出工具，并内置 **AI 智能推荐回复**系统：它读取你的真实聊天历史，学习你的表达风格，帮你回得「像你本人」。

---

**Echo** is a fully local tool for viewing, analyzing, and exporting WeChat chat history, with a built-in **AI reply suggestion** system that learns your real conversation style.

<p align="center">
  <img src="app.jpg" alt="Echo 应用预览" width="90%">
</p>

> [!NOTE]
> 仅支持微信 **4.0 及以上**版本，确保你的微信版本符合要求
>
> Only supports WeChat **version 4.0 and above**. Please ensure your WeChat version meets the requirements.

## 主要功能

- 本地实时查看聊天记录
- **AI 智能推荐回复**（分型记忆卡 + 风格锚点 + 成效学习）
- 朋友圈图片、视频、**实况**的预览和解密
- 统计分析与群聊画像
- 年度报告与可视化概览
- 导出聊天记录为 HTML 等格式
- HTTP API 接口（供开发者集成）

## 支持平台与设备

| 平台 | 设备/架构 | 安装包 |
|------|----------|--------|
| Windows | Windows10+、x64（amd64） | `.exe` |
| macOS | Apple Silicon（M 系列，arm64） | `.dmg` |
| Linux | x64 设备（amd64） | `.AppImage`、`.tar.gz` |

## 面向开发者

```bash
# 1. 安装项目依赖
npm install

# 2. 运行应用（开发模式）
npm run dev
```

## 隐私说明

Echo 所有数据处理均在本地完成，不会上传任何聊天记录或个人信息到第三方服务器。AI 推荐回复使用你自行配置的 AI 接口。

## 开源协议与署名

Echo 基于开源项目 [WeFlow](https://github.com/hicccc77/WeFlow)（作者 hicccc77）二次开发。

本项目遵循 **CC BY-NC-SA 4.0**（知识共享 署名-非商业性使用-相同方式共享 4.0 国际许可）协议，详见 [LICENSE](LICENSE)：

- **署名**：保留原作者 WeFlow 项目署名与本协议链接。
- **非商业**：仅供个人非商业用途，不得用于商业牟利。
- **相同方式共享**：基于本项目的衍生作品须以相同协议开源。

## 致谢

- [WeFlow](https://github.com/hicccc77/WeFlow) — 本项目的上游基础
- [密语 CipherTalk](https://github.com/ILoveBingLu/miyu) — 为上游项目提供了基础框架
- [WeChat-Channels-Video-File-Decryption](https://github.com/Evil0ctal/WeChat-Channels-Video-File-Decryption) — 视频解密技术参考

<div align="center">

---

**请负责任地使用本工具，遵守相关法律法规**

**Please use this tool responsibly and comply with relevant laws and regulations**

</div>
