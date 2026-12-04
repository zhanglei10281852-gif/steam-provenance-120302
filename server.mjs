// 本地联调 HTTP 接口（Node 内置 http，无第三方依赖）+ 静态联调面板。
// 启动：npm start  或  node server.mjs [--port 8787] [--dir inputs]

import http from 'node:http'
import { readFile } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { resolve, join, normalize } from 'node:path'
import { SteamRuntime } from './src/runtime.mjs'
import { runNarrative } from './src/scenario.mjs'

const publicDir = fileURLToPath(new URL('./public/', import.meta.url))
const defaultDir = fileURLToPath(new URL('./inputs/', import.meta.url))

function sendJson(res, status, body) {
  const data = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data) })
  res.end(data)
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (chunks.length === 0) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    throw new Error(`请求体不是合法 JSON：${error.message}`)
  }
}

export async function createServer({ directory = defaultDir } = {}) {
  const runtime = await SteamRuntime.fromDirectory(directory)

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost')
    const pathname = url.pathname
    try {
      if (req.method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, now: runtime.now, events: runtime.rawEvents.length })
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        return sendJson(res, 200, runtime.snapshot())
      }

      if (req.method === 'POST' && pathname === '/api/requests') {
        const body = await readBody(req)
        const at = Number(body.at ?? runtime.now)
        const reqRecord = runtime.submitRequest({
          id: body.id, kind: body.kind, order: body.order ?? null, detail: body.detail ?? {}, note: body.note
        }, at)
        return sendJson(res, 201, reqRecord)
      }

      const evalMatch = pathname.match(/^\/api\/requests\/([^/]+)\/evaluate$/)
      if (req.method === 'POST' && evalMatch) {
        const body = await readBody(req)
        const reqRecord = runtime.reevaluate(decodeURIComponent(evalMatch[1]), Number(body.at ?? runtime.now))
        return sendJson(res, 200, reqRecord)
      }

      const reserveMatch = pathname.match(/^\/api\/requests\/([^/]+)\/reserve$/)
      if (req.method === 'POST' && reserveMatch) {
        const body = await readBody(req)
        const reqRecord = runtime.issueClaimFromReserve(decodeURIComponent(reserveMatch[1]), {
          at: Number(body.at ?? runtime.now), approvedBy: body.approvedBy ?? 'duty-officer'
        })
        return sendJson(res, 200, reqRecord)
      }

      if (req.method === 'POST' && pathname === '/api/settle') {
        const body = await readBody(req)
        const result = runtime.settleVoucher({
          voucherId: body.voucherId ?? 'V-A',
          choice: body.choice ?? 'makeup',
          approvedBy: body.approvedBy,
          at: Number(body.at ?? runtime.now),
          amountMJ: body.amountMJ ?? null,
          note: body.note
        })
        return sendJson(res, 200, result)
      }

      if (req.method === 'POST' && pathname === '/api/plans/switch') {
        const body = await readBody(req)
        const plan = runtime.planSwitch({
          device: body.device ?? 'V5',
          target: body.target ?? 'open',
          issuedAt: Number(body.issuedAt ?? body.at ?? runtime.now),
          cmdId: body.cmdId,
          mode: body.mode ?? 'additive'
        })
        return sendJson(res, 200, plan)
      }

      if (req.method === 'POST' && pathname === '/api/sim/narrative') {
        const result = await runNarrative({ directory })
        return sendJson(res, 200, result.report)
      }

      if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
        const html = await readFile(join(publicDir, 'index.html'), 'utf8')
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        return res.end(html)
      }

      if (req.method === 'GET' && pathname.startsWith('/public/')) {
        const rel = normalize(pathname.slice('/public/'.length))
        const file = join(publicDir, rel)
        if (!file.startsWith(publicDir)) return sendJson(res, 403, { error: 'forbidden' })
        const data = await readFile(file)
        const type = file.endsWith('.html') ? 'text/html; charset=utf-8' : file.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/plain; charset=utf-8'
        res.writeHead(200, { 'content-type': type })
        return res.end(data)
      }

      return sendJson(res, 404, { error: `未找到路由：${req.method} ${pathname}` })
    } catch (error) {
      return sendJson(res, 400, { error: error.message, stack: process.env.DEBUG ? error.stack : undefined })
    }
  })

  return { server, runtime }
}

export async function startServer({ port = 8787, host = '127.0.0.1', directory = defaultDir } = {}) {
  const { server, runtime } = await createServer({ directory })
  await new Promise((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(port, host, resolvePromise)
  })
  const address = server.address()
  const url = `http://${address.address}:${address.port}/`
  console.log(`蒸汽供汽与低碳认领联调面板已启动：${url}`)
  console.log(`API 状态：${url}api/state ；剧情报告：POST ${url}api/sim/narrative`)
  return { server, runtime, url, port: address.port }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : null
if (invokedPath && pathToFileURL(invokedPath).href === import.meta.url) {
  const argv = process.argv.slice(2)
  const portFlag = argv.findIndex((a) => a === '--port')
  const dirFlag = argv.findIndex((a) => a === '--dir')
  startServer({
    port: portFlag >= 0 ? Number(argv[portFlag + 1]) : Number(process.env.PORT ?? 8787),
    directory: dirFlag >= 0 ? resolve(argv[dirFlag + 1]) : defaultDir
  }).catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
