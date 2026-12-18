/**
 * HTTP-layer tests for routeResearch (the research mode's same-origin API).
 *
 * The tests use either a small in-process fake service or the real
 * ResearchService with a temporary dataDir and an offline-sim fixture built by
 * research-sim/bootstrap.py. Only an ephemeral 127.0.0.1 HTTP listener is
 * started to feed real Node IncomingMessage/ServerResponse objects into the
 * router; no Cordis host, public port, model, GPU or real research script is
 * involved. No test reaches a successful start, so no simulator child is
 * spawned.
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync,
} from 'node:fs'
import { createServer, request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { routeResearch } from '../src/host/research-http.ts'
import { ResearchService } from '../src/host/research-service.ts'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const BOOTSTRAP = resolve(TEST_DIR, '..', 'research-sim', 'bootstrap.py')
const PREFIX = '/workstation/api/research'
const PLAN_FILE = 'plan-Qwen3-0.6B-Base-explore.json'
const DTYPE = 'bf16'
const TAG = 'v1'

const tempRoots: string[] = []
const liveServices = new Set<ResearchService>()
const liveHarnesses = new Set<HttpHarness>()

interface HttpHarness {
  readonly host: string
  readonly base: string
  close(): Promise<void>
}

interface HttpResult {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly text: string
  /** Parsed JSON (all route responses are JSON objects). */
  readonly body: any
}

interface RequestOptions {
  /** Omit to send no Origin header. */
  readonly origin?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: unknown
}

interface Fixture {
  readonly root: string
  readonly dataDir: string
  readonly projectRoot: string
}

/** Wrap routeResearch in a tiny loopback-only Node HTTP server. */
async function startHarness(research: ResearchService): Promise<HttpHarness> {
  const server = createServer((req, res) => {
    void (async () => {
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const handled = await routeResearch(req, res, url, research)
        if (!handled) {
          res.statusCode = 404
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ ok: false, error: { code: 'not_found', message: 'not a research route' } }))
        }
      } catch (error) {
        if (!res.headersSent) {
          res.statusCode = 500
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.end(JSON.stringify({ ok: false, error: { code: 'test_server_error', message: error instanceof Error ? error.message : String(error) } }))
        } else {
          res.destroy()
        }
      }
    })()
  })
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen)
      resolveListen()
    })
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new Error('test HTTP server did not expose an IPv4 loopback port')
  }
  const host = `127.0.0.1:${address.port}`
  let closed = false
  const harness: HttpHarness = {
    host,
    base: `http://${host}`,
    async close() {
      if (closed) return
      closed = true
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close(error => {
          if (error !== undefined && error !== null) rejectClose(error)
          else resolveClose()
        })
        server.closeAllConnections()
      })
    },
  }
  liveHarnesses.add(harness)
  return harness
}

/** Send one request with an optional explicit Origin, Host and JSON body. */
function request(harness: HttpHarness, method: string, path: string, options: RequestOptions = {}): Promise<HttpResult> {
  const url = new URL(path, harness.base)
  return new Promise<HttpResult>((resolveResult, rejectResult) => {
    const headers: Record<string, string> = { connection: 'close', ...options.headers }
    if (options.origin !== undefined) headers['origin'] = options.origin
    if (options.body !== undefined) headers['content-type'] = 'application/json'
    const req = httpRequest(url, { method, headers, agent: false }, res => {
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => { chunks.push(Buffer.from(chunk)) })
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let body: any
        try { body = text.length > 0 ? JSON.parse(text) : undefined } catch { body = text }
        resolveResult({ status: res.statusCode ?? 0, headers: res.headers, text, body })
      })
      res.on('error', rejectResult)
    })
    req.on('error', rejectResult)
    if (options.body === undefined) req.end()
    else req.end(JSON.stringify(options.body) ?? '')
  })
}

let pythonCache: string | undefined

/** Resolve the host's real Python without relying on a pipe (sandbox-safe). */
function systemPython(): string {
  if (pythonCache !== undefined) return pythonCache
  const configured = process.env['DSH_TEST_PYTHON']
  if (configured !== undefined && configured.trim() !== '' && existsSync(configured)) {
    pythonCache = configured
    return configured
  }
  const probeDir = mkdtempSync(join(tmpdir(), 'ws-research-http-python-'))
  tempRoots.push(probeDir)
  const outFile = join(probeDir, 'stdout.txt')
  const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python']
  for (const candidate of candidates) {
    const fd = openSync(outFile, 'w')
    try {
      const result = spawnSync(candidate, ['-c', 'import sys; print(sys.executable)'], {
        stdio: ['ignore', fd, fd], timeout: 15_000, windowsHide: true,
      })
      if (result.status === 0) {
        const printed = readFileSync(outFile, 'utf8').trim().split(/\r?\n/).at(-1) ?? ''
        if (printed !== '' && existsSync(printed)) pythonCache = printed
      }
    } catch {
      // try the next candidate
    } finally {
      try { closeSync(fd) } catch { /* ignore */ }
    }
    if (pythonCache !== undefined) return pythonCache
  }
  throw new Error('no usable system Python interpreter found for the offline simulator')
}

/** Fresh temp dataDir plus an offline-sim bootstrap project (never real research data). */
function fixture(): Fixture {
  const root = mkdtempSync(join(tmpdir(), 'ws-research-http-'))
  tempRoots.push(root)
  const dataDir = join(root, 'data')
  mkdirSync(dataDir, { recursive: true })
  const projectRoot = join(root, 'project')
  if (!existsSync(BOOTSTRAP)) throw new Error(`research simulator bootstrap is missing: ${BOOTSTRAP}`)
  execFileSync(systemPython(), [BOOTSTRAP, projectRoot], { stdio: 'ignore', timeout: 30_000, windowsHide: true })
  return { root, dataDir, projectRoot }
}

function openService(dataDir: string): ResearchService {
  const service = new ResearchService({ dataDir, pollIntervalMs: 20 })
  liveServices.add(service)
  return service
}

/** Enable research mode, register the temp fixture, and import its plan. */
function seedBatch(service: ResearchService, fx: Fixture): { projectId: string; batchId: string } {
  service.setConfig({ enabled: true })
  const project = service.registerProject({
    name: 'KV Cache HTTP fixture', root: fx.projectRoot, simulated: true, interpreter: systemPython(),
  })
  const imported = service.importPlan({ projectId: project.id, planFile: PLAN_FILE, dtype: DTYPE, tag: TAG })
  return { projectId: project.id, batchId: imported.batch.id }
}

function filesUnder(root: string): string[] {
  if (!existsSync(root)) return []
  const out: string[] = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isDirectory()) out.push(...filesUnder(path))
    else if (entry.isFile()) out.push(path)
  }
  return out.sort()
}

/** Content snapshot of a fixture tree, used to prove a refused request wrote nothing. */
function snapshotTree(root: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const path of filesUnder(root)) {
    out[relative(root, path).split(sep).join('/')] = createHash('sha256').update(readFileSync(path)).digest('hex')
  }
  return out
}

afterEach(async () => {
  for (const harness of [...liveHarnesses]) {
    try { await harness.close() } catch { /* already closed */ }
  }
  liveHarnesses.clear()
  for (const service of [...liveServices]) {
    try { service.close() } catch { /* already closed */ }
  }
  liveServices.clear()
  for (const root of tempRoots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 100 }) } catch { /* Windows may hold a handle briefly */ }
  }
})

describe('routeResearch HTTP surface with a fake service', () => {
  it('serves GET board, config and batch detail without Origin; an unknown batch is 404', async () => {
    const board = { enabled: true, summaryEnabled: false, batches: [{ id: 'bat_1' }] }
    const config = { enabled: true, summaryEnabled: false }
    const detail = { batch: { id: 'bat_1', state: 'awaiting_authorization' }, events: [] }
    const fake = {
      board: vi.fn(() => board),
      config: vi.fn(() => config),
      detail: vi.fn((id: string) => (id === 'bat_1' ? detail : undefined)),
    }
    const harness = await startHarness(fake as unknown as ResearchService)

    let res = await request(harness, 'GET', `${PREFIX}/board`)
    expect(res.status).toBe(200)
    expect(res.headers['content-type']).toBe('application/json; charset=utf-8')
    expect(res.headers['cache-control']).toBe('no-store')
    expect(res.body).toEqual(board)
    expect(fake.board).toHaveBeenCalledTimes(1)

    res = await request(harness, 'GET', `${PREFIX}/config`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual(config)
    expect(fake.config).toHaveBeenCalledTimes(1)

    res = await request(harness, 'GET', `${PREFIX}/batch/bat_1`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual(detail)
    expect(fake.detail).toHaveBeenCalledWith('bat_1')

    res = await request(harness, 'GET', `${PREFIX}/batch/no-such-batch`)
    expect(res.status).toBe(404)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'not_found' } })
    expect(fake.detail).toHaveBeenCalledWith('no-such-batch')
  })

  it('returns false for paths outside the research prefix without writing a response', async () => {
    const fake = { board: vi.fn() }
    let ended = false
    const response = {
      statusCode: 200,
      setHeader: vi.fn(),
      end: vi.fn(() => { ended = true }),
    }
    const requestLike = { method: 'GET', headers: {} }
    const handled = await routeResearch(
      requestLike as unknown as Parameters<typeof routeResearch>[0],
      response as unknown as Parameters<typeof routeResearch>[1],
      new URL('http://127.0.0.1/workstation/api/board'),
      fake as unknown as ResearchService,
    )
    expect(handled).toBe(false)
    expect(ended).toBe(false)
    expect(response.setHeader).not.toHaveBeenCalled()
    expect(fake.board).not.toHaveBeenCalled()
  })

  it('rejects every mutation without a same-origin Origin: missing, evil.example and literal null are 403', async () => {
    const fake = {
      setConfig: vi.fn(),
      importPlan: vi.fn(),
      authorize: vi.fn(),
      start: vi.fn(),
    }
    const harness = await startHarness(fake as unknown as ResearchService)
    const mutations = [
      { method: 'PUT', path: `${PREFIX}/config`, body: { enabled: true } },
      { method: 'POST', path: `${PREFIX}/import`, body: { projectId: 'prj_1', planFile: PLAN_FILE } },
      { method: 'POST', path: `${PREFIX}/authorize`, body: { batchId: 'bat_1', action: 'pilot', resources: ['offline-sim'] } },
      { method: 'POST', path: `${PREFIX}/start`, body: { batchId: 'bat_1', action: 'pilot' } },
    ] as const
    for (const originHeader of [undefined, 'http://evil.example', 'null'] as const) {
      for (const mutation of mutations) {
        const res = await request(harness, mutation.method, mutation.path, {
          body: mutation.body,
          ...(originHeader === undefined ? {} : { origin: originHeader }),
        })
        expect(res.status, `${mutation.method} ${mutation.path} with Origin=${String(originHeader)}`).toBe(403)
        expect(res.body).toMatchObject({ ok: false, error: { code: 'forbidden' } })
      }
    }
    expect(fake.setConfig).not.toHaveBeenCalled()
    expect(fake.importPlan).not.toHaveBeenCalled()
    expect(fake.authorize).not.toHaveBeenCalled()
    expect(fake.start).not.toHaveBeenCalled()
  })

  it('accepts mutations when Origin matches Host (127.0.0.1:port) and passes only allowed fields', async () => {
    const config = { enabled: true, summaryEnabled: true }
    const imported = { created: true, batch: { id: 'bat_imported' } }
    const auth = { id: 'aut_1', action: 'pilot', resources: ['offline-sim'], grantedAt: '2026-01-01T00:00:00.000Z' }
    const attempt = {
      id: 'att_1', action: 'pilot', attemptNo: 1, status: 'running',
      startedAt: '2026-01-01T00:00:00.000Z', evidencePaths: [],
    }
    const fake = {
      setConfig: vi.fn((_body: Record<string, unknown>) => config),
      importPlan: vi.fn((_body: Record<string, unknown>) => imported),
      authorize: vi.fn((_body: Record<string, unknown>) => auth),
      start: vi.fn((_body: Record<string, unknown>) => attempt),
    }
    const harness = await startHarness(fake as unknown as ResearchService)
    expect(harness.host).toMatch(/^127\.0\.0\.1:\d+$/)
    const sameOrigin = { origin: harness.base, headers: { host: harness.host } }

    let res = await request(harness, 'PUT', `${PREFIX}/config`, {
      ...sameOrigin,
      body: { enabled: true, summaryEnabled: true },
    })
    expect(res.status).toBe(200)
    expect(res.body).toEqual(config)
    expect(fake.setConfig).toHaveBeenCalledWith({ enabled: true, summaryEnabled: true })

    const importBody = { projectId: 'prj_1', planFile: PLAN_FILE, dtype: DTYPE, tag: TAG }
    res = await request(harness, 'POST', `${PREFIX}/import`, { ...sameOrigin, body: importBody })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, result: imported })
    expect(fake.importPlan).toHaveBeenCalledWith(importBody)
    expect(Object.keys(fake.importPlan.mock.calls[0]![0]).sort()).toEqual(['dtype', 'planFile', 'projectId', 'tag'])

    const authorizeBody = { batchId: 'bat_1', action: 'pilot', resources: ['offline-sim'] }
    res = await request(harness, 'POST', `${PREFIX}/authorize`, { ...sameOrigin, body: authorizeBody })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, result: auth })
    expect(fake.authorize).toHaveBeenCalledWith(authorizeBody)
    expect(Object.keys(fake.authorize.mock.calls[0]![0]).sort()).toEqual(['action', 'batchId', 'resources'])

    const startBody = { batchId: 'bat_1', action: 'pilot' }
    res = await request(harness, 'POST', `${PREFIX}/start`, { ...sameOrigin, body: startBody })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ ok: true, result: attempt })
    expect(fake.start).toHaveBeenCalledWith(startBody)
    expect(Object.keys(fake.start.mock.calls[0]![0]).sort()).toEqual(['action', 'batchId'])
  })

  it('rejects command/args/shell unknown fields on import, authorize and start with 400 unknown_field before any service call', async () => {
    const fake = {
      importPlan: vi.fn(),
      authorize: vi.fn(),
      start: vi.fn(),
    }
    const harness = await startHarness(fake as unknown as ResearchService)
    const endpoints: readonly { readonly path: string; readonly body: Record<string, unknown> }[] = [
      { path: `${PREFIX}/import`, body: { projectId: 'prj_1', planFile: PLAN_FILE, dtype: DTYPE, tag: TAG } },
      { path: `${PREFIX}/authorize`, body: { batchId: 'bat_1', action: 'pilot', resources: ['offline-sim'] } },
      { path: `${PREFIX}/start`, body: { batchId: 'bat_1', action: 'pilot' } },
    ]
    const unknownFields: readonly { readonly field: string; readonly value: unknown }[] = [
      { field: 'command', value: 'python -c "print(1)"' },
      { field: 'args', value: ['--cuda'] },
      { field: 'shell', value: true },
    ]
    for (const endpoint of endpoints) {
      for (const unknownField of unknownFields) {
        const res = await request(harness, 'POST', endpoint.path, {
          origin: harness.base,
          body: { ...endpoint.body, [unknownField.field]: unknownField.value },
        })
        expect(res.status, `${endpoint.path} with unknown ${unknownField.field}`).toBe(400)
        expect(res.body).toMatchObject({ ok: false, error: { code: 'unknown_field' } })
        expect(res.body.error.message).toContain(unknownField.field)
      }
    }
    expect(fake.importPlan).not.toHaveBeenCalled()
    expect(fake.authorize).not.toHaveBeenCalled()
    expect(fake.start).not.toHaveBeenCalled()
  })
})

describe('routeResearch with a real ResearchService on a temp fixture', () => {
  it('runs enable, register, import, authorize and start refusals end-to-end, rejecting foreign Origins', async () => {
    const fx = fixture()
    const service = openService(fx.dataDir)
    const harness = await startHarness(service)
    const origin = harness.base
    expect(harness.host).toMatch(/^127\.0\.0\.1:\d+$/)

    // Disabled initially; GET polling requires no Origin.
    let res = await request(harness, 'GET', `${PREFIX}/config`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ enabled: false, summaryEnabled: false })
    res = await request(harness, 'GET', `${PREFIX}/board`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ enabled: false, summaryEnabled: false, batches: [] })

    // Missing, foreign and literal-null Origins cannot enable the mode.
    for (const originHeader of [undefined, 'http://evil.example', 'null'] as const) {
      res = await request(harness, 'PUT', `${PREFIX}/config`, {
        body: { enabled: true },
        ...(originHeader === undefined ? {} : { origin: originHeader }),
      })
      expect(res.status).toBe(403)
      expect(res.body).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    }
    expect(service.config()).toEqual({ enabled: false, summaryEnabled: false })

    // Origin value matches the real Host header including its ephemeral port.
    res = await request(harness, 'PUT', `${PREFIX}/config`, {
      origin,
      headers: { host: harness.host },
      body: { enabled: true },
    })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ enabled: true, summaryEnabled: false })
    expect(service.config()).toEqual({ enabled: true, summaryEnabled: false })

    res = await request(harness, 'POST', `${PREFIX}/projects`, {
      origin,
      body: { name: 'KV Cache HTTP fixture', root: fx.projectRoot, simulated: true, interpreter: systemPython() },
    })
    expect(res.status).toBe(200)
    const projectId = res.body.result.id as string
    expect(projectId).toMatch(/^prj_/)

    res = await request(harness, 'POST', `${PREFIX}/import`, {
      origin,
      body: { projectId, planFile: PLAN_FILE, dtype: DTYPE, tag: TAG },
    })
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.result.created).toBe(true)
    const batchId = res.body.result.batch.id as string
    expect(res.body.result.batch.expectedRows).toBe(2112)
    expect(res.body.result.batch.subtasks.map((item: { name: string }) => item.name)).toEqual([
      'history', 'recall', 'layers', 'select', 'retrieval',
    ])
    // Import only records the plan: no simulator process and no result files exist yet.
    expect(filesUnder(res.body.result.batch.runDir)).toEqual([])

    res = await request(harness, 'GET', `${PREFIX}/board`)
    expect(res.status).toBe(200)
    expect(res.body.enabled).toBe(true)
    expect(res.body.batches.map((item: { id: string }) => item.id)).toEqual([batchId])
    expect(res.body.batches[0].verifiedRows).toBe(0)
    res = await request(harness, 'GET', `${PREFIX}/config`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ enabled: true, summaryEnabled: false })
    res = await request(harness, 'GET', `${PREFIX}/batch/${batchId}`)
    expect(res.status).toBe(200)
    expect(res.body.batch.id).toBe(batchId)
    expect(res.body.batch.state).toBe('awaiting_authorization')
    expect(res.body.events.some((event: { kind: string }) => event.kind === 'plan_imported')).toBe(true)
    res = await request(harness, 'GET', `${PREFIX}/batch/no-such-batch`)
    expect(res.status).toBe(404)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'not_found' } })

    // POST /authorize requires an Origin; the real same-origin call grants pilot once.
    res = await request(harness, 'POST', `${PREFIX}/authorize`, {
      body: { batchId, action: 'pilot', resources: ['offline-sim'] },
    })
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    expect(service.detail(batchId)!.batch.authorizations).toEqual([])

    res = await request(harness, 'POST', `${PREFIX}/authorize`, {
      origin,
      body: { batchId, action: 'pilot', resources: ['offline-sim'] },
    })
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.result.action).toBe('pilot')
    expect(res.body.result.resources).toEqual(['offline-sim'])
    expect(service.detail(batchId)!.batch.authorizations).toHaveLength(1)

    // POST /start without Origin is stopped by the origin gate before the service is asked.
    res = await request(harness, 'POST', `${PREFIX}/start`, { body: { batchId, action: 'pilot' } })
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'forbidden' } })
    expect(service.detail(batchId)!.batch.attempts).toEqual([])

    // Same-origin start with an action outside the pilot grant is refused by the service.
    res = await request(harness, 'POST', `${PREFIX}/start`, { origin, body: { batchId, action: 'stage1' } })
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'authorization_action_mismatch' } })
    const detail = service.detail(batchId)!
    expect(detail.batch.attempts).toEqual([])
    expect(detail.batch.state).toBe('awaiting_authorization')
    expect(detail.batch.authorizations[0]!.consumedAt).toBeUndefined()
    expect(detail.batch.blockedReason ?? '').toContain('authorization_action_mismatch')

    // A route-level unknown-field 400 leaves the ledger untouched (no event, attempt or consumption).
    const beforeUnknownField = JSON.stringify(service.detail(batchId))
    res = await request(harness, 'POST', `${PREFIX}/start`, {
      origin,
      body: { batchId, action: 'pilot', command: 'calc.exe /c whoami' },
    })
    expect(res.status).toBe(400)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'unknown_field' } })
    expect(JSON.stringify(service.detail(batchId))).toBe(beforeUnknownField)
    expect(service.detail(batchId)!.batch.attempts).toEqual([])

    // Changing only the Origin (same host, wrong port) is still forbidden and has no effect.
    res = await request(harness, 'POST', `${PREFIX}/start`, {
      origin: 'http://127.0.0.1:1',
      body: { batchId, action: 'pilot' },
    })
    expect(res.status).toBe(403)
    expect(JSON.stringify(service.detail(batchId))).toBe(beforeUnknownField)
    expect(service.detail(batchId)!.batch.authorizations[0]!.consumedAt).toBeUndefined()
  })

  it('rejects command/args/shell on import, authorize and start with 400 unknown_field and leaves the real ledger and files untouched', async () => {
    const fx = fixture()
    const service = openService(fx.dataDir)
    const { projectId, batchId } = seedBatch(service, fx)
    const authorization = service.authorize({ batchId, action: 'pilot', resources: ['offline-sim'] })
    const harness = await startHarness(service)
    const origin = harness.base

    const beforeBoard = JSON.stringify(service.board())
    const beforeDetail = JSON.stringify(service.detail(batchId))
    const beforeFiles = snapshotTree(fx.projectRoot)

    const endpoints: readonly { readonly path: string; readonly body: Record<string, unknown> }[] = [
      // A different tag would create a second batch if this import were not rejected first.
      { path: `${PREFIX}/import`, body: { projectId, planFile: PLAN_FILE, dtype: DTYPE, tag: 'v2' } },
      { path: `${PREFIX}/authorize`, body: { batchId, action: 'pilot', resources: ['offline-sim'] } },
      { path: `${PREFIX}/start`, body: { batchId, action: 'pilot' } },
    ]
    const unknownFields: readonly { readonly field: string; readonly value: unknown }[] = [
      { field: 'command', value: 'python -c "print(1)"' },
      { field: 'args', value: ['--cuda'] },
      { field: 'shell', value: true },
    ]
    for (const endpoint of endpoints) {
      for (const unknownField of unknownFields) {
        const res = await request(harness, 'POST', endpoint.path, {
          origin,
          body: { ...endpoint.body, [unknownField.field]: unknownField.value },
        })
        expect(res.status, `${endpoint.path} with unknown ${unknownField.field}`).toBe(400)
        expect(res.body).toMatchObject({ ok: false, error: { code: 'unknown_field' } })
      }
    }

    expect(JSON.stringify(service.board())).toBe(beforeBoard)
    expect(JSON.stringify(service.detail(batchId))).toBe(beforeDetail)
    expect(snapshotTree(fx.projectRoot)).toEqual(beforeFiles)
    expect(service.detail(batchId)!.batch.attempts).toEqual([])
    expect(service.detail(batchId)!.batch.authorizations.find(item => item.id === authorization.id)?.consumedAt).toBeUndefined()
  })

  it('reports board enabled=false and config enabled=false when disabled, refuses import/start and spawns no process', async () => {
    const fx = fixture()
    const service = openService(fx.dataDir)
    const { projectId, batchId } = seedBatch(service, fx)
    const authorization = service.authorize({ batchId, action: 'pilot', resources: ['offline-sim'] })
    const harness = await startHarness(service)
    const origin = harness.base

    let res = await request(harness, 'PUT', `${PREFIX}/config`, { origin, body: { enabled: false } })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ enabled: false, summaryEnabled: false })
    expect(service.config()).toEqual({ enabled: false, summaryEnabled: false })

    res = await request(harness, 'GET', `${PREFIX}/config`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ enabled: false, summaryEnabled: false })
    res = await request(harness, 'GET', `${PREFIX}/board`)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ enabled: false, summaryEnabled: false, batches: [] })

    const beforeDetail = JSON.stringify(service.detail(batchId))
    const beforeFiles = snapshotTree(fx.projectRoot)

    // A new tag would create another batch if the disabled-mode gate were missing.
    res = await request(harness, 'POST', `${PREFIX}/import`, {
      origin,
      body: { projectId, planFile: PLAN_FILE, dtype: DTYPE, tag: 'v2' },
    })
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'research_disabled' } })
    expect(JSON.stringify(service.detail(batchId))).toBe(beforeDetail)
    expect(snapshotTree(fx.projectRoot)).toEqual(beforeFiles)

    res = await request(harness, 'POST', `${PREFIX}/start`, { origin, body: { batchId, action: 'pilot' } })
    expect(res.status).toBe(403)
    expect(res.body).toMatchObject({ ok: false, error: { code: 'research_disabled' } })
    const detail = service.detail(batchId)!
    // The service inserts an attempt row before it can spawn a child, so an empty
    // attempts list plus an untouched fixture tree proves no process was started.
    expect(detail.batch.attempts).toEqual([])
    expect(detail.batch.state).toBe('awaiting_authorization')
    expect(detail.batch.authorizations.find(item => item.id === authorization.id)?.consumedAt).toBeUndefined()
    expect(detail.events.some(event => event.kind === 'start_rejected' && event.detail.includes('research_disabled'))).toBe(true)
    expect(snapshotTree(fx.projectRoot)).toEqual(beforeFiles)

    // Re-enabling shows the refused import never left a second batch behind.
    res = await request(harness, 'PUT', `${PREFIX}/config`, { origin, body: { enabled: true } })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ enabled: true, summaryEnabled: false })
    res = await request(harness, 'GET', `${PREFIX}/board`)
    expect(res.status).toBe(200)
    expect(res.body.batches.map((item: { id: string }) => item.id)).toEqual([batchId])
    expect(res.body.batches[0].attempts).toEqual([])
  })
})
