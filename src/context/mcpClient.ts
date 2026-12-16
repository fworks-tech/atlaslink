import { lookup as dnsLookup } from 'node:dns'

export type LookupFunction = typeof dnsLookup
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest } from 'node:https'

const MAX_BODY_BYTES = 1024 * 1024
const METADATA_HOSTS = new Set(['169.254.169.254', '100.100.100.200', 'metadata.google.internal', 'fd00:ec2::254'])

function isMetadataHost(rawHostname: string): boolean {
  // Node reports IPv6 hostnames bracketed and may normalize IPv4-mapped
  // addresses to hex groups; normalize before comparing against the denylist.
  let host = rawHostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '')
  if (host.startsWith('::ffff:')) {
    const rest = host.slice('::ffff:'.length)
    if (rest.includes('.')) {
      host = rest
    } else {
      const groups = rest.split(':')
      const bytes = groups.flatMap((g) => { const n = parseInt(g || '0', 16); return [n >> 8, n & 0xff] })
      if (bytes.length === 4) host = bytes.join('.')
    }
  }
  return METADATA_HOSTS.has(host) || host.startsWith('169.254.')
}

/** Endpoint policy for server-side MCP connections: http(s) only, cloud-metadata hosts refused. Loopback stays allowed (local MCP servers are a real use). */
export function assertSafeMcpEndpoint(endpoint: string): URL {
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    throw new Error('invalid MCP endpoint')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('MCP endpoint must be http or https')
  if (isMetadataHost(url.hostname)) throw new Error('MCP endpoint host is not allowed')
  return url
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address: string | Array<{ address: string; family: number }>, family?: number) => void

/**
 * DNS guard for MCP connections: resolution is pinned through this lookup,
 * every resolved address is checked against the metadata denylist, and the
 * connection uses the checked address — so a hostname that resolves (or
 * rebinds) to a metadata IP is refused instead of being followed. TLS SNI
 * and certificate validation still use the URL hostname.
 */
export function guardedLookup(base: LookupFunction): LookupFunction {
  const wrapped = (hostname: string, options: unknown, callback?: unknown): void => {
    const cb = (typeof options === 'function' ? options : callback) as LookupCallback
    const wantsAll = typeof options === 'object' && options !== null && (options as { all?: boolean }).all === true
    const baseCb = (err: NodeJS.ErrnoException | null, addresses: string | Array<{ address: string; family: number }>): void => {
      if (err) { cb(err, ''); return }
      const list = addresses as Array<{ address: string; family: number }>
      if (list.length === 0 || list.some((entry) => isMetadataHost(entry.address))) {
        cb(new Error('MCP endpoint host is not allowed'), '')
        return
      }
      if (wantsAll) cb(null, list)
      else cb(null, list[0].address, list[0].family)
    }
    ;(base as (...args: unknown[]) => void)(hostname, { all: true, verbatim: true }, baseCb)
  }
  return wrapped as LookupFunction
}

interface McpHttpResponse { status: number; ok: boolean; sessionId?: string; contentType?: string; text: string }

async function postJsonRpc(endpoint: string, payload: Record<string, unknown>, headers: Record<string, string>, sessionId: string | undefined, deadline: number): Promise<McpHttpResponse> {
  const url = assertSafeMcpEndpoint(endpoint)
  const remaining = deadline - Date.now()
  if (remaining <= 0) throw new Error('MCP call timed out')
  const body = JSON.stringify(payload)
  return await new Promise<McpHttpResponse>((resolve, reject) => {
    const transport = url.protocol === 'https:' ? httpsRequest : httpRequest
    const req = transport(url, {
      method: 'POST',
      lookup: guardedLookup(dnsLookup),
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'content-length': Buffer.byteLength(body),
        ...headers,
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
    }, (res: IncomingMessage) => {
      const chunks: Buffer[] = []
      let total = 0
      res.on('data', (chunk: Buffer) => {
        total += chunk.length
        if (total > MAX_BODY_BYTES) {
          reject(new Error('MCP response too large'))
          res.destroy()
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        const status = res.statusCode ?? 0
        resolve({
          status,
          ok: status >= 200 && status < 300,
          sessionId: res.headers['mcp-session-id'] as string | undefined,
          contentType: res.headers['content-type'],
          text: Buffer.concat(chunks).toString('utf-8'),
        })
      })
      res.on('error', reject)
    })
    req.setTimeout(remaining, () => req.destroy(new Error('MCP call timed out')))
    req.on('error', reject)
    req.end(body)
  })
}

type RpcResult = { data: unknown; sessionId?: string }

/** One JSON-RPC round trip against a streamable-HTTP MCP server, under one overall deadline. */
async function mcpRpc(endpoint: string, headers: Record<string, string>, sessionId: string | undefined, payload: Record<string, unknown>, deadline: number): Promise<RpcResult> {
  const res = await postJsonRpc(endpoint, payload, headers, sessionId, deadline)
  const nextSession = res.sessionId
  const text = res.text
  // No slicing here: callers redact secrets before truncating for display,
  // and a slice could leave a credential prefix that no longer matches.
  if (!res.ok) throw new Error(`MCP server responded ${res.status}: ${text}`)
  if (res.status === 202) return { data: null, sessionId: nextSession }
  const expectedId = payload.id
  const checkId = (data: unknown): unknown => {
    if (expectedId !== undefined) {
      const id = data !== null && typeof data === 'object' ? (data as { id?: unknown }).id : undefined
      if (id !== expectedId) throw new Error('MCP response id mismatch')
    }
    return data
  }
  if ((res.contentType ?? '').includes('text/event-stream')) {
    let data: unknown = null
    let matched = false
    // WHATWG SSE: an event's data fields are joined with newlines before
    // dispatch, so a JSON payload may be split across several data: lines
    // and only parses once assembled.
    for (const chunk of text.replace(/\r\n/g, '\n').split('\n\n')) {
      const dataText = chunk.split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).replace(/^ /, ''))
        .join('\n')
      if (!dataText) continue
      try {
        const parsed = JSON.parse(dataText) as unknown
        if (expectedId === undefined || (parsed !== null && typeof parsed === 'object' && (parsed as { id?: unknown }).id === expectedId)) {
          data = parsed
          matched = true
        }
      } catch { /* keep scanning */ }
    }
    if (expectedId !== undefined && !matched) throw new Error('MCP response missing')
    return { data, sessionId: nextSession }
  }
  let data: unknown
  try { data = JSON.parse(text) } catch { throw new Error('MCP response is not JSON') }
  return { data: checkId(data), sessionId: nextSession }
}

function rpcError(data: unknown): string | undefined {
  const err = (data as { error?: { message?: string } } | null)?.error
  return err ? (err.message ?? JSON.stringify(err)) : undefined
}

async function openSession(endpoint: string, headers: Record<string, string>, deadline: number): Promise<string | undefined> {
  const init = await mcpRpc(endpoint, headers, undefined, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'atlaslink', version: '1.0.0' } },
  }, deadline)
  const initError = rpcError(init.data)
  if (initError) throw new Error(`MCP initialize failed: ${initError}`)
  if ((init.data as { result?: unknown } | null)?.result === undefined) throw new Error('MCP initialize returned no result')
  // notifications/initialized is required after initialize whether or not
  // the server issued a session id (MCP 2025-03-26); its empty 202 is success.
  await mcpRpc(endpoint, headers, init.sessionId, { jsonrpc: '2.0', method: 'notifications/initialized' }, deadline).catch(() => undefined)
  return init.sessionId
}

export async function callMcpTool(
  endpoint: string,
  tool: string,
  args: Record<string, unknown>,
  secretValue: string | undefined,
  opts: { timeoutMs?: number; beforeCall?: () => Promise<void> } = {}
): Promise<unknown> {
  assertSafeMcpEndpoint(endpoint)
  const deadline = Date.now() + (opts.timeoutMs ?? 15_000)
  const headers: Record<string, string> = {}
  if (secretValue) headers.authorization = `Bearer ${secretValue}`
  const sessionId = await openSession(endpoint, headers, deadline)
  await opts.beforeCall?.()
  const called = await mcpRpc(endpoint, headers, sessionId, {
    jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: tool, arguments: args },
  }, deadline)
  const callError = rpcError(called.data)
  if (callError) throw new Error(callError)
  const result = (called.data as { result?: unknown } | null)?.result
  if (result === undefined || result === null) throw new Error('MCP tool call returned no result')
  return result
}

export async function listMcpTools(endpoint: string, secretValue: string | undefined, timeoutMs = 15_000): Promise<Array<{ name: string; description?: string }>> {
  assertSafeMcpEndpoint(endpoint)
  const deadline = Date.now() + timeoutMs
  const headers: Record<string, string> = {}
  if (secretValue) headers.authorization = `Bearer ${secretValue}`
  const sessionId = await openSession(endpoint, headers, deadline)
  const listed = await mcpRpc(endpoint, headers, sessionId, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, deadline)
  const listError = rpcError(listed.data)
  if (listError) throw new Error(listError)
  const tools = (listed.data as { result?: { tools?: unknown } } | null)?.result?.tools
  if (!Array.isArray(tools)) throw new Error('MCP tools/list returned no tools array')
  return tools.flatMap((tool) => {
    if (tool === null || typeof tool !== 'object') return []
    const { name, description } = tool as { name?: unknown; description?: unknown }
    return typeof name === 'string' && name ? [{ name, ...(typeof description === 'string' ? { description } : {}) }] : []
  })
}
