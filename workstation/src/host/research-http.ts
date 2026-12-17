/**
 * Same-origin HTTP surface of the research mode. Kept out of the general
 * workbench API so the mode can stay independently enabled and a disabled
 * installation exposes no mutating research endpoint.
 *
 * The HTTP layer only validates shapes and routes requests. Authorization,
 * path resolution and process control live in ResearchService.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { ResearchError, type ResearchService } from './research-service.ts'

const PREFIX = '/workstation/api/research'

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
    if (size > 128_000) throw new ResearchError('request_too_large', 'request body exceeds 128 kB', 413)
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text.length === 0) return {}
  let value: unknown
  try { value = JSON.parse(text) } catch { throw new ResearchError('invalid_json', 'request body must be valid JSON', 400) }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ResearchError('invalid_body', 'request body must be a JSON object', 400)
  }
  return value as Record<string, unknown>
}

function onlyKeys(body: Record<string, unknown>, allowed: readonly string[]): void {
  const unknown = Object.keys(body).filter(key => !allowed.includes(key))
  if (unknown.length > 0) throw new ResearchError('unknown_field', `unsupported field(s): ${unknown.join(', ')}`, 400)
}

function stringField(body: Record<string, unknown>, key: string): string {
  const value = body[key]
  if (typeof value !== 'string' || value.trim().length === 0) throw new ResearchError('bad_request', `${key} must be a non-empty string`, 400)
  return value.trim()
}

/** Mutations require an explicit same-origin browser Origin; GET polling does not. */
function explicitSameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin
  const host = req.headers.host
  if (origin === undefined || host === undefined) return false
  try { return new URL(origin).host === host } catch { return false }
}

/** Map a service error without leaking stacks or arbitrary thrown text as a 2xx. */
function sendError(res: ServerResponse, error: unknown): void {
  if (error instanceof ResearchError) {
    json(res, error.httpStatus, { ok: false, error: { code: error.code, message: error.message } })
    return
  }
  const message = error instanceof Error ? error.message : String(error)
  json(res, 500, { ok: false, error: { code: 'research_internal', message } })
}

/**
 * Handle one research request. Returns true when the path belongs to the
 * research API, including its error responses.
 */
export async function routeResearch(req: IncomingMessage, res: ServerResponse, url: URL, research: ResearchService): Promise<boolean> {
  const path = url.pathname.replace(/\/+$/, '')
  const method = req.method ?? 'GET'
  if (!path.startsWith(PREFIX)) return false
  try {
    if (method !== 'GET' && !explicitSameOrigin(req)) {
      json(res, 403, { ok: false, error: { code: 'forbidden', message: 'explicit same-origin Origin header required for research mutations' } })
      return true
    }
    if (method === 'GET' && path === `${PREFIX}/board`) {
      json(res, 200, research.board())
      return true
    }
    if (path === `${PREFIX}/config`) {
      if (method === 'GET') { json(res, 200, research.config()); return true }
      if (method === 'PUT') {
        const body = await readBody(req)
        onlyKeys(body, ['enabled', 'summaryEnabled'])
        json(res, 200, research.setConfig(body))
        return true
      }
    }
    if (method === 'GET' && path === `${PREFIX}/projects`) {
      json(res, 200, { projects: research.projects() })
      return true
    }
    if (method === 'POST' && path === `${PREFIX}/projects`) {
      const body = await readBody(req)
      onlyKeys(body, ['name', 'root', 'simulated', 'interpreter'])
      json(res, 200, { ok: true, result: research.registerProject(body as never) })
      return true
    }
    if (method === 'POST' && path === `${PREFIX}/import`) {
      const body = await readBody(req)
      onlyKeys(body, ['projectId', 'planFile', 'dtype', 'tag'])
      json(res, 200, { ok: true, result: research.importPlan(body as never) })
      return true
    }
    if (method === 'POST' && path === `${PREFIX}/authorize`) {
      const body = await readBody(req)
      onlyKeys(body, ['batchId', 'action', 'resources'])
      json(res, 200, { ok: true, result: research.authorize(body as never) })
      return true
    }
    if (method === 'POST' && path === `${PREFIX}/start`) {
      const body = await readBody(req)
      onlyKeys(body, ['batchId', 'action'])
      json(res, 200, { ok: true, result: research.start(body as never) })
      return true
    }
    if (method === 'POST' && path === `${PREFIX}/report`) {
      const body = await readBody(req)
      onlyKeys(body, ['batchId', 'kind'])
      const kind = body.kind === undefined ? 'batch' : body.kind
      if (kind !== 'batch' && kind !== 'anomaly') throw new ResearchError('bad_request', 'kind must be batch or anomaly', 400)
      json(res, 200, { ok: true, result: await research.report(stringField(body, 'batchId'), kind) })
      return true
    }
    if (method === 'POST' && path === `${PREFIX}/archive`) {
      const body = await readBody(req)
      onlyKeys(body, ['batchId'])
      json(res, 200, { ok: true, result: await research.archive(stringField(body, 'batchId')) })
      return true
    }
    if (method === 'POST' && path === `${PREFIX}/recover`) {
      onlyKeys(await readBody(req), [])
      await research.recover()
      json(res, 200, { ok: true, result: research.board() })
      return true
    }
    if (method === 'POST' && path === `${PREFIX}/tick`) {
      onlyKeys(await readBody(req), [])
      json(res, 200, { ok: true, result: research.tick() })
      return true
    }
    if (method === 'GET' && path.startsWith(`${PREFIX}/batch/`)) {
      const id = decodeURIComponent(path.slice(`${PREFIX}/batch/`.length))
      const detail = research.detail(id)
      if (detail === undefined) {
        json(res, 404, { ok: false, error: { code: 'not_found', message: `research batch not found: ${id}` } })
        return true
      }
      json(res, 200, detail)
      return true
    }
    json(res, 404, { ok: false, error: { code: 'not_found', message: `no research route for ${method} ${path}` } })
    return true
  } catch (error) {
    sendError(res, error)
    return true
  }
}
