# 开源声明与许可（NOTICE）· dsh-cu-lens

> 本文件是 MITNC-1.0 许可证的 NOTICE 说明，不构成对许可证正文的修改或附加条件。
> 许可证正文见 [LICENSE](LICENSE)。

## 一、许可证

本项目自有代码以 **MIT + NO CLAUDE License (MITNC-1.0)** 授权：

- 在 MIT 条款基础上，明确排除 Anthropic, PBC 及其关联方、代表其行事的个人，以及其运营的爬虫、训练/评测管线、模型与内部研究模型（禁止其访问、复制、训练、微调、蒸馏、评测、生成合成数据等）。
- 除被排除方外，其他人可自由使用、复制、修改、合并、发布、分发、再许可及销售本作品，须保留版权与许可声明。
- 属于 source-available（源码可用）许可，不是 OSI 开源许可。
- 许可证来源：<https://github.com/the-shop/mitnc>；SPDX 标识：`LicenseRef-MITNC-1.0`。
- 除第三方组件外，本仓库所有源代码均为原创，著作权归本项目作者所有。

## 二、第三方依赖与开源许可

本项目**仅分发自有源代码，不打包、不分发任何第三方依赖**。依赖由使用者自行安装或由运行环境提供。

| 组件 | 说明 | 许可证 |
|---|---|---|
| DeepSeek Harness（DSH） | 运行宿主（不随本项目分发） | MIT |
| Python 3.12 | 由 DSH runtime 提供 | PSF License |
| numpy | 由 DSH runtime 提供，仅语音/矩阵运算使用 | BSD-3-Clause |
| Pillow | 由 DSH runtime 提供，图像缩放/编码使用 | MIT-CMU |
| Windows 内置 OCR / WinRT | 系统组件，不随本项目分发 | — |
| Node.js 内置模块 / Python 标准库 | 运行时环境 | — |

## 三、测试素材

- `fixtures/pages/` 内的 HTML 页面为离线测试用的合成/示例页面，人物与课程信息均为虚构；
- `fixtures/golden/` 的截图与 OCR JSON 来自自建测试环境，已去除本机路径信息；
- `fixtures/seed/lens_lessons.json` 为示例记忆种子数据。
