# 商业许可（Commercial Licensing）

本仓库 `Nicholas023/dsh-workstation` 采用 **AGPL-3.0 + 商业许可** 的双授权模式。
本文说明两套许可各自覆盖什么、什么时候需要买商业许可、以及怎么联系。

## 一句话结论

- **想开源用**：直接用，遵守 AGPL-3.0 即可，不需要付费。
- **想闭源用**：AGPL-3.0 不允许你闭源分发或闭源提供网络服务，需要购买商业许可。
- **只是自己用 / 公司内部自用但不对外提供服务**：通常 AGPL-3.0 就够了，具体边界见下文。

## 许可覆盖范围

| 范围 | 许可 | 全文 |
| --- | --- | --- |
| 本仓库原创部分：`workstation/` 工作系统、`docs/`、`scripts/`、看板 UI 与工作台 Host | **AGPL-3.0-only** | [`LICENSE`](LICENSE) |
| 上游 DeepSeek Harness 代码：`packages/`、`apps/cli`、`apps/web` 及其衍生 | **MIT**（不可撤回） | [`LICENSES/MIT-DeepSeek-Harness.txt`](LICENSES/MIT-DeepSeek-Harness.txt) |
| `vendor/` 下源码 vendor 进来的 Cordis 框架 | 各自上游许可（MIT） | `vendor/*/LICENSE` |
| 第三方 npm 依赖 | 各自上游许可 | [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md) |

本仓库**整体按 AGPL-3.0 分发**：把本仓库当作一个整体使用、修改、分发或以网络服务形式提供时，适用 AGPL-3.0。其中来自上游 DSH 的那部分代码，其 MIT 授权继续有效——MIT 许可不可撤回，任何人仍然可以单独按 MIT 使用那部分上游代码。本仓库的 AGPL-3.0 声明**不改变、也不削弱**上游 MIT 的权利。

## AGPL-3.0 到底要求什么

AGPL-3.0 是 GPL-3.0 加上第 13 条「远程网络交互」条款。用最直白的话说：

1. **允许商用**。AGPL-3.0 从不禁止你把软件用于商业目的、卖给客户、放在公司内部生产环境里跑。
2. **分发要开源**。你把修改后的版本分发给别人（卖拷贝、随硬件交付、打包进产品），必须以 AGPL-3.0 提供完整对应源码。
3. **提供网络服务也要开源**。你修改后把它部署成对外可访问的网络服务（SaaS、Web 应用、API 服务），必须向该服务的用户提供获取对应源码的方式。
4. **衍生作品同样适用**。基于本仓库代码做的修改、扩展、二次开发，整体按 AGPL-3.0 分发。
5. **保留声明**。不得删除版权声明与许可声明，包括上游 DeepSeek Harness 的 MIT 声明。

如果你只是**自己用**、或**在公司内部部署但不向公司以外的人提供网络服务**，通常不触发 AGPL 的开源义务（第 2 条只约束分发，第 13 条只约束对外提供网络交互）。这类内部使用不需要商业许可。边界情形请自行评估或咨询律师，本文不构成法律意见。

## 什么时候需要商业许可

出现下列任一情形时，AGPL-3.0 的义务无法接受，需要购买商业许可：

- 把本仓库（或其修改版）**闭源**集成进自己的产品或服务；
- 以闭源形式**对外提供**基于本仓库的 SaaS / Web 服务；
- 把本仓库代码用于**不能开源**的商业交付、外包交付或硬件产品；
- 需要**免除 AGPL-3.0 第 5、13 条等开源义务**，或需要一份书面的商业授权凭证。

商业许可授予的是**免除 AGPL-3.0 开源义务**的权利，具体范围（是否可再分发、是否含支持、期限）在授权协议中逐条约定。商业许可**不改变**上游 DeepSeek Harness 的 MIT 部分——那部分本来就可以自由商用，无需为本仓库付费。

## 怎么联系

商业许可洽谈通过 GitHub 联系仓库所有者：

- GitHub 主页（私信 / 开 Issue）：<https://github.com/Nicholas023>

本仓库不公开邮箱地址，也不在仓库内提供其他联系方式。请在消息中说明：使用场景、是否闭源分发、是否需要再分发权、大致规模。

## 外部贡献

本仓库**默认不接受外部 Pull Request**，只接受白名单协作者的提交，Issue 也同样只对协作者开放（通过 GitHub interaction limit 限制）。原因见 [`CONTRIBUTING.md`](CONTRIBUTING.md)：在双授权模式下，任何外部贡献都必须先明确版权归属，否则商业许可无法给出干净的权利链条。

未来若开放外部贡献，贡献者需要先签署 CLA（Contributor License Agreement），把贡献的版权或必要授权授予仓库所有者。CLA 文本尚未建立，属于后续工作。

## 免责

本文是对许可安排的中文说明，**不构成法律意见**，也不能替代 AGPL-3.0 或商业许可协议的正式文本。两者冲突时，以 [`LICENSE`](LICENSE) 中的 AGPL-3.0 全文和正式签署的商业许可协议为准。

---

## English summary

`Nicholas023/dsh-workstation` is dual-licensed: **AGPL-3.0-only** for the work created in this repository, with a **commercial license** available for closed-source use.

- Free for open-source use under AGPL-3.0, including commercial use, as long as you comply with AGPL-3.0 (provide corresponding source when you distribute the software or offer it as a network service).
- A commercial license removes the AGPL-3.0 obligations (notably sections 5 and 13) for closed-source distribution or closed-source network services.
- Code inherited from DeepSeek Harness remains **MIT** and is not affected by this repository's AGPL-3.0 licensing: see [`LICENSES/MIT-DeepSeek-Harness.txt`](LICENSES/MIT-DeepSeek-Harness.txt).
- Commercial licensing inquiries: <https://github.com/Nicholas023> (GitHub direct message or issue). No email address is published.
- External pull requests are not accepted by default; only allow-listed collaborators may contribute. See [`CONTRIBUTING.md`](CONTRIBUTING.md).

This summary is informational only and is not legal advice.
