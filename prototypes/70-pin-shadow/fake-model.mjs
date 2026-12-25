// A fake OpenAI-compatible model on loopback: scripted replies, every request body logged. $0, no model.
import { createServer } from 'node:http'
import { appendFileSync } from 'node:fs'
const [,, port, log] = process.argv
const W = 'mcp__test__get_weather'
const call = (n, name, args) => ({ tool_calls: [{ index: 0, id: `call_${n}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] })
const script = [call(1, W, { city: 'Oslo' }), call(2, W, { city: 'Bergen' }), call(3, 'no_such_tool', { a: 1 }), { content: 'done CANARY-STREAM' }]
let n = 0
createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c)).on('end', () => {
    if (!req.url.endsWith('/chat/completions')) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end('{"data":[]}') }
    appendFileSync(log, body + '\n')
    const delta = script[Math.min(n++, script.length - 1)]
    const chunk = (d, f) => `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'fake', choices: [{ index: 0, delta: d, finish_reason: f }] })}\n\n`
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(chunk({ role: 'assistant', ...delta }, null))
    res.write(chunk({}, delta.tool_calls ? 'tool_calls' : 'stop'))
    res.end('data: [DONE]\n\n')
  })
}).listen(Number(port), '127.0.0.1')
