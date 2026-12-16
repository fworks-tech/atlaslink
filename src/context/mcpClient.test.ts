import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import { assertSafeMcpEndpoint, callMcpTool, guardedLookup, type LookupFunction } from './mcpClient'

test('assertSafeMcpEndpoint refuses metadata hosts in every spelling, allows loopback', () => {
  for (const bad of [
    'http://169.254.169.254/latest/meta-data/',
    'http://[fd00:ec2::254]/',
    'http://[::ffff:169.254.169.254]/',
    'http://[::ffff:a9fe:a9fe]/',
    'http://metadata.google.internal./mcp',
    'ftp://127.0.0.1/mcp',
    'not a url',
  ]) {
    assert.throws(() => assertSafeMcpEndpoint(bad), Error, bad)
  }
  assert.equal(assertSafeMcpEndpoint('http://127.0.0.1:8080/mcp').hostname, '127.0.0.1')
  assert.equal(assertSafeMcpEndpoint('https://example.com/mcp').hostname, 'example.com')
})

test('guardedLookup refuses hostnames resolving to a metadata address, allows loopback', async () => {
  const fake = (addresses: Array<{ address: string; family: number }>): LookupFunction =>
    ((_host: string, _opts: unknown, cb: (err: Error | null, addrs: Array<{ address: string; family: number }>) => void) => cb(null, addresses)) as unknown as LookupFunction
  const run = (lookup: LookupFunction): Promise<{ err: Error | null; address?: string }> =>
    new Promise((resolve) => lookup('example.com', {}, ((err: Error | null, address?: string) => resolve({ err, address })) as never))
  assert.match((await run(guardedLookup(fake([{ address: '169.254.169.254', family: 4 }])))).err?.message ?? '', /not allowed/)
  assert.match((await run(guardedLookup(fake([{ address: '93.184.216.34', family: 4 }, { address: 'fd00:ec2::254', family: 6 }])))).err?.message ?? '', /not allowed/)
  assert.equal((await run(guardedLookup(fake([{ address: '127.0.0.1', family: 4 }])))).address, '127.0.0.1')
})

async function withFake(handler: (method: string, id: number) => { status: number; body: string; contentType?: string; sessionHeader?: boolean }, fn: (port: number, methods: string[]) => Promise<void>): Promise<void> {
  const methods: string[] = []
  const server: Server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c: string) => { raw += c })
    req.on('end', () => {
      const msg = JSON.parse(raw || '{}') as { method?: string; id?: number }
      methods.push(msg.method ?? '')
      const out = handler(msg.method ?? '', msg.id ?? 0)
      res.writeHead(out.status, {
        'content-type': out.contentType ?? 'application/json',
        ...(out.sessionHeader === false ? {} : { 'mcp-session-id': 'sess-1' }),
      })
      res.end(out.body)
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    await fn((server.address() as { port: number }).port, methods)
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
}

test('callMcpTool sends initialized without a session header and parses SSE by id', async () => {
  await withFake((method, id) => {
    if (method === 'initialize') return { status: 200, sessionHeader: false, body: JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: {} } }) }
    if (method === 'notifications/initialized') return { status: 202, body: '' }
    if (method === 'tools/call') {
      const progress = `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress' })}\n\n`
      const wrongId = `data: ${JSON.stringify({ jsonrpc: '2.0', id: 99, result: { bogus: true } })}\n\n`
      const right = `data: ${JSON.stringify({ jsonrpc: '2.0', id, result: { ok: true } })}\n\n`
      return { status: 200, contentType: 'text/event-stream', body: progress + wrongId + right }
    }
    return { status: 404, body: '' }
  }, async (port, methods) => {
    const result = await callMcpTool(`http://127.0.0.1:${port}/mcp`, 'echo', {}, undefined, { timeoutMs: 5000 })
    assert.deepEqual(result, { ok: true })
    assert.ok(methods.includes('notifications/initialized'), methods.join(','))
  })
})

test('callMcpTool assembles multi-line SSE data fields before parsing', async () => {
  await withFake((method, id) => {
    if (method === 'initialize') return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-03-26', capabilities: {} } }) }
    if (method === 'notifications/initialized') return { status: 202, body: '' }
    if (method === 'tools/call') {
      const body = `data: {"jsonrpc":"2.0","id":${id},\ndata: "result":{"content":[]}}\n\n`
      return { status: 200, contentType: 'text/event-stream', body }
    }
    return { status: 404, body: '' }
  }, async (port) => {
    const result = await callMcpTool(`http://127.0.0.1:${port}/mcp`, 'echo', {}, undefined, { timeoutMs: 5000 })
    assert.deepEqual(result, { content: [] })
  })
})

test('callMcpTool rejects mismatched and missing JSON-RPC ids', async () => {
  await withFake((method, id) => {
    if (method === 'initialize') return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', id: id + 5, result: {} }) }
    return { status: 404, body: '' }
  }, async (port) => {
    await assert.rejects(() => callMcpTool(`http://127.0.0.1:${port}/mcp`, 'echo', {}, undefined, { timeoutMs: 5000 }), /id mismatch/)
  })
  await withFake((method) => {
    if (method === 'initialize') return { status: 200, body: JSON.stringify({ jsonrpc: '2.0', result: {} }) }
    return { status: 404, body: '' }
  }, async (port) => {
    await assert.rejects(() => callMcpTool(`http://127.0.0.1:${port}/mcp`, 'echo', {}, undefined, { timeoutMs: 5000 }), /id mismatch/)
  })
})
