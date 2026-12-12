/**
 * dsh-workstation 示例插件（M6 插件生态验证用）。
 *
 * 它只做一件事：注册一个 `demo_echo` 工具，把参数 `text` 原样返回。插件装上
 * 之后工具会出现在全局 registry 里，但仍然进不了 main / worker / reviewer
 * 任何一个角色会话——要进入某个角色，必须由用户在工作台设置里把
 * `demo_echo` 写进该角色的 `extraTools` 授权列表。这就是 M6 要验证的行为：
 * 装插件不等于授权。
 *
 * 依赖只有 Cordis 注入的 `ctx`：不依赖 zod，也不 import 任何 DSH 包，
 * 参数与返回值都用普通 JSON Schema 声明。
 */

// 等 tools 服务挂好再 apply，否则 apply 时 ctx.tools 还不存在。
export const inject = ['tools']

/**
 * 工具的返回值声明。
 *
 * `ctx.tools.register()` 要求每个工具声明 `output`：`schema` 是返回值的 JSON
 * Schema，`render` 把已接受的返回值转成模型可见的内容块。只写
 * `name/description/parameters/execute` 会在注册时直接抛 TypeError。
 */
const ECHO_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      echo: { type: 'string' },
    },
    required: ['ok', 'echo'],
    additionalProperties: false,
  },
  /**
   * 把返回值渲染成一段 JSON 文本。
   * @param {unknown} _args 已接受的调用参数；渲染不需要它。
   * @param {{ ok: boolean, echo: string }} value 工具的返回值。
   * @returns {Array<{ type: 'text', text: string }>} 模型可见的内容块。
   */
  render(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value) }]
  },
}

/**
 * 插件的挂载入口，Cordis 加载 bundle 层时调用一次。
 *
 * 这里显式声明 `inject = ['tools']`，所以 `ctx.tools` 一定已就绪。
 * @param {import('@deepseek-ai/cordis').Context} ctx 插件上下文；所有注册随它销毁。
 */
export function apply(ctx) {
  // 工具注册是副作用，disposer 交给 ctx.effect 托管：插件卸载时 demo_echo
  // 从全局 registry 一起消失，不会留下半挂载的工具。
  ctx.effect(() => ctx.tools.register({
    name: 'demo_echo',
    description: '示例插件：原样返回 text',
    parameters: {
      type: 'object',
      properties: { text: { type: 'string' } },
      required: ['text'],
      additionalProperties: false,
    },
    output: ECHO_OUTPUT,
    /**
     * 原样回显参数。
     * @param {{ text: string }} args 模型给出的参数。
     * @returns {Promise<{ ok: boolean, echo: string }>} 固定成功的回显。
     */
    async execute(args) {
      return { ok: true, echo: args.text }
    },
  }))

  // 第二个 effect 演示清理钩子：挂载时打印一行，卸载时再打印一行。
  //
  // 这里故意用 console.log 而不是 ctx.logger：CLI 启动的工作台进程只在
  // 启动诊断里收集 warn/error，logger.info 不会打到终端，而示例需要让人
  // 肉眼确认“插件到底装上没有”。真正的第三方插件应该用 ctx.logger。
  ctx.effect(() => {
    console.log('[dsh-workstation-demo-plugin] demo_echo 已注册（等用户在设置里授权）')
    return () => {
      console.log('[dsh-workstation-demo-plugin] demo_echo 已注销')
    }
  })
}
