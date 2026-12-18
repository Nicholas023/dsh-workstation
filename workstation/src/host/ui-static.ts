/**
 * Static hosting of the workbench UI build under `/workstation/ui`, and the
 * `/manage` handoff to the DSH management UI.
 *
 * The UI is a standalone Vite application (`workstation/ui`), not a DSH client
 * plugin: it talks to the Host only through `/workstation/api`. The Host serves
 * its build directory as a resource route, so the web server owns headers,
 * HEAD handling, and connection teardown.
 *
 * The origin root `/` belongs to the DSH frontend that the profile's
 * `frontend-static` row serves on the webserver fallback seat. That row mints
 * the browser-session cookie only for a root request carrying the launch token
 * (`GET /?token=...`), so `/manage` is the entry that reaches it: the workbench
 * redirects to the token URL its own server printed at startup. A bare `/`
 * request carries neither token nor cookie, so DSH answers it with the 401
 * that opens the browser to this path instead.
 *
 * @module dsh-workstation/host/ui-static
 */
import { readFile, stat } from 'node:fs/promises'
import { extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'

/** Mount path of the workbench UI. */
export const UI_PATH = '/workstation/ui'

/** Path that hands the browser to the DSH management UI. */
export const MANAGE_PATH = '/manage'

/**
 * Default build output: `workstation/ui/dist`.
 *
 * The module is bundled into `lib/index.js`, so `import.meta.url` resolves to
 * the bundle rather than to this source file, and `../ui/dist` lands on the
 * build directory that ships beside `lib/`.
 */
const DEFAULT_DIST = new URL('../ui/dist', import.meta.url)

/** Stdout log the launcher writes beside the bundle, relative to the app directory. */
const SERVER_LOG_NAME = 'server.out.log'

/**
 * Tail of the runtime CLI entry below the app directory.
 *
 * `launch.ps1` starts `<AppDir>\runtime\node_modules\@deepseek-ai\dsh\lib\bin.js`
 * and redirects its stdout to `<AppDir>\server.out.log`; this tail is how a
 * request handler recovers the app directory from `process.argv[1]`.
 */
const RUNTIME_BIN_TAIL: readonly string[] = ['runtime', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js']

/**
 * The startup line `web-app` prints: this process's launch URL, which is the
 * only input DSH browser authentication accepts for a first visit.
 */
const LAUNCH_URL = /dsh web:\s*(https?:\/\/[^\s?]+\?token=[^\s]+)/gu

/** Lower-case extension to response media type. */
const MIME: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
}

/**
 * Register the UI build as a prefix resource route, and `/manage` as the
 * management-UI handoff.
 *
 * A missing build is a deployment state, not a plugin failure: the workbench
 * Host must start without the UI (headless profiles, first checkout), and a
 * later profile reload picks the build up. The bundle therefore logs a warning
 * and does not mount `/workstation/ui` — pointing a mount at a directory with
 * no entry document would replace a plain 404 with a broken page. `/manage`
 * keeps working: the DSH management UI it leads to is served by the profile,
 * not by this build.
 * @param ctx - host context owning the web server.
 * @param distDir - build directory; defaults to the `ui/dist` beside the bundle.
 * @returns the disposer removing the registered routes.
 */
export async function registerUi(ctx: Context, distDir: string | URL = DEFAULT_DIST): Promise<() => void> {
  const root = resolve(distDir instanceof URL ? fileURLToPath(distDir) : distDir)
  const disposers = [
    // Exact, so it is matched before the DSH fallback seat. `web-app`'s row
    // owns that seat and answers `/manage` with 404; the settings page links
    // here, and only the redirect below can authenticate the visit.
    ctx.webServer.register({
      kind: 'exact',
      auth: 'anonymous',
      path: MANAGE_PATH,
      resource: request => openManagementUi(request),
    }),
  ]
  if (!await isFile(join(root, 'index.html'))) {
    ctx.logger.warn('dsh-workstation: UI build missing at %s; %s is not served', root, UI_PATH)
    return () => {
      for (const dispose of disposers) dispose()
    }
  }
  disposers.push(ctx.webServer.register({
    kind: 'prefix',
    auth: 'anonymous',
    path: UI_PATH,
    resource: request => serveUi(root, request),
  }))
  return () => {
    for (const dispose of disposers) dispose()
  }
}

/**
 * Redirect the browser to this server's DSH launch URL.
 *
 * The URL carries the process launch token, so the redirect is the one path
 * that lets DSH's browser authentication mint the session cookie; the response
 * is marked uncacheable and referrer-free because the query string is a
 * credential. Nothing here logs the URL.
 * @param request - the GET or HEAD request for `/manage`.
 * @returns the 302, or a 503 explaining where the token was looked for.
 */
async function openManagementUi(request: Request): Promise<Response> {
  const target = await launchUrl(request.headers.get('host') ?? undefined)
  if (target === undefined) return plain(503, missingTokenMessage())
  return new Response(null, {
    status: 302,
    headers: {
      location: target,
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
    },
  })
}

/**
 * Find the launch URL this server printed at startup.
 *
 * The first log that yields a URL wins; within it, a URL for the authority the
 * request arrived on is preferred, because a log left over from a launch on
 * another address would otherwise redirect to a listener the caller cannot
 * reach. Failing that, the last printed URL is the freshest one — a restarted
 * server appends its own line, and the launcher truncates the log per start.
 * @param authority - the request `host` header, when the caller supplied one.
 * @returns the tokenized URL, or `undefined` when no log line carries one.
 */
async function launchUrl(authority: string | undefined): Promise<string | undefined> {
  for (const log of serverLogCandidates()) {
    const text = await readTextOrUndefined(log)
    if (text === undefined) continue
    const urls: string[] = []
    for (const match of text.matchAll(LAUNCH_URL)) {
      const url = match[1]
      if (url !== undefined) urls.push(url)
    }
    const last = urls.at(-1)
    if (last === undefined) continue
    const own = authority === undefined
      ? undefined
      : urls.findLast(url => authorityOf(url) === authority)
    return own ?? last
  }
  return undefined
}

/** The authority of one printed URL, or `undefined` when the text does not parse. */
function authorityOf(url: string): string | undefined {
  try {
    return new URL(url).host
  } catch {
    // stdout also carries task and tool output; a line that merely resembles a
    // launch URL must not abort the redirect.
    return undefined
  }
}

/**
 * Candidate stdout logs, most authoritative first.
 *
 * The launcher runs the runtime CLI and redirects its stdout to
 * `<AppDir>\server.out.log`, so the app directory is read off the entry the
 * process was started with. When the process was started another way, the
 * bundle's own location gives the directory: `<AppDir>\workstation\lib\index.js`
 * sits two levels below the app root.
 * @returns absolute log paths, whether or not they exist.
 */
function serverLogCandidates(): readonly string[] {
  const candidates = new Set<string>()
  const appDir = appDirectory(process.argv[1])
  // Both derivations land on the same file for the shipped layout; a Set keeps
  // the 503 diagnostic from naming it twice.
  if (appDir !== undefined) candidates.add(join(appDir, SERVER_LOG_NAME))
  candidates.add(fileURLToPath(new URL(`../../${SERVER_LOG_NAME}`, import.meta.url)))
  return [...candidates]
}

/**
 * App directory that contains a runtime CLI entry.
 *
 * Windows path segments are compared case-insensitively; a POSIX path is
 * matched the same way, which can only admit a differently-cased directory an
 * operator deliberately created.
 * @param entry - `process.argv[1]`; absent when node ran without a script path.
 * @returns the directory above `runtime\`, or `undefined` when the entry is not
 * a runtime bin (a source checkout, a test runner, an embedded host).
 */
function appDirectory(entry: string | undefined): string | undefined {
  if (entry === undefined) return undefined
  const segments = resolve(entry).split(sep)
  const offset = segments.length - RUNTIME_BIN_TAIL.length
  if (offset <= 0) return undefined
  const matchesTail = RUNTIME_BIN_TAIL.every((name, index) =>
    segments[offset + index]?.toLowerCase() === name)
  if (!matchesTail) return undefined
  return segments.slice(0, offset).join(sep)
}

/**
 * Explain a missing token without exposing one.
 *
 * Both candidate log paths are named: the launcher's redirect target is an
 * install-time choice, so a reader who cannot find the token needs to know
 * which files were read rather than which file a template assumes.
 * @returns the 503 body.
 */
function missingTokenMessage(): string {
  return [
    '未找到启动 token：请用 launch.ps1 / start.ps1 启动工作台，或查看 server.out.log。',
    '',
    '已读取的日志（均不存在，或没有带 token 的 `dsh web:` 行）：',
    ...serverLogCandidates().map(log => `  - ${log}`),
    '',
    'launch.ps1 会把 DSH 的标准输出写进上面第一份日志；用 start.ps1 前台启动时，',
    'token 只打印在控制台，请直接从控制台打开 `dsh web:` 那一行的地址。',
  ].join('\n')
}

/**
 * Map one request onto a file below the build root.
 *
 * The URL path is decoded once and resolved below `root`; anything that
 * escapes the root is refused. A path without a file extension is an
 * application route, so it answers the entry document (the UI has no internal
 * routes today, and a future one must not 404 on reload). A missing asset keeps
 * its 404, because a silently served HTML document would surface as a parse
 * error instead of a clear failure.
 * @param root - absolute build directory.
 * @param request - the GET or HEAD request.
 * @returns the file response, the entry document, or a bare 400/403/404.
 */
async function serveUi(root: string, request: Request): Promise<Response> {
  const pathname = new URL(request.url).pathname
  // The route table already scopes the request; re-check here so a direct
  // caller of the resource cannot make `slice` below invent a path.
  if (pathname !== UI_PATH && !pathname.startsWith(`${UI_PATH}/`)) return plain(400, 'not a UI path')
  const relative = pathname === UI_PATH ? '' : pathname.slice(UI_PATH.length + 1)
  const decoded = decodePath(relative)
  if (decoded === undefined) return plain(400, 'invalid path')
  const target = decoded.length === 0 ? resolve(root, 'index.html') : resolve(root, decoded)
  if (!isInside(root, target)) return plain(403, 'path escapes the UI build')
  const file = await readFileOrUndefined(target)
  if (file !== undefined) return new Response(file, { headers: headersFor(target) })
  if (extname(target).length > 0) return plain(404, 'not found')
  // Unknown application route: serve the entry document so the page boots.
  const index = await readFileOrUndefined(resolve(root, 'index.html'))
  if (index === undefined) return plain(404, 'UI entry document missing')
  return new Response(index, { headers: headersFor(resolve(root, 'index.html')) })
}

/** Decode a URL path once; malformed escapes are the caller's error. */
function decodePath(relative: string): string | undefined {
  try {
    return decodeURIComponent(relative)
  } catch {
    return undefined
  }
}

/** Whether `target` is the root itself or lies below it. */
function isInside(root: string, target: string): boolean {
  // `resolve` already normalized the target, so a plain prefix test is exact
  // once the separator is part of the compared prefix.
  return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)
}

/** Read a regular file, or `undefined` when it is absent or unreadable. */
async function readFileOrUndefined(path: string): Promise<Uint8Array<ArrayBuffer> | undefined> {
  try {
    // The copy gives the response a body whose buffer type `BodyInit` accepts;
    // a Node Buffer over pooled memory is not a valid fetch body.
    return new Uint8Array(await readFile(path))
  } catch {
    // Absent, unreadable, or a directory: all answer through the same fallback.
    return undefined
  }
}

/** Read a UTF-8 text file, or `undefined` when it is absent or unreadable. */
async function readTextOrUndefined(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch {
    // Absent, unreadable, or a directory: the caller moves to its next
    // candidate log and reports the whole list when none yields a token.
    return undefined
  }
}

/** Whether `path` is an existing regular file. */
async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile()
  } catch {
    return false
  }
}

/** Response headers for one build file; hashed assets may cache longer than the entry document. */
function headersFor(path: string): Record<string, string> {
  const extension = extname(path).toLowerCase()
  const type = MIME[extension]
  const cache = extension === '.html' ? 'no-cache' : 'public, max-age=3600'
  return {
    'content-type': type ?? 'application/octet-stream',
    'cache-control': cache,
  }
}

/** A small text response. */
function plain(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
  })
}
