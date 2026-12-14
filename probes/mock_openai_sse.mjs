/**
 * Minimal OpenAI-compatible SSE endpoint for streaming probes (P5).
 *
 * POST /v1/chat/completions with `{ "stream": true }` answers with
 * `text/event-stream`, one `data:` frame per token, an optional
 * `finish_reason` frame, then `data: [DONE]`.
 *
 * Per-request overrides come from the query string so a probe can vary timing
 * without restarting the server:
 *   ?tokens=12&interval=40&finish=stop&disconnectAfter=5
 *
 * `disconnectAfter=N` destroys the socket after N token frames, which gives the
 * client a real truncated stream to observe.
 *
 * The server also records when each frame was written, so a probe can compare
 * its own arrival timestamps against the emit schedule.
 */
import { createServer } from 'node:http'
import { pathToFileURL } from 'node:url'

const DEFAULTS = {
  tokens: 8,
  intervalMs: 50,
  finishReason: 'stop',
  /** null keeps the stream open until [DONE]; a number truncates it. */
  disconnectAfter: null,
  /** Text prefix for the generated tokens. */
  tokenPrefix: 'tok',
  port: 0,
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms) })

/** One token frame body, shaped like the OpenAI streaming payload. */
function tokenFrame(index, text, model) {
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
  }
}

function finishFrame(reason, model) {
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, delta: {}, finish_reason: reason }],
  }
}

async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return { malformed: true }
  }
}

/**
 * Start the mock endpoint.
 * @param {Partial<typeof DEFAULTS>} options - server-wide defaults.
 * @returns {Promise<{url: string, port: number, requests: object[], close: () => Promise<void>}>}
 */
export async function startMockOpenAiSse(options = {}) {
  const config = { ...DEFAULTS, ...options }
  const requests = []

  const server = createServer((req, res) => {
    void handle(req, res).catch((error) => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: String(error) }))
    })
  })

  async function handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method !== 'POST' || !url.pathname.endsWith('/chat/completions')) {
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'not found' }))
      return
    }
    const body = await readJsonBody(req)
    const tokens = Number(url.searchParams.get('tokens') ?? config.tokens)
    const intervalMs = Number(url.searchParams.get('interval') ?? config.intervalMs)
    const finishReason = url.searchParams.get('finish') ?? config.finishReason
    const disconnectRaw = url.searchParams.get('disconnectAfter')
    const disconnectAfter = disconnectRaw === null
      ? config.disconnectAfter
      : (disconnectRaw === 'null' ? null : Number(disconnectRaw))
    const model = String(body.model ?? 'mock-model')

    const record = {
      at: Date.now(),
      /** Monotonic origin for every emit offset below. */
      startedAt: performance.now(),
      path: url.pathname,
      streamRequested: body.stream === true,
      tokens,
      intervalMs,
      finishReason,
      disconnectAfter,
      emitted: [],
      completed: false,
      truncated: false,
      clientClosed: false,
      writeError: null,
    }
    requests.push(record)

    // A non-streaming caller gets one ordinary JSON completion: the probe only
    // needs this branch to prove the endpoint is shape-compatible.
    if (body.stream !== true) {
      const text = Array.from({ length: tokens }, (_, i) => `${config.tokenPrefix}${i} `).join('')
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: finishReason }],
      }))
      record.completed = true
      return
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    })
    // Flush headers immediately: chunk timing is the measurement.
    res.flushHeaders?.()
    res.on('close', () => { if (!record.completed) record.clientClosed = true })

    const sinceStart = () => performance.now() - record.startedAt
    const write = (payload) => {
      res.write(`data: ${JSON.stringify(payload)}\n\n`)
    }

    try {
      record.emitted.push({ index: -1, kind: 'role', atMs: sinceStart() })
      write({
        id: 'chatcmpl-mock', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000),
        model, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }],
      })
      for (let i = 0; i < tokens; i += 1) {
        if (record.clientClosed) break
        await sleep(intervalMs)
        if (record.clientClosed) break
        const text = `${config.tokenPrefix}${i} `
        write(tokenFrame(i, text, model))
        record.emitted.push({ index: i, kind: 'token', text, atMs: sinceStart() })
        if (disconnectAfter !== null && i + 1 >= disconnectAfter) {
          record.truncated = true
          res.socket?.destroy()
          return
        }
      }
      if (record.clientClosed) return
      write(finishFrame(finishReason, model))
      record.emitted.push({ index: tokens, kind: 'finish', finishReason, atMs: sinceStart() })
      res.write('data: [DONE]\n\n')
      record.completed = true
      res.end()
    } catch (error) {
      record.writeError = String(error)
    }
  }

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.port, '127.0.0.1', resolve)
  })
  const { port } = server.address()

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    requests,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.()
      server.close(() => { resolve() })
    }),
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const mock = await startMockOpenAiSse({ tokens: 6, intervalMs: 80 })
  console.log(`mock openai sse listening on ${mock.url}/v1/chat/completions`)
  process.on('SIGINT', () => { void mock.close().then(() => { process.exit(0) }) })
}
