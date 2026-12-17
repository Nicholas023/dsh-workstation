/**
 * Same-origin HTTP surface for the Part 3.5 research project migration.
 * Kept in its own router so the existing /workstation/api/research routes
 * stay untouched. Wire this router BEFORE the generic research router:
 * the generic prefix also matches /workstation/api/research/part35/*.
 *
 * GET responses are the raw payload; POST responses are {ok:true,result}.
 * Mutations require an explicit same-origin Origin header and every body
 * is checked against a strict field whitelist (unknown_field -> 400).
 *
 * @module dsh-workstation/host/research-part35-http
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ResearchPart35Error, type ResearchPart35Service } from './research-part35-service.ts'

const PREFIX = '/workstation/api/research/part35'

const PROJECT_FIELDS = [
  'id', 'name', 'sourceRoot', 'managedDir', 'owner', 'privacy', 'createdAt', 'importedAt', 'stage', 'question',
  'hypothesis', 'restorePoint', 'planPath', 'planSha256', 'methodVersion', 'dataManifestPath', 'dataManifestSha256',
  'model', 'revision', 'weightsSha256', 'dtype', 'attention', 'tokenizerSha256', 'software', 'device', 'simulated',
  'interpreterPath', 'stageTable', 'notes',
] as const

function json(res: ServerResponse, status: number, value: unknown): void {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(value))
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buffer.length
    if (size > 128_000) throw new ResearchPart35Error('request_too_large', 'request body exceeds 128 kB', 413)
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text.length === 0) return {}
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new ResearchPart35Error('invalid_json', 'request body must be valid JSON', 400) }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ResearchPart35Error('invalid_body', 'request body must be a JSON object', 400)
  }
  return value as Record<string, unknown>
}

function onlyKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(body).filter(key => !allowed.includes(key))
  if (unknown.length > 0) throw new ResearchPart35Error('unknown_field', `unsupported field(s): ${unknown.join(', ')}`, 400)
}

function stringField(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.trim().length === 0) throw new ResearchPart35Error('bad_request', `${key} must be a non-empty string`, 400)
  return value.trim()
}

function optionalStringField(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim().length === 0) throw new ResearchPart35Error('bad_request', `${key} must be a non-empty string`, 400)
  return value.trim()
}

/** Mutations require an explicit same-origin browser Origin; GET polling does not. */
function explicitSameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  const host = req.headers.host
  if (origin === undefined || host === undefined) return false
  try { return new URL(origin).host === host } catch { return false }
}

function sendError(res: ServerResponse, error: unknown): void {
  if (error instanceof ResearchPart35Error) {
    json(res, error.httpStatus, { ok: false, error: { code: error.code, message: error.message } })
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  json(res, 500, { ok: false, error: { code: 'research_part35_internal', message } })
}

/**
 * Handle one Part 3.5 research request. Returns true when the path belongs to
 * this API (including its error responses), false for every other path.
 */
export async function routeResearchPart35(
  req: IncomingMessage, res: ServerResponse, url: URL, service: ResearchPart35Service,
): Promise<boolean> {
  const path = url.pathname.replace(/\/+$/, '')
  const method = req.method ?? 'GET'
  if (path !== PREFIX && !path.startsWith(PREFIX + '/')) return false
  try {
    if (method !== 'GET' && !explicitSameOrigin(req)) {
      json(res, 403, { ok: false, error: { code: 'forbidden', message: 'explicit same-origin Origin header required for research mutations' } })
      return true
    }
    if (method === 'GET' && path === PREFIX + '/board') {
      json(res, 200, service.board())
      return true
    }
    if (method === 'GET' && path.startsWith(PREFIX + '/batch/')) {
      const id = decodeURIComponent(path.slice((PREFIX + '/batch/').length))
      const detail = service.detail(id)
      if (detail === undefined) {
        json(res, 404, { ok: false, error: { code: 'not_found', message: 'Part 3.5 batch not found: ' + id } })
        return true
      }
      json(res, 200, detail)
      return true
    }
    if (method === 'POST' && path === PREFIX + '/projects') {
      const body = await readBody(req)
      onlyKeys(body, PROJECT_FIELDS)
      json(res, 200, { ok: true, result: service.registerProject(body as never) })
      return true
    }
    if (method === 'POST' && path === PREFIX + '/import') {
      const body = await readBody(req)
      onlyKeys(body, ['projectId', 'planPath', 'frozenPath', 'manifestPath', 'runDir', 'reportPath', 'title', 'schemeSha256'])
      const projectId = stringField(body, 'projectId')
      const planPath = stringField(body, 'planPath')
      const frozenPath = stringField(body, 'frozenPath')
      const manifestPath = stringField(body, 'manifestPath')
      const runDir = stringField(body, 'runDir')
      const reportPath = optionalStringField(body, 'reportPath')
      const title = optionalStringField(body, 'title')
      const schemeSha256 = optionalStringField(body, 'schemeSha256')
      json(res, 200, {
        ok: true,
        result: service.importBatch({
          projectId, planPath, frozenPath, manifestPath, runDir,
          ...(reportPath === undefined ? {} : { reportPath }),
          ...(title === undefined ? {} : { title }),
          ...(schemeSha256 === undefined ? {} : { schemeSha256 }),
        }),
      })
      return true
    }
    if (method === 'POST' && path === PREFIX + '/authorize') {
      const body = await readBody(req)
      onlyKeys(body, ['batchId', 'action', 'resources'])
      json(res, 200, { ok: true, result: service.authorize(body as never) })
      return true
    }
    if (method === 'POST' && path === PREFIX + '/start') {
      const body = await readBody(req)
      onlyKeys(body, ['batchId', 'action'])
      json(res, 200, { ok: true, result: service.start(body as { batchId: string; action: 'test' }) })
      return true
    }
    if (method === 'POST' && path === PREFIX + '/recover') {
      onlyKeys(await readBody(req), [])
      await service.recover()
      json(res, 200, { ok: true, result: service.board() })
      return true
    }
    if (method === 'POST' && path === PREFIX + '/tick') {
      onlyKeys(await readBody(req), [])
      json(res, 200, { ok: true, result: service.tick() })
      return true
    }
    if (method === 'POST' && path === PREFIX + '/cpu-check') {
      const body = await readBody(req)
      onlyKeys(body, ['batchId'])
      json(res, 200, { ok: true, result: await service.cpuCheck(stringField(body, 'batchId')) })
      return true
    }
    if (method === 'POST' && path === PREFIX + '/report') {
      const body = await readBody(req)
      onlyKeys(body, ['batchId', 'kind'])
      const kind = body['kind'] === undefined ? 'batch' : body['kind']
      if (kind !== 'batch' && kind !== 'anomaly') throw new ResearchPart35Error('bad_request', 'kind must be batch or anomaly', 400)
      json(res, 200, { ok: true, result: await service.report(stringField(body, 'batchId'), kind) })
      return true
    }
    if (method === 'POST' && path === PREFIX + '/archive') {
      const body = await readBody(req)
      onlyKeys(body, ['batchId'])
      json(res, 200, { ok: true, result: await service.archive(stringField(body, 'batchId')) })
      return true
    }
    json(res, 404, { ok: false, error: { code: 'not_found', message: `no part35 research route for ${method} ${path}` } })
    return true
  } catch (error) {
    sendError(res, error)
    return true
  }
}
