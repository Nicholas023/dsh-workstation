# 贡献指南（Contributing）

## 当前状态：不接受外部贡献

`Nicholas023/dsh-workstation` 目前**不接受外部 Pull Request**。

- 只有**白名单协作者**（仓库 Collaborator）可以提交 PR、推送分支或直接提交到 `main`。
- 非协作者发起的 PR 会被关闭，分支也不会被合并。
- **Issue 同样只对协作者开放**：仓库设置了 GitHub interaction limit（`collaborators_only`），非协作者无法新建 Issue、发表评论或提交 PR 交互。

设置 interaction limit 的原因不是排斥交流，而是：本仓库采用 AGPL-3.0 + 商业许可的双授权模式，权利链条必须干净；未经 CLA 的外部贡献会让商业许可无法成立。

## interaction limit 会过期，需要续期

GitHub 的 interaction limit **不是永久设置**，最长只能设 6 个月：

- 当前设置：`collaborators_only`，有效期 **six_months**（6 个月）。
- 本次到期时间：**2027-06-12 19:37（北京时间，UTC+8）**，对应 API 返回的 `expires_at=2027-06-12T11:37:59Z`。
- 到期后限制会**自动失效**（Issue/PR 重新对所有人开放），必须手动续期。
- 续期命令（仓库所有者执行）：

```sh
gh api -X PUT repos/Nicholas023/dsh-workstation/interaction-limits \
  -f limit=collaborators_only -f expiry=six_months
```

- 也可以在 GitHub 网页操作：仓库 **Settings → Interaction limits → Collaborators only → 6 months**。
- 建议在到期前 2 周续期，避免出现限制空窗期。
- 具体到期日期以仓库 Settings 页面显示为准；每次续期后更新本文。

## 白名单协作者

协作者由仓库所有者手动添加（Settings → Collaborators → Add people），添加即视为进入白名单，可以提交 PR。除此之外没有其他加入方式。

## 安全漏洞

**不要公开提交安全漏洞。** 请通过 GitHub 的私密渠道报告：

- 在仓库页面使用 **Security → Report a vulnerability**（GitHub Security Advisories），或
- 通过 GitHub 私信仓库所有者：<https://github.com/Nicholas023>

本仓库不公开邮箱地址。报告时请附上复现步骤、影响范围与建议修复方向；在修复发布前请不要公开细节。

## 未来开放外部贡献时

如果之后开放外部贡献，任何外部贡献者都需要先签署 **CLA（Contributor License Agreement）**，把贡献的必要版权/授权授予仓库所有者，使 AGPL-3.0 与商业许可都能覆盖该贡献。

- CLA 文本尚未建立，属于后续工作。
- 在 CLA 建好并且本文更新之前，**外部 PR 一律不合并**。
- 已签 CLA 的贡献者仍然需要被加入白名单才能提交。

## 上游代码

`packages/`、`apps/cli`、`apps/web` 及 `vendor/` 下的代码来自上游 DeepSeek Harness 与 Cordis，各自保留上游许可（见 [`LICENSES/MIT-DeepSeek-Harness.txt`](LICENSES/MIT-DeepSeek-Harness.txt) 与各目录内的 `LICENSE`）。向这些上游项目本身贡献代码，请遵循它们各自的贡献流程，而不是本仓库。

## 许可

向本仓库提交内容即表示你同意该内容按本仓库的许可安排分发（原创部分 AGPL-3.0，上游部分保持 MIT）。许可说明见 [`COMMERCIAL-LICENSING.md`](COMMERCIAL-LICENSING.md) 与 [`LICENSE`](LICENSE)。
