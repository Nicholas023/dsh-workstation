# dsh-workstation-demo-plugin（M6 验证用示例）

这是 **M6 插件生态**的验证用示例插件，不是工作台的一部分，也不随安装脚本交付。
它只做一件事：注册一个 `demo_echo` 工具，把参数 `text` 原样返回。

它验证的是下面这条规则：

> 第三方插件安装后**默认不进入** main / worker / reviewer 任何一个角色会话；
> 只有用户在设置里显式授权后，指定工具才进入对应角色。

## 文件

| 文件 | 作用 |
| --- | --- |
| `package.json` | 包名 `dsh-workstation-demo-plugin`、`private: true`、`type: module`、`main`/`exports` 指向 `index.js`、`dsh.bundle.patch` 指向 `cordis.patch.yml` |
| `cordis.patch.yml` | bundle 层：`- insert: - id: demo-plugin name: dsh-workstation-demo-plugin`，只插入插件自己 |
| `index.js` | `apply(ctx)` 里用 `ctx.tools.register` 注册 `demo_echo`，另一个 `ctx.effect` 负责挂载/卸载打印与清理 |

## 安装到一个 profile

插件包里没有运行时依赖，装进 profile 就是两件事：让它能被解析到，以及让
profile 把它当成 bundle 层加载。

```sh
# 1) 在 profile 目录里加依赖（link: 指向本目录的绝对路径）
dsh plugin --profile <name> add link:<绝对路径>/workstation/examples/demo-plugin

# 2) 把包名追加进 profile package.json 的 dsh.profile.bundles
```

第 2 步不能省：`dsh.bundle.patch` 只有在包的名称出现在 `dsh.profile.bundles`
里时才会被加载；只加 `dependencies` 只是一个普通依赖，插件不会挂载。

## 授权

插件挂载后 `demo_echo` 只存在于全局 registry，三个角色会话都看不到它。
要让主会话能调用，编辑工作台数据目录里的 `settings.json`：

```json
{
  "extraTools": {
    "main": ["demo_echo"],
    "worker": [],
    "reviewer": []
  }
}
```

授权在**下一次创建会话**时生效（工作台启动时创建主会话，或 `/api/chat/reset`
重建主会话）；已经在跑的会话保持原来的工具集。

## 两个实现上的坑

1. **`output` 是必填的。** 只写 `name`/`description`/`parameters`/`execute`
   会在 `ctx.tools.register()` 里抛 `TypeError`：DSH 要求每个工具声明返回值
   的 JSON Schema 与 `render`。本示例因此多了一个 `ECHO_OUTPUT`。
2. **参数不做校验。** 通过 `ctx.tools.register()` 直接注册的工具不会像
   `defineTool()` 那样校验参数；`parameters` 只是模型看到的声明。示例为了
   保持最小，`execute` 直接读 `args.text`；真正的插件应自己校验，或用
   `defineTool` 构建定义。
