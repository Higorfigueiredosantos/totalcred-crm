require('dotenv').config()

// Previne que erros async não tratados (ex: puppeteer) derrubem o servidor
process.on('unhandledRejection', (reason) => {
  console.error('[Server] Unhandled rejection (servidor continua rodando):', reason)
})
process.on('uncaughtException', (err) => {
  console.error('[Server] Uncaught exception (servidor continua rodando):', err.message)
})

const express = require('express')
const { WebSocketServer } = require('ws')
const http = require('http')
const net = require('net')
const cors = require('cors')
const axios = require('axios')
const { HttpsProxyAgent } = require('https-proxy-agent')
const { SocksProxyAgent } = require('socks-proxy-agent')
const path = require('path')
const fs = require('fs')
const crypto = require('crypto')
const multer = require('multer')
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } })

const { CallBridge } = require('./callBridge')
const wuzapi = require('./wuzapi')
const { createTemplateSpinner } = require('./campaignVars')
const sms = require('./sms')

const app = express()
const server = http.createServer(app)
// O timeout padrão de keep-alive do Node (5s) é mais curto que o de clientes
// como o cliente HTTP do wuzapi (Go), que reaproveita conexões — se o Node
// fecha o socket do lado dele bem no instante em que o wuzapi tenta reusá-lo
// pra mandar o webhook seguinte, a requisição chega incompleta/quebrada e o
// wuzapi via isso como falha (nos logs dele: "status=502"), derrubando
// mensagens do webhook mesmo com o backend saudável. Alongar o keep-alive
// (e o headersTimeout, que precisa ser maior) evita essa corrida.
server.keepAliveTimeout = 65000
server.headersTimeout = 66000
// noServer + roteamento manual do 'upgrade': com { server, path } o ws aborta
// (400) qualquer conexão cujo caminho não bata EXATAMENTE com o path daquela
// instância — como o listener de '/ws' é registrado primeiro, ele rejeitava
// '/ws/call' antes da segunda instância conseguir atender.
const wss = new WebSocketServer({ noServer: true })
const wssCall = new WebSocketServer({ noServer: true })

server.on('upgrade', (req, socket, head) => {
  const { pathname } = new URL(req.url, `http://${req.headers.host}`)
  if (pathname === '/ws') {
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req))
  } else if (pathname === '/ws/call') {
    wssCall.handleUpgrade(req, socket, head, (ws) => wssCall.emit('connection', ws, req))
  } else {
    socket.destroy()
  }
})

app.use(cors({ origin: process.env.NODE_ENV === 'production' ? true : ['http://localhost:5173', 'http://127.0.0.1:5173'] }))
app.use(express.json({ limit: '50mb' }))

// ── API Key persistida em arquivo ─────────────────────────────────────────────
const API_KEY_FILE = path.join(__dirname, 'data', 'apikey.json')

function loadStoredApiKey() {
  try {
    if (!fs.existsSync(API_KEY_FILE)) return null
    return JSON.parse(fs.readFileSync(API_KEY_FILE, 'utf8')).key || null
  } catch { return null }
}

function saveStoredApiKey(key) {
  try {
    const dir = path.dirname(API_KEY_FILE)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(API_KEY_FILE, JSON.stringify({ key, createdAt: new Date().toISOString() }))
  } catch (e) { console.error('[ApiKey] Erro ao salvar:', e.message) }
}

// ── Conversation map: conversaId estável por canal+contato ────────────────────
const CONV_MAP_FILE = path.join(__dirname, 'data', 'conv_map.json')
let convMap = {}
try { convMap = JSON.parse(fs.readFileSync(CONV_MAP_FILE, 'utf8')) } catch {}

function getConvId(channel, contact) {
  const id = crypto.createHash('md5').update(`${channel}:${contact}`).digest('hex').slice(0, 16)
  if (!convMap[id]) {
    convMap[id] = { channel, contact }
    try { fs.writeFileSync(CONV_MAP_FILE, JSON.stringify(convMap, null, 2)) } catch {}
  }
  return id
}

function generateApiKey() {
  return 'crm_' + crypto.randomBytes(32).toString('hex')
}

// Garante que sempre exista uma chave gerada
let storedApiKey = loadStoredApiKey()
if (!storedApiKey) {
  storedApiKey = generateApiKey()
  saveStoredApiKey(storedApiKey)
  console.log('[ApiKey] Chave gerada automaticamente.')
}

// ── API Key auth ──────────────────────────────────────────────────────────────
app.use((req, res, next) => {
  // Chave ativa: arquivo local (prioritário) ou variável de ambiente
  const configured = storedApiKey || process.env.API_KEY
  if (!configured) return next()
  const protectedPrefixes = ['/api/chips/send', '/api/send-message', '/api/crm/']
  if (!protectedPrefixes.some(p => req.path.startsWith(p))) return next()
  const token = req.headers['x-api-token']
    || req.headers['apikey']
    || (String(req.headers['authorization'] || '')).replace(/^Bearer\s+/i, '').trim()
  if (token === configured) return next()
  return res.status(401).json({ error: 'Unauthorized — invalid or missing API key' })
})

// ── Rotas de gerenciamento da API Key ─────────────────────────────────────────
app.get('/api/settings/apikey', (_req, res) => {
  res.json({ key: storedApiKey })
})

app.post('/api/settings/apikey/regenerate', (_req, res) => {
  storedApiKey = generateApiKey()
  saveStoredApiKey(storedApiKey)
  console.log('[ApiKey] Chave regenerada.')
  res.json({ key: storedApiKey })
})

// ── Media storage ─────────────────────────────────────────────────────────────
const MEDIA_DIR = path.join(__dirname, 'data', 'media')
try { if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true }) } catch {}
app.use('/api/media/files', express.static(MEDIA_DIR, { maxAge: '1d' }))

// ── Maturador — biblioteca de mídia (fotos/áudios enviados entre os chips) ────
const MATURADOR_MEDIA_DIR = path.join(__dirname, 'data', 'maturador_media')
const MATURADOR_IMAGES_DIR = path.join(MATURADOR_MEDIA_DIR, 'images')
const MATURADOR_AUDIOS_DIR = path.join(MATURADOR_MEDIA_DIR, 'audios')
for (const d of [MATURADOR_IMAGES_DIR, MATURADOR_AUDIOS_DIR]) {
  try { if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true }) } catch {}
}
app.use('/api/maturador/media/files', express.static(MATURADOR_MEDIA_DIR, { maxAge: '1d' }))

function safeReadDir(dir) {
  try { return fs.readdirSync(dir).filter(f => !f.startsWith('.')) } catch { return [] }
}

function maturadorMediaUrl(type, name) {
  return `/api/maturador/media/files/${type === 'image' ? 'images' : 'audios'}/${encodeURIComponent(name)}`
}

app.get('/api/maturador/media', (_req, res) => {
  res.json({
    images: safeReadDir(MATURADOR_IMAGES_DIR).map(name => ({ name, type: 'image', url: maturadorMediaUrl('image', name) })),
    audios: safeReadDir(MATURADOR_AUDIOS_DIR).map(name => ({ name, type: 'audio', url: maturadorMediaUrl('audio', name) })),
  })
})

app.post('/api/maturador/media', upload.single('file'), async (req, res) => {
  const type = req.body.type
  if (!req.file || !['image', 'audio'].includes(type)) {
    return res.status(400).json({ error: 'file e type (image|audio) são obrigatórios' })
  }
  try {
    if (type === 'audio') {
      // Converte para OGG Opus (formato de nota de voz nativo do WhatsApp), mesma
      // abordagem usada em /api/chips/send-media.
      const { execFileSync } = require('child_process')
      const os = require('os')
      const tmpIn = path.join(os.tmpdir(), `matup_in_${Date.now()}.tmp`)
      const outName = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}.ogg`
      const outPath = path.join(MATURADOR_AUDIOS_DIR, outName)
      try {
        fs.writeFileSync(tmpIn, req.file.buffer)
        execFileSync('ffmpeg', ['-y', '-i', tmpIn, '-c:a', 'libopus', '-b:a', '64k', '-f', 'ogg', outPath], { timeout: 15000 })
        return res.json({ ok: true, file: { name: outName, type: 'audio', url: maturadorMediaUrl('audio', outName) } })
      } catch (convErr) {
        console.warn('[Maturador] Conversão de áudio falhou, salvando original:', convErr.message)
      } finally {
        try { fs.unlinkSync(tmpIn) } catch {}
      }
    }

    const dir = type === 'image' ? MATURADOR_IMAGES_DIR : MATURADOR_AUDIOS_DIR
    const ext = path.extname(req.file.originalname || '') || (type === 'image' ? '.jpg' : '.ogg')
    const name = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}${ext}`
    fs.writeFileSync(path.join(dir, name), req.file.buffer)
    res.json({ ok: true, file: { name, type, url: maturadorMediaUrl(type, name) } })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

app.delete('/api/maturador/media/:type/:name', (req, res) => {
  const { type, name } = req.params
  if (!['image', 'audio'].includes(type)) return res.status(400).json({ error: 'type inválido' })
  if (name.includes('..') || name.includes('/') || name.includes('\\')) return res.status(400).json({ error: 'nome inválido' })
  const dir = type === 'image' ? MATURADOR_IMAGES_DIR : MATURADOR_AUDIOS_DIR
  try {
    fs.unlinkSync(path.join(dir, name))
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Converte audio/webm → audio/ogg (Opus) para compatibilidade com Meta API
app.post('/api/media/convert-audio', upload.single('file'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'Arquivo ausente' })
  const { execFile } = require('child_process')
  const os = require('os')
  const inPath  = path.join(os.tmpdir(), `in_${Date.now()}.webm`)
  const outPath = path.join(os.tmpdir(), `out_${Date.now()}.ogg`)
  try {
    fs.writeFileSync(inPath, req.file.buffer)
    await new Promise((resolve, reject) => {
      execFile('ffmpeg', ['-y', '-i', inPath, '-c:a', 'libopus', '-b:a', '64k', outPath], (err) => {
        if (err) reject(err); else resolve(null)
      })
    })
    const converted = fs.readFileSync(outPath)
    res.setHeader('Content-Type', 'audio/ogg')
    res.setHeader('Content-Disposition', 'attachment; filename="audio.ogg"')
    res.end(converted)
  } catch (e) {
    console.error('[ConvertAudio]', e.message)
    res.status(500).json({ error: 'Falha na conversão de áudio: ' + e.message })
  } finally {
    try { fs.unlinkSync(inPath) } catch (_) {}
    try { fs.unlinkSync(outPath) } catch (_) {}
  }
})

// Proxy para mídia da Meta API (images/audio/video recebidos nos canais oficiais)
app.get('/api/media/meta', async (req, res) => {
  const { id, token, phoneId } = req.query
  if (!id || !token) return res.status(400).end()
  try {
    const infoRes = await axios.get(`https://graph.facebook.com/v20.0/${id}`, {
      headers: { Authorization: `Bearer ${token}` },
      params: phoneId ? { phone_number_id: phoneId } : {},
      timeout: 10000,
    })
    const dlUrl = infoRes.data.url
    const mime  = infoRes.data.mime_type || 'application/octet-stream'
    const dlRes = await axios.get(dlUrl, {
      headers: { Authorization: `Bearer ${token}` },
      responseType: 'arraybuffer',
      timeout: 30000,
    })
    res.setHeader('Content-Type', mime)
    res.setHeader('Cache-Control', 'public, max-age=3600')
    res.end(Buffer.from(dlRes.data))
  } catch (e) {
    console.error('[Meta Media Proxy]', e.message)
    res.status(502).end()
  }
})

// ── WebSocket broadcast + fila offline ───────────────────────────────────────
const wsClients = new Set()

const OFFLINE_QUEUE_FILE = path.join(__dirname, 'data', 'offline_queue.json')
let offlineQueue = []
try {
  if (fs.existsSync(OFFLINE_QUEUE_FILE))
    offlineQueue = JSON.parse(fs.readFileSync(OFFLINE_QUEUE_FILE, 'utf8')) || []
} catch (_) { offlineQueue = [] }

function saveOfflineQueue() {
  try { fs.writeFileSync(OFFLINE_QUEUE_FILE, JSON.stringify(offlineQueue)) } catch (_) {}
}

wss.on('connection', (ws) => {
  ws.isAlive = true
  ws.on('pong', () => { ws.isAlive = true })
  wsClients.add(ws)
  ws.on('close', () => { wsClients.delete(ws); console.log(`[WS] Client desconectado (${wsClients.size} restantes)`) })
  ws.on('error', () => { wsClients.delete(ws) })
  console.log(`[WS] Client conectado (${wsClients.size} total)`)
  ws.send(JSON.stringify({ type: 'chips_status', payload: getChipsList() }))
})

// ── WS dedicado à chamada embutida (vídeo/áudio da call bridge) ────────────────
// Uma chamada por vez. Mensagens binárias do cliente = áudio do microfone.
// Mensagens binárias do servidor = 1 byte de tipo (1=frame de vídeo JPEG,
// 2=chunk de áudio PCM) + payload.
let activeCallBridge = null

wssCall.on('connection', (ws) => {
  let bridge = null

  ws.on('message', async (data, isBinary) => {
    if (isBinary) { bridge?.writeMic(data); return }

    let msg
    try { msg = JSON.parse(data.toString()) } catch (_) { return }

    if (msg.type === 'start') {
      if (activeCallBridge) {
        ws.send(JSON.stringify({ type: 'error', error: 'Já existe uma chamada em andamento' }))
        return
      }
      if (!msg.chipId || !msg.phone) {
        ws.send(JSON.stringify({ type: 'error', error: 'chipId e phone são obrigatórios' }))
        return
      }
      const ownNumber = chipSessions[msg.chipId]?.number
      const targetDigitsRaw = String(msg.phone || '').replace(/\D/g, '')
      if (ownNumber && targetDigitsRaw && targetDigitsRaw.endsWith(ownNumber)) {
        ws.send(JSON.stringify({ type: 'error', error: 'Esse contato é o próprio número do chip — não é possível ligar para si mesmo no WhatsApp.' }))
        return
      }

      // Resolve o número real pra ligação. Contatos identificados por LID
      // (comuns nessa conta) não têm número pesquisável diretamente, mas o
      // WhatsApp muitas vezes já sabe o número real associado internamente —
      // client.getContactById resolve isso via o chip ao vivo (mesma
      // sessão autenticada, sem precisar do bridge isolado).
      const rawPhone = String(msg.phone)
      let contactQuery = null
      if (rawPhone.endsWith('@lid')) {
        try {
          const client = chipSessions[msg.chipId]?.client
          const contact = client ? await client.getContactById(rawPhone) : null
          const resolvedId = contact?.id?._serialized || ''
          if (resolvedId.endsWith('@c.us')) {
            contactQuery = `+${resolvedId.replace(/@.*$/, '')}`
          }
        } catch (e) {
          console.error('[CallBridge] Erro ao resolver número real do LID:', e.message)
        }
        if (!contactQuery) {
          ws.send(JSON.stringify({ type: 'error', error: 'Não consegui obter o número de telefone real desse contato para ligar.' }))
          return
        }
      } else if (rawPhone.endsWith('@c.us') && targetDigitsRaw) {
        contactQuery = `+${targetDigitsRaw}`
      } else {
        ws.send(JSON.stringify({ type: 'error', error: 'Esse contato não tem um número de telefone válido para ligação.' }))
        return
      }

      bridge = new CallBridge(msg.chipId, msg.callType)
      activeCallBridge = bridge
      try {
        await bridge.start({ contactName: contactQuery }, {
          onVideoFrame: buf => { if (ws.readyState === 1) ws.send(Buffer.concat([Buffer.from([1]), buf])) },
          onAudioChunk: buf => { if (ws.readyState === 1) ws.send(Buffer.concat([Buffer.from([2]), buf])) },
          onStatus: status => { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'status', status })) },
        })
      } catch (e) {
        console.error('[CallBridge] Erro ao iniciar:', e.message)
        ws.send(JSON.stringify({ type: 'error', error: e.message }))
        await bridge?.stop().catch(() => {})
        if (activeCallBridge === bridge) activeCallBridge = null
        bridge = null
      }
    } else if (msg.type === 'stop') {
      await bridge?.stop().catch(() => {})
      if (activeCallBridge === bridge) activeCallBridge = null
      bridge = null
    }
  })

  ws.on('close', async () => {
    await bridge?.stop().catch(() => {})
    if (activeCallBridge === bridge) activeCallBridge = null
    bridge = null
  })
})

// Detecta conexões mortas a cada 20s e remove do Set
const wsHeartbeat = setInterval(() => {
  wsClients.forEach((ws) => {
    if (!ws.isAlive) { console.log('[WS] Removendo conexão morta'); ws.terminate(); return }
    ws.isAlive = false
    ws.ping()
  })
}, 20000)
wss.on('close', () => clearInterval(wsHeartbeat))

// Endpoint HTTP para o frontend buscar a fila offline após montar
app.get('/api/offline_queue', (_req, res) => {
  const queue = [...offlineQueue]
  offlineQueue = []
  saveOfflineQueue()
  if (queue.length > 0) console.log(`[OfflineQueue] Entregue ${queue.length} msgs pendentes`)
  res.json(queue)
})

// Webhook da Meta dispara tanto para mensagens recebidas quanto para status
// (enviado/entregue/lido) de mensagens enviadas. Só nos interessa reter na
// fila offline quando há mensagem de fato — status puro não deve competir
// por espaço com conteúdo real.
function metaWebhookHasInboundMessage(body) {
  return (body?.entry || []).some(entry =>
    (entry.changes || []).some(change => (change.value?.messages || []).length > 0)
  )
}

function broadcast(type, payload) {
  const msg = JSON.stringify({ type, payload })
  let sent = false
  wsClients.forEach((ws) => {
    if (ws.readyState === 1) { ws.send(msg); sent = true }
  })
  // Nenhum browser conectado: guarda na fila (apenas mensagens, não status/ack —
  // chip_ack não tem consumidor no processamento da fila offline no frontend, e
  // webhooks da Meta que são só status também não devem ocupar espaço da fila,
  // já que enfileirá-los só expulsava mensagens reais do limite)
  const shouldQueue =
    type === 'chip_message' ||
    (type === 'whatsapp' && metaWebhookHasInboundMessage(payload))
  if (!sent && shouldQueue) {
    offlineQueue.push({ type, payload })
    if (offlineQueue.length > 3000) offlineQueue = offlineQueue.slice(-3000)
    saveOfflineQueue()
  }
}

wuzapi.init({ broadcast, getConvId })
sms.init({ broadcast, getConvId })

// ── Webhook storage & fire ────────────────────────────────────────────────────
const WEBHOOKS_FILE = path.join(__dirname, 'data', 'webhooks.json')

function loadWebhooks() {
  try {
    const dir = path.dirname(WEBHOOKS_FILE)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    if (!fs.existsSync(WEBHOOKS_FILE)) return []
    return JSON.parse(fs.readFileSync(WEBHOOKS_FILE, 'utf8')) || []
  } catch (_) { return [] }
}

function saveWebhooks(list) {
  try {
    const dir = path.dirname(WEBHOOKS_FILE)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(WEBHOOKS_FILE, JSON.stringify(list, null, 2))
  } catch (e) { console.error('[Webhooks] Save error:', e.message) }
}

function fireWebhooks(event, data) {
  const hooks = loadWebhooks().filter(w => w.url && Array.isArray(w.events) && w.events.includes(event))
  if (!hooks.length) return
  const body = JSON.stringify({ event, timestamp: new Date().toISOString(), data })
  for (const wh of hooks) {
    axios.post(wh.url, JSON.parse(body), {
      timeout: 8000,
      headers: { 'Content-Type': 'application/json', 'x-crm-event': event, 'x-crm-webhook-id': wh.id },
    }).catch(e => console.error(`[Webhook] ${event} → ${wh.url} falhou: ${e.message}`))
  }
}

// ── META API WEBHOOK ─────────────────────────────────────────────────────────

app.get('/api/webhook', (req, res) => {
  const mode      = req.query['hub.mode']
  const token     = req.query['hub.verify_token']
  const challenge = req.query['hub.challenge']

  if (mode !== 'subscribe' || !token || !challenge) {
    console.warn('[Webhook] Verificação inválida — parâmetros ausentes')
    return res.sendStatus(403)
  }

  // Aceita se bater com o env, com qualquer canal cadastrado, ou como fallback permissivo
  const envToken = process.env.WEBHOOK_VERIFY_TOKEN
  const channels = loadChannels()
  const validTokens = new Set([
    ...(envToken ? [envToken] : []),
    ...channels.map(c => c.webhookVerifyToken).filter(Boolean),
  ])

  const isValid = validTokens.size === 0 || validTokens.has(token)
  if (isValid) {
    console.log(`[Webhook] Verificado com sucesso — token OK`)
    return res.status(200).send(String(challenge))
  }
  console.warn(`[Webhook] Token inválido: ${token}`)
  res.sendStatus(403)
})

app.post('/api/webhook', (req, res) => {
  const body = req.body
  if (body.object !== 'whatsapp_business_account') return res.sendStatus(404)
  console.log('[Webhook] Event received:', JSON.stringify(body, null, 2).slice(0, 500))
  broadcast('whatsapp', body)

  // Disparo de webhook IA e fireWebhooks para canais Meta
  try {
    const fgts = (loadIAConfig().fgts) || {}
    for (const entry of body.entry || []) {
      for (const change of entry.changes || []) {
        const value = change.value
        const phoneNumberId = value?.metadata?.phone_number_id
        if (!phoneNumberId) continue
        for (const msg of value.messages || []) {
          const from = String(msg.from || '')
          const message = msg.text?.body || msg.type || ''
          const name = value.contacts?.[0]?.profile?.name || from
          const convId = getConvId(phoneNumberId, from)
          // Track Meta inbound for blast engagement (text + button replies + any type)
          metaResponseStats.responses.push({ from, timestamp: Date.now(), type: msg.type || 'text' })
          if (metaResponseStats.responses.length > 5000) metaResponseStats.responses.shift()
          // fireWebhooks para sistemas externos
          fireWebhooks('message_created', {
            channelId: phoneNumberId, from, body: message,
            timestamp: msg.timestamp, pushname: name,
            msgType: msg.type || 'text',
            conversationId: convId,
          })
          // IA webhook (apenas canais configurados)
          if (fgts.webhookEnabled && fgts.webhookUrl && Array.isArray(fgts.channelIds) && fgts.channelIds.includes(phoneNumberId)) {
            axios.post(fgts.webhookUrl, { chipId: phoneNumberId, from, message, name, conversationId: convId },
              { timeout: 8000, headers: { 'Content-Type': 'application/json' } }
            ).catch(e => console.error('[IA Webhook Meta]', e.message))
          }
        }
      }
    }
  } catch (e) { console.error('[IA Webhook Meta] Erro:', e.message) }

  res.sendStatus(200)
})

// ── PROXY HELPER ─────────────────────────────────────────────────────────────

function buildProxyAgent(proxy) {
  if (!proxy || !proxy.enabled || !proxy.host || !proxy.port) return null
  const auth = proxy.username ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password ?? '')}@` : ''
  const url = `${proxy.type}://${auth}${proxy.host}:${proxy.port}`
  if (proxy.type === 'socks5') return new SocksProxyAgent(url)
  return new HttpsProxyAgent(url)
}

function axiosConfig(accessToken, proxy) {
  const cfg = { headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' } }
  const agent = buildProxyAgent(proxy)
  if (agent) { cfg.httpsAgent = agent; cfg.httpAgent = agent; cfg.proxy = false }
  return cfg
}

// ── META GRAPH API PROXY ──────────────────────────────────────────────────────

app.post('/api/send', async (req, res) => {
  const { phoneNumberId, accessToken, payload, proxy } = req.body
  try {
    const resp = await axios.post(
      `https://graph.facebook.com/v20.0/${phoneNumberId}/messages`,
      payload,
      axiosConfig(accessToken, proxy)
    )
    res.json(resp.data)
  } catch (e) {
    console.error('[Send] Error:', e.response?.data ?? e.message)
    res.status(e.response?.status ?? 500).json(e.response?.data ?? { error: e.message })
  }
})

app.post('/api/templates', async (req, res) => {
  const { wabaId, accessToken, proxy } = req.body
  try {
    const cfg = axiosConfig(accessToken, proxy)
    cfg.params = { fields: 'name,language,status,category,components', limit: 100 }
    const resp = await axios.get(`https://graph.facebook.com/v20.0/${wabaId}/message_templates`, cfg)
    res.json(resp.data)
  } catch (e) {
    res.status(e.response?.status ?? 500).json(e.response?.data ?? { error: e.message })
  }
})

app.post('/api/graph', async (req, res) => {
  const { method = 'GET', path: apiPath, payload, params, accessToken, proxy } = req.body
  try {
    const cfg = axiosConfig(accessToken, proxy)
    if (params) cfg.params = params
    const url = `https://graph.facebook.com/v20.0${apiPath}`
    const resp = method === 'POST' ? await axios.post(url, payload, cfg) : await axios.get(url, cfg)
    res.json(resp.data)
  } catch (e) {
    res.status(e.response?.status ?? 500).json(e.response?.data ?? { error: e.message })
  }
})

app.get('/api/templates/:wabaId', async (req, res) => {
  const { wabaId } = req.params
  const accessToken = req.headers.authorization?.replace('Bearer ', '')
  try {
    const resp = await axios.get(
      `https://graph.facebook.com/v20.0/${wabaId}/message_templates`,
      { headers: { Authorization: `Bearer ${accessToken}` }, params: { fields: 'name,language,status,category,components', limit: 100 } }
    )
    res.json(resp.data)
  } catch (e) {
    res.status(e.response?.status ?? 500).json(e.response?.data ?? { error: e.message })
  }
})

app.get('/api/health', (_req, res) => res.json({ ok: true, clients: wsClients.size }))

// ═══════════════════════════════════════════════════════════════════════════════
// CHIPS MODULE — whatsapp-web.js multi-session management
// ═══════════════════════════════════════════════════════════════════════════════

const sleep = ms => new Promise(r => setTimeout(r, ms))

// ── Anti-ban monitoring ───────────────────────────────────────────────────────

class TickMonitor {
  constructor() {
    this.stats = { sent: 0, delivered: 0, read: 0, failed: 0 }
    this.recentAcks = []
  }
  recordAck(ack) {
    this.stats.sent++
    if (ack >= 2) this.stats.delivered++
    if (ack >= 3) this.stats.read++
    if (ack < 1) this.stats.failed++
    this.recentAcks.push(ack)
    if (this.recentAcks.length > 20) this.recentAcks.shift()
  }
  getDeliveryRate() {
    if (this.recentAcks.length === 0) return 1
    return this.recentAcks.filter(a => a >= 2).length / this.recentAcks.length
  }
  getBanRiskLevel() {
    const rate = this.getDeliveryRate()
    if (rate < 0.3) return 'CRITICO'
    if (rate < 0.6) return 'ALTO'
    if (rate < 0.85) return 'MEDIO'
    return 'BAIXO'
  }
  getSummary() {
    return { ...this.stats, deliveryRate: (this.getDeliveryRate() * 100).toFixed(1) + '%', riskLevel: this.getBanRiskLevel(), recent: this.recentAcks.slice(-10) }
  }
}

class AntiBanDelayCalculator {
  constructor() {
    this.messagesSentInHour = 0
    this.hourStart = Date.now()
    this.consecutiveFails = 0
  }
  reset() {
    if (Date.now() - this.hourStart > 3600000) { this.messagesSentInHour = 0; this.hourStart = Date.now() }
  }
  getDelay(riskLevel, baseMin = 3, baseMax = 8) {
    this.reset()
    this.messagesSentInHour++
    let m = 1
    if (riskLevel === 'CRITICO') m = 5
    else if (riskLevel === 'ALTO') m = 3
    else if (riskLevel === 'MEDIO') m = 1.8
    if (this.messagesSentInHour > 80) m *= 3
    else if (this.messagesSentInHour > 50) m *= 2
    else if (this.messagesSentInHour > 30) m *= 1.5
    const min = Math.round(baseMin * m), max = Math.round(baseMax * m)
    return Math.floor(Math.random() * (max - min + 1)) + min
  }
  recordFail() { this.consecutiveFails++ }
  recordSuccess() { this.consecutiveFails = 0 }
  getCooldown() {
    if (this.consecutiveFails >= 5) return 120
    if (this.consecutiveFails >= 3) return 60
    return 0
  }
}

// ── Chip sessions store ───────────────────────────────────────────────────────

const chipSessions = {}

const chipCampaignState = {
  results: [],
  paused: false,
  stopped: false,
  currentCampaign: null,
  startedAt: null,
  sentNumbers: new Set(),
  tickMonitor: new TickMonitor(),
  delayCalc: new AntiBanDelayCalculator(),
  rrIndex: 0,
}

const maturadorState = { running: false, timer: null, chipIds: [], minDelay: 60, maxDelay: 300, mediaEnabled: true, msgCount: 0 }

// ── Chip registry (persist chip IDs across restarts) ──────────────────────────

// Esses arquivos ficavam na raiz do app (/app), que NÃO é volume no Docker —
// cada deploy recriava o container e voltava pra versão do git: histórico de
// campanhas de chips, lista de chips, proxies e regras do autobot sumiam.
// Agora ficam em data/ (bind mount persistente). Na primeira vez copia o
// arquivo antigo, se existir.
function persistentFile(name) {
  const target = path.join(__dirname, 'data', name)
  const legacy = path.join(__dirname, name)
  try {
    if (!fs.existsSync(target) && fs.existsSync(legacy)) {
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.copyFileSync(legacy, target)
      console.log(`[Data] ${name} migrado para data/`)
    }
  } catch (e) { console.error(`[Data] Falha ao migrar ${name}:`, e.message) }
  return target
}

const REGISTRY_FILE = persistentFile('chips_registry.json')
const CAMPAIGNS_FILE = persistentFile('campaigns_history.json')
const PROXIES_FILE = persistentFile('proxies.json')

// ── Proxy storage ─────────────────────────────────────────────────────────────

function loadProxies() {
  try { if (fs.existsSync(PROXIES_FILE)) return JSON.parse(fs.readFileSync(PROXIES_FILE, 'utf8')) } catch (e) {}
  return []
}

function saveProxies(list) {
  try { fs.writeFileSync(PROXIES_FILE, JSON.stringify(list, null, 2)) } catch (e) {}
}

// ── Proxy Rotator ─────────────────────────────────────────────────────────────
// Servidor HTTP CONNECT local que distribui requisições pelos proxies do pool,
// garantindo exclusividade simultânea e ordem aleatória (sem repetição sequencial).

const ROTATOR_PORT = 9991

const rotatorState = {
  active: new Map(),   // connId -> proxyUrl  (túneis CONNECT abertos)
  history: [],         // proxies usados recentemente (evita repetição sequencial)
  counter: 0,
}

function pickRotatedProxy() {
  const proxies = loadProxies()
  if (!proxies.length) return null

  const activeSet  = new Set(rotatorState.active.values())
  const window     = Math.max(1, Math.floor(proxies.length / 2))
  const recentSet  = new Set(rotatorState.history.slice(-window))

  // Prioridade 1: não está ativo E não foi usado recentemente
  let pool = proxies.filter(p => !activeSet.has(p) && !recentSet.has(p))
  // Prioridade 2: não está ativo (ignora histórico)
  if (!pool.length) pool = proxies.filter(p => !activeSet.has(p))
  // Fallback: todos estão ativos — pega qualquer um aleatório
  if (!pool.length) pool = [...proxies]

  // Fisher-Yates shuffle → evita padrão sequencial
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]]
  }
  const chosen = pool[0]

  rotatorState.history.push(chosen)
  if (rotatorState.history.length > proxies.length * 4) {
    rotatorState.history.splice(0, proxies.length)
  }
  return chosen
}

let proxyRotatorServer = null

function startProxyRotator() {
  if (proxyRotatorServer) return

  const rotator = http.createServer()

  rotator.on('connect', (req, clientSocket, head) => {
    const connId = ++rotatorState.counter
    const cleanup = () => rotatorState.active.delete(connId)

    // ── Sem proxy: conexão direta ────────────────────────────────────────────
    function directConnect() {
      const [host, portStr] = req.url.split(':')
      const port = parseInt(portStr) || 443
      const srv = net.connect(port, host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-agent: CRM-Rotator/1.0\r\n\r\n')
        if (head?.length) srv.write(head)
        srv.pipe(clientSocket, { end: false })
        clientSocket.pipe(srv, { end: false })
      })
      srv.on('error', () => { try { clientSocket.destroy() } catch (_) {} })
      clientSocket.on('error', () => { try { srv.destroy() } catch (_) {} })
      clientSocket.on('close', cleanup)
    }

    const proxy = pickRotatedProxy()
    if (!proxy) { directConnect(); return }

    const parsed = parseProxy(proxy)
    // SOCKS não suportado no modo CONNECT (Chrome passa o protocolo via --proxy-server)
    if (!parsed || parsed.server.match(/^socks/i)) {
      directConnect(); return
    }

    rotatorState.active.set(connId, proxy)
    console.log(`[Rotator] #${connId} → ${req.url} via ${proxy}`)

    const upUrl  = new URL(parsed.server)
    const upPort = parseInt(upUrl.port) || 8080
    const upHost = upUrl.hostname

    // ── Conecta ao proxy upstream ────────────────────────────────────────────
    const upstream = net.connect(upPort, upHost)

    upstream.on('connect', () => {
      let cmd = `CONNECT ${req.url} HTTP/1.1\r\nHost: ${req.url}\r\n`
      if (parsed.auth) {
        const b64 = Buffer.from(`${parsed.auth.username}:${parsed.auth.password}`).toString('base64')
        cmd += `Proxy-Authorization: Basic ${b64}\r\n`
      }
      cmd += '\r\n'
      upstream.write(cmd)

      // Lê a resposta do upstream (até \r\n\r\n)
      let headerBuf = Buffer.alloc(0)
      const onData = (chunk) => {
        headerBuf = Buffer.concat([headerBuf, chunk])
        const end = headerBuf.indexOf('\r\n\r\n')
        if (end === -1) return
        upstream.removeListener('data', onData)

        const headerStr  = headerBuf.slice(0, end).toString()
        const remainder  = headerBuf.slice(end + 4)

        if (headerStr.includes(' 200 ')) {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\nProxy-agent: CRM-Rotator/1.0\r\n\r\n')
          if (head?.length) upstream.write(head)
          if (remainder.length) clientSocket.write(remainder)
          upstream.pipe(clientSocket, { end: false })
          clientSocket.pipe(upstream, { end: false })
          upstream.on('close', cleanup); upstream.on('error', cleanup)
          clientSocket.on('close', cleanup); clientSocket.on('error', cleanup)
        } else {
          cleanup()
          console.warn(`[Rotator] #${connId} rejeitado: ${headerStr.split('\r\n')[0]}`)
          try { clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); clientSocket.destroy() } catch (_) {}
          upstream.destroy()
        }
      }
      upstream.on('data', onData)
    })

    upstream.on('error', (e) => {
      cleanup()
      console.error(`[Rotator] #${connId} erro upstream (${proxy}): ${e.message}`)
      try { clientSocket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n'); clientSocket.destroy() } catch (_) {}
    })
    clientSocket.on('error', () => { cleanup(); try { upstream.destroy() } catch (_) {} })
    clientSocket.on('close', () => { cleanup(); try { upstream.destroy() } catch (_) {} })
  })

  rotator.on('request', (_req, res) => {
    res.writeHead(405); res.end('Use HTTPS/CONNECT')
  })

  rotator.listen(ROTATOR_PORT, '127.0.0.1', () => {
    console.log(`[ProxyRotator] Rotador em 127.0.0.1:${ROTATOR_PORT} — ${loadProxies().length} proxies no pool`)
  })
  rotator.on('error', (e) => {
    if (e.code === 'EADDRINUSE') console.warn(`[ProxyRotator] Porta ${ROTATOR_PORT} já em uso.`)
    else console.error('[ProxyRotator]', e.message)
  })

  proxyRotatorServer = rotator
}

// Converte proxy string para URL Chrome + credenciais separadas
function parseProxy(proxyStr) {
  if (!proxyStr) return null
  let url = proxyStr.trim()
  if (!url.match(/^(http|https|socks4|socks5):\/\//i)) url = 'http://' + url
  try {
    const parsed = new URL(url)
    const server = `${parsed.protocol}//${parsed.hostname}:${parsed.port}`
    const auth = parsed.username ? { username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password || '') } : null
    return { server, auth, raw: url }
  } catch (e) { return { server: url, auth: null, raw: url } }
}

// ── Chip registry ─────────────────────────────────────────────────────────────

function loadRegistry() {
  try {
    if (fs.existsSync(REGISTRY_FILE)) {
      const raw = JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8'))
      return raw.map(item => typeof item === 'string' ? { id: item, temperature: 'frio', proxy: null } : item)
    }
  } catch (e) {}
  return []
}

function saveRegistry() {
  const data = Object.entries(chipSessions).map(([id, s]) => ({
    id, temperature: s.temperature || 'frio', proxy: s.proxy || null
  }))
  try { fs.writeFileSync(REGISTRY_FILE, JSON.stringify(data, null, 2)) } catch (e) {}
}

function loadCampaigns() {
  try { if (fs.existsSync(CAMPAIGNS_FILE)) return JSON.parse(fs.readFileSync(CAMPAIGNS_FILE, 'utf8')) } catch (e) {}
  return []
}

function saveCampaign(record) {
  try {
    const list = loadCampaigns()
    list.unshift(record)           // newest first
    if (list.length > 100) list.splice(100) // keep last 100
    fs.writeFileSync(CAMPAIGNS_FILE, JSON.stringify(list, null, 2))
  } catch (e) { console.error('[Campaigns] Save error:', e.message) }
}

// ── Autobot persistence ───────────────────────────────────────────────────────

const AUTOBOT_FILE = persistentFile('autobot_rules.json')
const DEFAULT_AUTOBOT = {
  active: false, rules: [],
  workingHours: { enabled: false, start: '08:00', end: '18:00', days: [1, 2, 3, 4, 5] },
  antiSpamMinutes: 60, aiEnabled: false, escalationWord: 'atendente', pausedContacts: []
}

function loadAutoBotData() {
  try { if (fs.existsSync(AUTOBOT_FILE)) return { ...DEFAULT_AUTOBOT, ...JSON.parse(fs.readFileSync(AUTOBOT_FILE, 'utf8')) } } catch (e) {}
  return { ...DEFAULT_AUTOBOT }
}

function saveAutoBotData(data) {
  try { fs.writeFileSync(AUTOBOT_FILE, JSON.stringify(data, null, 2)) } catch (e) {}
}

let autoBotData = loadAutoBotData()
const contactBotState = {}
const responseStats = { totalResponses: 0, responses: [], lastResponseAt: null }
const metaResponseStats = { responses: [] }  // Meta inbound msgs for blast engagement

// ── Helpers ───────────────────────────────────────────────────────────────────

function getChipsList() {
  return Object.entries(chipSessions).map(([id, c]) => ({
    id, status: c.status, number: c.number || null,
    isReady: c.isReady || false, reconnectAttempts: c.reconnectAttempts || 0,
    qr: c.qr || null, errorMsg: c.errorMsg || null,
    temperature: c.temperature || 'frio',
    proxy: c.proxy || null,
    timelockUntil: c.timelockUntil && c.timelockUntil > Date.now() ? c.timelockUntil : null,
  }))
}

// Checa o bloqueio 463 de cada chip conectado a cada 5 min (e logo após
// ficar pronto) pra o aviso aparecer em Canais sem precisar tentar enviar.
async function refreshChipTimelocks() {
  let changed = false
  for (const id of Object.keys(chipSessions)) {
    const s = chipSessions[id]
    if (!s?.isReady || !s.client) continue
    const before = s.timelockUntil || null
    await getChipTimelock(id, { maxAgeMs: 0 })
    if ((s.timelockUntil || null) !== before) changed = true
  }
  if (changed) broadcastChipsStatus()
}
setInterval(() => { refreshChipTimelocks().catch(() => {}) }, 5 * 60 * 1000)

function broadcastChipsStatus() {
  broadcast('chips_status', getChipsList())
}

function formatNumber(num) {
  let n = String(num).replace(/\D/g, '')
  if (!n.startsWith('55') && n.length <= 11) n = '55' + n
  if (!n.endsWith('@c.us') && !n.endsWith('@g.us')) n += '@c.us'
  return n
}

// ── Chip initialization ───────────────────────────────────────────────────────

function findChromePath() {
  const candidates = [
    // Variável de ambiente (Docker/servidor)
    process.env.PUPPETEER_EXECUTABLE_PATH,
    // Linux (Docker/servidor)
    '/usr/bin/google-chrome-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    // Windows
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? process.env.LOCALAPPDATA + '\\Google\\Chrome\\Application\\chrome.exe' : null,
    'C:\\Program Files\\Chromium\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean)
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p } catch (e) {}
  }
  return null
}

// ─── Versão do WhatsApp Web usada pelos Chips ─────────────────────────────
// Desde 23/11/2026 o web.whatsapp.com passou a servir, pra quem não está
// logado, uma página "deslogada" enxuta (<html id="whatsapp-web-logged-out">,
// ~185 KB) que NÃO carrega o app de verdade — window.require('WAWebSocketModel')
// fica null e o whatsapp-web.js quebra com "Cannot read properties of null
// (reading 'Socket')" ao iniciar qualquer chip. Em vez de deixar o Chrome
// carregar a página ao vivo, servimos o HTML do build mais novo que ainda é o
// app completo (<html id="whatsapp-web">), tirado do registro público
// wppconnect-team/wa-version (o mesmo que o whatsapp-web.js documenta pra
// webVersionCache remoto). Quando o WhatsApp voltar a servir o app completo,
// o build mais novo do registro volta a ser escolhido sozinho.
// WWEBJS_WEB_VERSION no .env força um build específico.
const WA_VERSION_REGISTRY = 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main'
const WA_WEB_VERSION_TTL_MS = 3 * 60 * 60 * 1000
let _waWebVersionCache = null // { version, at }
let _waWebVersionPending = null

async function isFullAppBuild(version) {
  const { data } = await axios.get(`${WA_VERSION_REGISTRY}/html/${version}.html`, { timeout: 20000, responseType: 'text' })
  const html = String(data || '')
  const rootId = (html.match(/<html[^>]*\sid="([^"]+)"/) || [])[1]
  return rootId === 'whatsapp-web' && html.length > 500000
}

async function resolveWaWebVersion() {
  if (process.env.WWEBJS_WEB_VERSION) return process.env.WWEBJS_WEB_VERSION
  if (_waWebVersionCache && Date.now() - _waWebVersionCache.at < WA_WEB_VERSION_TTL_MS) return _waWebVersionCache.version
  if (_waWebVersionPending) return _waWebVersionPending
  _waWebVersionPending = (async () => {
    try {
      const { data } = await axios.get(`${WA_VERSION_REGISTRY}/versions.json`, { timeout: 20000 })
      const now = Date.now()
      const candidates = (data?.versions || [])
        .filter(v => v?.version && !v.beta && (!v.expire || Date.parse(v.expire) > now))
        .sort((a, b) => Date.parse(b.released) - Date.parse(a.released))
        .slice(0, 25)
      for (const v of candidates) {
        try {
          if (await isFullAppBuild(v.version)) {
            _waWebVersionCache = { version: v.version, at: Date.now() }
            console.log(`[Chips] WhatsApp Web fixado no build ${v.version} (último app completo do registro)`)
            return v.version
          }
        } catch (_) { /* tenta o próximo */ }
      }
      console.warn('[Chips] Nenhum build "app completo" encontrado no registro — usando página ao vivo')
    } catch (e) {
      console.warn('[Chips] Falha ao consultar registro de versões do WhatsApp Web:', e.message)
    } finally {
      _waWebVersionPending = null
    }
    return _waWebVersionCache?.version || null // último bom conhecido, mesmo vencido
  })()
  return _waWebVersionPending
}

async function initChip(chipId) {
  let Client, LocalAuth
  try {
    const wa = require('whatsapp-web.js')
    Client = wa.Client
    LocalAuth = wa.LocalAuth
  } catch (e) {
    console.warn('[Chips] whatsapp-web.js não instalado. Execute npm install no backend.')
    if (chipSessions[chipId]) {
      chipSessions[chipId].status = 'error'
      chipSessions[chipId].errorMsg = 'whatsapp-web.js não instalado'
      broadcastChipsStatus()
    }
    return
  }

  let qrcode
  try { qrcode = require('qrcode') } catch (e) { qrcode = null }

  if (!chipSessions[chipId]) {
    chipSessions[chipId] = { client: null, status: 'connecting', number: null, isReady: false, reconnectAttempts: 0, qr: null }
  } else {
    chipSessions[chipId].status = 'connecting'
    chipSessions[chipId].isReady = false
    chipSessions[chipId].qr = null
  }
  broadcastChipsStatus()

  // Remove TODOS os locks do Chrome antes de iniciar (evita erro de singleton após reinício)
  try {
    const { execSync } = require('child_process')
    execSync('find /app/.wwa_sessions -name "Singleton*" -delete 2>/dev/null || true', { stdio: 'ignore' })
    console.log(`[Chip ${chipId}] Locks do Chrome removidos`)
  } catch (_) {}

  // Service Worker salvo no perfil é só cache de assets (o login fica no
  // IndexedDB/Local Storage). Um SW registrado pela página "deslogada" nova
  // do WhatsApp (ver resolveWaWebVersion) intercepta a navegação pra
  // web.whatsapp.com e nunca responde — o chip ficava preso até o timeout de
  // 90s ("Navigating frame was detached"). Apagar força um SW limpo.
  try {
    fs.rmSync(path.join(__dirname, '.wwa_sessions', `session-${chipId}`, 'Default', 'Service Worker'), { recursive: true, force: true })
  } catch (_) {}

  const chromePath = findChromePath()
  const puppeteerArgs = {
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-gpu',
      '--no-first-run',
      '--no-zygote',
      '--disable-single-instance',
      '--disable-blink-features=AutomationControlled',
      '--disable-features=site-per-process',
      '--window-size=1280,720',
    ],
    ignoreDefaultArgs: ['--enable-automation'],
  }
  if (chromePath) {
    puppeteerArgs.executablePath = chromePath
    console.log(`[Chip ${chipId}] Usando Chrome em: ${chromePath}`)
  }

  // Rotação de proxies via servidor local (9991) — cada requisição recebe proxy diferente
  if (loadProxies().length > 0) {
    puppeteerArgs.args.push(`--proxy-server=http://127.0.0.1:${ROTATOR_PORT}`)
    chipSessions[chipId].proxy = `rotador:${ROTATOR_PORT}`
    console.log(`[Chip ${chipId}] Usando rotador de proxies (porta ${ROTATOR_PORT})`)
  } else {
    chipSessions[chipId].proxy = null
  }

  try {
    const webVersion = await resolveWaWebVersion()
    const client = new Client({
      authStrategy: new LocalAuth({ clientId: chipId, dataPath: path.join(__dirname, '.wwa_sessions') }),
      puppeteer: puppeteerArgs,
      ...(webVersion ? {
        webVersion,
        webVersionCache: { type: 'remote', remotePath: `${WA_VERSION_REGISTRY}/html/{version}.html`, strict: false },
      } : {}),
    })

    chipSessions[chipId].client = client

    client.on('qr', async (qr) => {
      let qrUrl = `data:text/plain,${qr}`
      if (qrcode) {
        try { qrUrl = await qrcode.toDataURL(qr) } catch (e) {}
      }
      chipSessions[chipId].status = 'qr'
      chipSessions[chipId].qr = qrUrl  // ← persiste o QR no estado
      broadcast('chip_qr', { chipId, qr: qrUrl })
      broadcastChipsStatus()
    })

    client.on('ready', async () => {
      chipSessions[chipId].isReady = true
      chipSessions[chipId].status = 'connected'
      chipSessions[chipId].reconnectAttempts = 0
      chipSessions[chipId].qr = null  // limpa QR após autenticação
      try { chipSessions[chipId].number = client.info?.wid?.user || null } catch (e) {}
      broadcastChipsStatus()
      broadcast('chip_ready', { chipId, number: chipSessions[chipId].number })
      console.log(`[Chip ${chipId}] Ready — ${chipSessions[chipId].number}`)
      setTimeout(() => { refreshChipTimelocks().catch(() => {}) }, 20000)
    })

    client.on('disconnected', (reason) => {
      console.warn(`[Chip ${chipId}] Disconnected — reason: ${reason}`)
      chipSessions[chipId].isReady = false
      chipSessions[chipId].status = 'disconnected'
      broadcastChipsStatus()
      broadcast('chip_disconnected', { chipId, reason })
      scheduleChipReconnect(chipId)
    })

    client.on('auth_failure', () => {
      chipSessions[chipId].status = 'auth_failure'
      chipSessions[chipId].isReady = false
      broadcastChipsStatus()
    })

    client.on('message_ack', (msg, ack) => {
      const msgId = extractMsgId(msg)
      if (msg.fromMe && msgId) {
        const remote = (typeof msg?.id === 'object' ? msg.id.remote : null) || msg?.to || null
        resolveSendAck(chipId, remote, msgId)
        applyCampaignAck(msgId, ack)
      }

      chipCampaignState.tickMonitor.recordAck(ack)
      const summary = chipCampaignState.tickMonitor.getSummary()
      broadcast('tick_update', { ack, msgId, ...summary })
      if (summary.riskLevel === 'CRITICO') {
        broadcast('ban_alert', { level: 'CRITICO', message: '⚠️ RISCO CRÍTICO! Taxa de entrega baixíssima. Pause a campanha!' })
      }
      // Atualiza status visual da mensagem no CRM
      const ackStatusMap = { '-1': 'failed', '1': 'sent', '2': 'delivered', '3': 'read' }
      const status = ackStatusMap[String(ack)]
      console.log(`[Chip ${chipId}] message_ack ack=${ack} status=${status} id=${msgId}`)
      if (status && msgId) broadcast('chip_ack', { msgId, status })
    })

    client.on('message', (msg) => {
      handleIncomingChipMessage(client, msg, chipId).catch(e => console.error('[Autobot] Error:', e.message))
    })

    // Se proxy tem autenticação, aplica antes da navegação
    if (chipSessions[chipId]?.proxyAuth) {
      const auth = chipSessions[chipId].proxyAuth
      client.on('browser_created', async () => {
        try {
          const pages = await client.pupBrowser.pages()
          for (const page of pages) await page.authenticate(auth).catch(() => {})
        } catch (e) {}
      })
    }

    console.log(`[Chip ${chipId}] Inicializando Chrome...`)

    // Timeout: se demorar mais de 90s sem QR/ready → erro visível
    const initTimeout = setTimeout(() => {
      if (chipSessions[chipId] && (chipSessions[chipId].status === 'connecting' || chipSessions[chipId].status === 'init')) {
        console.warn(`[Chip ${chipId}] Timeout na inicialização (90s)`)
        chipSessions[chipId].status = 'error'
        chipSessions[chipId].errorMsg = 'Timeout (90s) — o WhatsApp Web não respondeu. Clique em Reconectar.'
        chipSessions[chipId].qr = null
        broadcastChipsStatus()
        try { client.destroy() } catch (_) {}
      }
    }, 90 * 1000)

    client.once('qr', () => { clearTimeout(initTimeout); console.log(`[Chip ${chipId}] QR gerado`) })
    client.once('ready', () => clearTimeout(initTimeout))
    client.once('auth_failure', () => clearTimeout(initTimeout))

    await client.initialize()
  } catch (e) {
    console.error(`[Chip ${chipId}] Error:`, e.message)
    if (chipSessions[chipId]) {
      chipSessions[chipId].status = 'error'
      chipSessions[chipId].errorMsg = e.message
      chipSessions[chipId].qr = null
    }
    broadcastChipsStatus()
    // Nunca reagenda aqui — só o evento 'disconnected' dispara reconexão.
  }
}

function scheduleChipReconnect(chipId) {
  if (!chipSessions[chipId]) return
  chipSessions[chipId].reconnectAttempts = (chipSessions[chipId].reconnectAttempts || 0) + 1
  const delay = Math.min(chipSessions[chipId].reconnectAttempts * 10000, 60000)
  console.log(`[Chip ${chipId}] Reconnecting in ${delay / 1000}s`)
  setTimeout(async () => {
    if (chipSessions[chipId] && !chipSessions[chipId].isReady) {
      try { if (chipSessions[chipId].client) await chipSessions[chipId].client.destroy() } catch (e) {}
      chipSessions[chipId].client = null
      initChip(chipId)
    }
  }, delay)
}

// ── Round-robin chip selector ─────────────────────────────────────────────────
// Rotação estrita: nunca usa o mesmo chip duas vezes seguidas.
// allowedIds: chips selecionados para esta campanha (em ordem fixa).
// lastUsedId: ID do chip usado no envio anterior — será pulado.

function getNextReadyChipFrom(allowedIds, lastUsedId) {
  // Filtra apenas chips prontos dentro da lista permitida
  const readyIds = allowedIds.filter(id => chipSessions[id]?.isReady && chipSessions[id]?.client)
  if (readyIds.length === 0) return null

  // Com apenas 1 chip disponível, usa ele independentemente
  if (readyIds.length === 1) {
    const id = readyIds[0]
    return { id, client: chipSessions[id].client, proxy: chipSessions[id].proxy || null }
  }

  // Avança para o próximo chip após o último usado (nunca repete)
  const lastIdx = lastUsedId != null ? readyIds.indexOf(lastUsedId) : -1
  const nextIdx = (lastIdx + 1) % readyIds.length
  const id = readyIds[nextIdx]
  return { id, client: chipSessions[id].client, proxy: chipSessions[id].proxy || null }
}

// ── Bloqueio "reach-out timelock" do WhatsApp (erro 463) ──────────────────────
// O WhatsApp pode bloquear temporariamente uma conta de INICIAR conversas a
// partir de aparelhos conectados (enforcement_type RESTRICT_ALL_COMPANIONS) —
// o celular continua funcionando, mas tudo que sai pelo WhatsApp Web (= o
// CRM) é aceito localmente e recusado pelo servidor segundos depois (ack -1,
// "Nack error code 463"). Em modo HIDDEN o WhatsApp nem mostra aviso. Visto em
// 25/11/2026 no chip2, ~5h de bloqueio. O próprio WhatsApp Web guarda o
// estado (WAWebReachoutTimelockUtils + chave WAReachoutTimelockState em
// model-storage/user-prefs) — lemos de lá antes de enviar, em vez de queimar a
// lista de contatos num chip que não consegue entregar nada.
const chipTimelockCache = new Map() // chipId -> { locked, endsAt, at }

function fmtBrTime(ms) {
  const d = new Date(ms)
  const sameDay = d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' }) === new Date().toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo' })
  const hm = d.toLocaleTimeString('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit' })
  return sameDay ? hm : `${d.toLocaleDateString('pt-BR', { timeZone: 'America/Sao_Paulo', day: '2-digit', month: '2-digit' })} ${hm}`
}

async function getChipTimelock(chipId, { maxAgeMs = 30000 } = {}) {
  const cached = chipTimelockCache.get(chipId)
  if (cached && Date.now() - cached.at < maxAgeMs) return cached
  const client = chipSessions[chipId]?.client
  let info = { locked: false, endsAt: null, at: Date.now() }
  try {
    const r = await withTimeout(client.pupPage.evaluate(async () => {
      let U; try { U = window.require('WAWebReachoutTimelockUtils') } catch (e) { return null }
      if (!U) return null
      const locked = !!U.isUserReachoutTimelocked?.()
      let endsAt = null, type = null
      await new Promise(done => {
        const rq = indexedDB.open('model-storage'); rq.onerror = () => done()
        rq.onsuccess = () => {
          const db = rq.result
          try {
            const g = db.transaction('user-prefs', 'readonly').objectStore('user-prefs').get(U.REACHOUT_TIMELOCK_IDB_KEY || 'WAReachoutTimelockState')
            g.onsuccess = () => { const v = g.result?.value; endsAt = v?.time_enforcement_ends || null; type = v?.enforcement_type || null; db.close(); done() }
            g.onerror = () => { db.close(); done() }
          } catch (e) { db.close(); done() }
        }
      })
      return { locked, endsAt, type }
    }), 8000, 'timeout timelock')
    if (r) {
      const stillValid = !r.endsAt || r.endsAt > Date.now()
      info = { locked: r.locked && stillValid, endsAt: r.endsAt, type: r.type, at: Date.now() }
    }
  } catch (_) { /* sem como checar — não bloqueia o envio por isso */ }
  chipTimelockCache.set(chipId, info)
  if (chipSessions[chipId]) chipSessions[chipId].timelockUntil = info.locked ? info.endsAt : null
  return info
}

function timelockMessage(chipId, info) {
  const until = info?.endsAt ? ` até ${fmtBrTime(info.endsAt)}` : ''
  return `Chip ${chipId} bloqueado temporariamente pelo WhatsApp pra iniciar conversas${until} (erro 463 — "reach-out timelock"). O celular do chip funciona, mas mensagens enviadas pelo CRM são recusadas.`
}

// ── Send helpers ──────────────────────────────────────────────────────────────

// Extrai o id serializado de uma mensagem do whatsapp-web.js. Dependendo da
// versão/formato da sessão (ex: contas com LID), msg.id pode vir como:
// - a própria string serializada (sem wrapper)
// - um objeto com _serialized já pronto
// - um objeto só com { fromMe, remote, id } (sem _serialized) — nesse caso
//   remonta manualmente no mesmo formato que o WhatsApp usa: "fromMe_remote_id"
function idPartsToSerialized(idObj) {
  if (!idObj || typeof idObj.fromMe !== 'boolean' || !idObj.remote || !idObj.id) return null
  return `${idObj.fromMe}_${idObj.remote}_${idObj.id}`
}
function extractMsgId(msg) {
  const id = msg?.id
  if (typeof id === 'string') return id
  if (id?._serialized) return id._serialized
  const fromParts = idPartsToSerialized(id)
  if (fromParts) return fromParts
  const dataId = msg?._data?.id
  if (typeof dataId === 'string') return dataId
  if (dataId?._serialized) return dataId._serialized
  return idPartsToSerialized(dataId)
}

// Não retenta: client.sendMessage() dispara o envio de verdade dentro da
// página antes de a promise resolver — se a promise rejeitar por um erro
// transitório de puppeteer/página (frame destruído, sessão fechada), o
// envio pode já ter saído mesmo assim. Retentar nesses casos arrisca mandar
// a MESMA mensagem de novo pro contato (visto na prática: 3 bolhas de texto
// idêntico, cada uma com tique de "enviado" próprio — 3 envios reais, não
// só uma duplicata visual). Melhor deixar o erro aparecer e o usuário
// decidir se reenvia manualmente.
async function sendChipText(client, chatId, text) {
  return await client.sendMessage(chatId, text)
}

// Timeout: sem isso, se a página/puppeteer travar bem no meio da checagem do
// número ou da abertura do chat, o await nunca resolve nem rejeita — a
// campanha inteira fica parada nesse contato pra sempre.
function withTimeout(promise, ms, message) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms)),
  ])
}

// Resolve o número pro JID de verdade que o WhatsApp usa pra esse contato E
// garante que a conversa foi iniciada de verdade ANTES de enviar.
// client.sendMessage() sozinho NÃO garante isso pra um contato sem
// histórico (bug/limitação documentada da biblioteca, confirmada no
// código-fonte: sendMessage chama WWebJS.getChat, que cria o chat
// internamente, mas isso nem sempre é suficiente pra estabelecer a sessão de
// verdade com um contato novo — visto na prática: funciona pra quem já tem
// conversa ativa, falha silenciosamente pra número novo).
// client.interface.openChatWindow() dispara o MESMO comando interno que o
// WhatsApp Web usa quando você clica num contato novo e abre a conversa
// manualmente (WAWebCmd.Cmd.openChatBottom) — roda isso antes de enviar pra
// replicar o fluxo manual que funciona.
async function resolveChatId(client, to, timeoutMs = 10000) {
  if (to.includes('@')) return to
  const formatted = formatNumber(to)
  let lookupFailed = false
  let vid = null
  try {
    vid = await withTimeout(client.getNumberId(formatted), timeoutMs, 'timeout getNumberId')
  } catch (e) {
    lookupFailed = true
  }
  if (!vid && !lookupFailed) throw new Error('Esse número não tem WhatsApp (confirmado antes do envio).')
  const chatId = vid ? vid._serialized : formatted
  try { await withTimeout(client.interface.openChatWindow(chatId), timeoutMs, 'timeout openChatWindow') } catch (e) { /* melhor esforço — segue pro envio mesmo assim */ }
  return chatId
}

// client.sendMessage() às vezes resolve sem devolver o objeto da mensagem
// (observado em sessões com LID), sem lançar erro — a mensagem é enviada de
// verdade, só não temos o id na hora. Como fallback, esperamos pelo próprio
// evento message_ack dessa conversa (que sempre chega com o id certo, ~200-
// 300ms depois) em vez de tentar buscar de volta no chat.
//
// Importante: o ack pode chegar muito rápido — mais rápido do que o tempo
// entre o sendMessage() resolver e o código chamar a espera. Por isso a
// escuta precisa ser registrada ANTES de enviar (registerPendingAck), não
// depois de descobrir que o id veio vazio.
const pendingSendAcks = new Map() // `${chipId}:${chatId}` -> resolve(msgId)

function registerPendingAck(chipId, chatId, timeoutMs = 4000) {
  const key = `${chipId}:${chatId}`
  let resolveFn
  const promise = new Promise(resolve => { resolveFn = resolve })
  const timer = setTimeout(() => {
    if (pendingSendAcks.get(key) === entry) pendingSendAcks.delete(key)
    resolveFn(null)
  }, timeoutMs)
  const entry = (id) => { clearTimeout(timer); pendingSendAcks.delete(key); resolveFn(id) }
  pendingSendAcks.set(key, entry)
  return {
    promise,
    cancel: () => { clearTimeout(timer); if (pendingSendAcks.get(key) === entry) pendingSendAcks.delete(key) },
  }
}

function resolveSendAck(chipId, chatId, msgId) {
  if (!chatId || !msgId) return
  const key = `${chipId}:${chatId}`
  const resolve = pendingSendAcks.get(key)
  if (resolve) resolve(msgId)
}

// ── Humanization ──────────────────────────────────────────────────────────────

const openingPhrases = [
  'Oi, tudo bem?', 'Olá! Tudo certo?', 'E aí, como vai?', 'Oi! Espero que esteja bem.',
  'Bom dia! 😊', 'Boa tarde!', 'Boa noite!', 'Oi! 👋', 'Olá! 😊', 'E aí! Tudo na paz?'
]

// Substitui {{name}}, {{1}}, {{cidade}}, etc. no template
function applyVars(text, contact) {
  const name = typeof contact === 'string' ? contact : (contact?.name || '')
  const vars = (typeof contact === 'object' && contact?.vars) ? contact.vars : {}
  let msg = text
  if (name) msg = msg.replace(/\{\{name\}\}/gi, name).replace(/\{name\}/gi, name)
  for (const [k, v] of Object.entries(vars)) {
    const escaped = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    msg = msg.replace(new RegExp(`\\{\\{${escaped}\\}\\}`, 'gi'), String(v ?? ''))
  }
  return msg
}

// Tira do sorteio as saudações que não combinam com o horário de Brasília
// ("Boa noite!" às 9h entrega na hora que é disparo automático). Se o pool
// escolhido só tiver saudações fora de hora, cai nas neutras.
function greetingsForNow(pool) {
  const hour = Number(new Intl.DateTimeFormat('en-US', { hour: 'numeric', hourCycle: 'h23', timeZone: 'America/Sao_Paulo' }).format(new Date()))
  const period = hour >= 5 && hour < 12 ? 'dia' : hour >= 12 && hour < 18 ? 'tarde' : 'noite'
  const fits = g => {
    const s = String(g).toLowerCase()
    if (/bom dia/.test(s)) return period === 'dia'
    if (/boa tarde/.test(s)) return period === 'tarde'
    if (/boa noite/.test(s)) return period === 'noite'
    return true
  }
  const ok = pool.filter(fits)
  return ok.length ? ok : openingPhrases.filter(fits)
}

// Mensagem que já abre com cumprimento ("Oi {{name}}, tudo bem?") não ganha
// outro na frente — senão saía "E aí! Tudo na paz?\n\nOi Higor, tudo bem?".
const STARTS_WITH_GREETING = /^[\s\p{Emoji_Presentation}]*(oi+|ol[aá]|e a[ií]|opa|eai|hey|hello|bom dia|boa tarde|boa noite|tudo bem|tudo certo)(?!\p{L})/iu

function humanizeBasic(text, contact, greetingPool) {
  if (!text) return 'Olá!'
  if (STARTS_WITH_GREETING.test(String(text))) return applyVars(text, contact)
  const pool = greetingsForNow((Array.isArray(greetingPool) && greetingPool.length > 0) ? greetingPool : openingPhrases)
  const msg = applyVars(text, contact)
  return `${pool[Math.floor(Math.random() * pool.length)]}\n\n${msg}`
}

// Humanização com IA = mesmo motor validado do disparo Wuzapi
// (createTemplateSpinner em campaignVars.js): a IA reescreve o TEMPLATE com os
// {{marcadores}} ainda intactos — nunca vê nome/valores reais — e cada versão
// só é aceita se mantiver as mesmas variáveis, números e links do original
// (senão é descartada e volta o texto padrão). As variáveis só são
// resolvidas depois, pro contato da vez. Antes isso chamava um modelo do Groq
// já descontinuado (toda chamada falhava e caía no humanizeBasic) e mandava a
// mensagem JÁ resolvida pra IA, que podia mexer em nome/valores.
async function humanizeWithAI(text, contact, _tone = 'amigavel', greetingPool, spinner) {
  const s = spinner || createTemplateSpinner(text || '')
  const r = await s.next()
  return { text: humanizeBasic(r.text, contact, greetingPool), ok: r.ok, reason: r.reason }
}

// Erros de "a página do WhatsApp Web recarregou no meio da operação" — comum
// logo depois de escanear o QR (o WhatsApp recarrega pra sincronizar) e em
// auto-update. Não é falha do número: vale esperar estabilizar e tentar de novo.
const TRANSIENT_PAGE_ERR = /Execution context was destroyed|Target closed|frame was detached|Session closed|Cannot find context|detached Frame/i

async function waitChipPageStable(client, timeoutMs = 60000) {
  const end = Date.now() + timeoutMs
  let okStreak = 0
  while (Date.now() < end) {
    try {
      const ok = await withTimeout(client.pupPage.evaluate(() =>
        !!window.WWebJS && window.require?.('WAWebSocketModel')?.Socket?.state === 'CONNECTED'), 5000, 'timeout')
      okStreak = ok ? okStreak + 1 : 0
      if (okStreak >= 2) return true
    } catch (_) { okStreak = 0 }
    await sleep(2000)
  }
  return false
}

// Se a página recarregou durante o sendMessage, a mensagem pode ter saído
// mesmo assim — confere no chat antes de reenviar, pra não duplicar.
async function wasSentAfter(client, chatId, text, sinceMs) {
  try {
    const chat = await withTimeout(client.getChatById(chatId), 10000, 'timeout getChatById')
    const msgs = await withTimeout(chat.fetchMessages({ limit: 5 }), 10000, 'timeout fetchMessages')
    const want = String(text || '').trim()
    return msgs.some(m => m.fromMe && String(m.body || '').trim() === want && m.timestamp * 1000 >= sinceMs - 5000)
  } catch (_) {
    return false
  }
}

// ── Chip Campaign ─────────────────────────────────────────────────────────────

// Confirmação real de entrega das mensagens de campanha. client.sendMessage()
// resolver só quer dizer que o WhatsApp Web ACEITOU a mensagem localmente — o
// servidor do WhatsApp ainda pode recusar segundos depois (ack -1, a bolha
// fica com "!" vermelho). Antes a campanha marcava "sucesso" na hora e
// ignorava o ack: aparecia como enviado/entregue sem ter chegado nada, e o
// relatório nunca saía de ack 1 (coluna Entregues sempre zerada).
const campaignMsgIndex = new Map() // msgId -> { result, campaignId }
const savedCampaignAckQueue = new Map() // campaignId -> Map(msgId -> {status,error,ack})
let savedCampaignAckTimer = null

function trackCampaignMsg(msgId, result, campaignId) {
  if (!msgId) return
  campaignMsgIndex.set(msgId, { result, campaignId })
  if (campaignMsgIndex.size > 20000) campaignMsgIndex.delete(campaignMsgIndex.keys().next().value)
}

const CAMPAIGN_ACK_FAIL_MSG = 'O WhatsApp recusou a mensagem depois do envio (ack -1) — não chegou no contato. Normalmente é bloqueio temporário do chip pra iniciar conversas (erro 463).'

function countCampaignResults(results) {
  let success = 0, failed = 0
  for (const r of results) { if (r.status === 'success') success++; else if (r.status === 'failed') failed++ }
  return { success, failed }
}

function applyCampaignAck(msgId, ack) {
  const ref = campaignMsgIndex.get(msgId)
  if (!ref) return
  const r = ref.result
  if (ack === -1) {
    if (r.status === 'failed') return
    r.status = 'failed'
    r.ack = -1
    r.error = CAMPAIGN_ACK_FAIL_MSG
    // Não chegou — libera o número pra poder reenviar numa próxima campanha
    // (senão ficava "⏭️ já enviado anteriormente").
    chipCampaignState.sentNumbers.delete(r.number)
    if (r.via) chipTimelockCache.delete(r.via) // força rechecar o bloqueio antes do próximo envio
    console.warn(`[Campanha] ${r.number} via ${r.via}: WhatsApp recusou a mensagem (ack -1) id=${msgId}`)
  } else if (typeof ack === 'number' && ack > (r.ack || 0) && r.status !== 'failed') {
    r.ack = ack
  } else {
    return
  }

  const live = chipCampaignState.currentCampaign && chipCampaignState.startedAt === ref.campaignId
  if (live) {
    broadcast('chip_campaign', { type: 'result', contact: r, ...countCampaignResults(chipCampaignState.results) })
    return
  }
  // Campanha já terminou e foi salva — atualiza o histórico (em lote, pra não
  // reescrever o arquivo a cada ack de uma campanha grande).
  if (!savedCampaignAckQueue.has(ref.campaignId)) savedCampaignAckQueue.set(ref.campaignId, new Map())
  savedCampaignAckQueue.get(ref.campaignId).set(msgId, { status: r.status, error: r.error, ack: r.ack })
  broadcast('chip_campaign', { type: 'ack_update', contact: r, campaignId: String(ref.campaignId) })
  if (!savedCampaignAckTimer) savedCampaignAckTimer = setTimeout(flushSavedCampaignAcks, 3000)
}

function flushSavedCampaignAcks() {
  savedCampaignAckTimer = null
  if (!savedCampaignAckQueue.size) return
  try {
    const list = loadCampaigns()
    for (const [campaignId, updates] of savedCampaignAckQueue) {
      const rec = list.find(c => c.id === String(campaignId))
      if (!rec) continue
      for (const rr of rec.results || []) {
        const u = rr.messageId && updates.get(rr.messageId)
        if (u) Object.assign(rr, u)
      }
      Object.assign(rec, countCampaignResults(rec.results || []))
    }
    savedCampaignAckQueue.clear()
    fs.writeFileSync(CAMPAIGNS_FILE, JSON.stringify(list, null, 2))
  } catch (e) { console.error('[Campaigns] Erro ao atualizar acks no histórico:', e.message) }
}

async function runChipCampaign(data) {
  const { contacts, messageTemplate, settings = {}, mediaData } = data
  chipCampaignState.results = []
  chipCampaignState.paused = false
  chipCampaignState.stopped = false
  chipCampaignState.currentCampaign = data
  let success = 0, failed = 0
  let lastSendAt = 0
  const campaignStartedAt = Date.now()
  chipCampaignState.startedAt = campaignStartedAt

  // Chips selecionados para esta campanha (fallback: todos os chips)
  const allChipIds = Object.keys(chipSessions)
  const selectedChipIds = Array.isArray(settings.selectedChipIds) && settings.selectedChipIds.length > 0
    ? settings.selectedChipIds.filter(id => allChipIds.includes(id))
    : allChipIds
  let lastUsedChipId = null

  // Batch delay state
  const bd = settings.batchDelay
  const batchEnabled = bd?.enabled && bd.everyMin > 0 && bd.pauseMin > 0
  let batchCount = 0
  let nextBatchAt = batchEnabled
    ? Math.floor(Math.random() * (Math.max(bd.everyMax, bd.everyMin) - bd.everyMin + 1)) + bd.everyMin
    : Infinity

  // Um spinner por campanha: nunca repete a mesma versão da mensagem.
  const spinner = settings.useAIHumanize ? createTemplateSpinner(messageTemplate || '') : null
  const lockedAnnounced = new Set()

  // Informa quais chips serão usados
  const readySelected = selectedChipIds.filter(id => chipSessions[id]?.isReady && chipSessions[id]?.client)
  broadcast('chip_campaign', {
    type: 'started',
    chips: readySelected,
    total: contacts.length,
  })

  for (let i = 0; i < contacts.length; i++) {
    if (chipCampaignState.stopped) break
    while (chipCampaignState.paused) await sleep(500)

    const contact = contacts[i]

    if (chipCampaignState.sentNumbers.has(contact.number)) {
      broadcast('chip_campaign', { type: 'skipped', number: contact.number, current: i + 1, total: contacts.length })
      continue
    }

    // Tira da rotação chip bloqueado pelo WhatsApp (erro 463) — se TODOS os
    // chips prontos estiverem bloqueados, pausa a campanha ANTES de gastar
    // este contato, em vez de "enviar" pro vazio a lista inteira.
    const readyNow = selectedChipIds.filter(id => chipSessions[id]?.isReady && chipSessions[id]?.client)
    const unlockedIds = []
    for (const id of readyNow) {
      const tl = await getChipTimelock(id)
      if (tl.locked) {
        if (!lockedAnnounced.has(id)) { lockedAnnounced.add(id); broadcast('chip_campaign', { type: 'chip_locked', chip: id, message: timelockMessage(id, tl) }) }
      } else {
        unlockedIds.push(id)
        lockedAnnounced.delete(id)
      }
    }
    if (readyNow.length > 0 && unlockedIds.length === 0) {
      chipCampaignState.paused = true
      const soonest = readyNow.map(id => chipTimelockCache.get(id)?.endsAt).filter(Boolean).sort((a, b) => a - b)[0]
      broadcast('chip_campaign', {
        type: 'paused',
        reason: `⛔ Todos os chips da campanha estão bloqueados pelo WhatsApp pra iniciar conversas${soonest ? ` (o primeiro libera às ${fmtBrTime(soonest)})` : ''} — erro 463. Campanha pausada sem gastar contatos; retome depois desse horário.`,
      })
      i-- // repete este mesmo contato quando retomar
      continue
    }

    const result = { index: i, number: contact.number, name: contact.name || contact.number, status: 'sending', via: '' }
    chipCampaignState.results.push(result)
    broadcast('chip_campaign', { type: 'progress', contact: result, ...countCampaignResults(chipCampaignState.results), total: contacts.length, current: i + 1 })

    const cooldown = chipCampaignState.delayCalc.getCooldown()
    if (cooldown > 0) {
      broadcast('chip_campaign', { type: 'cooldown', seconds: cooldown })
      await sleep(cooldown * 1000)
    }

    try {
      // Circuit breaker: stop if critical ban risk detected after 15 msgs
      if (i > 15 && chipCampaignState.tickMonitor.getBanRiskLevel() === 'CRITICO') {
        chipCampaignState.paused = true
        broadcast('chip_campaign', { type: 'paused', reason: '⚠️ Risco crítico de ban detectado! As mensagens não estão sendo entregues. Campanha pausada automaticamente.' })
        throw new Error('Pausa protetiva: risco crítico de ban')
      }

      // Rotação estrita: nunca repete o mesmo chip em disparos consecutivos
      const activeChip = getNextReadyChipFrom(readyNow.length ? unlockedIds : selectedChipIds, lastUsedChipId)
      if (!activeChip) throw new Error('Nenhum chip selecionado disponível')
      lastUsedChipId = activeChip.id
      result.via = activeChip.id

      let text
      if (spinner) {
        const h = await humanizeWithAI(messageTemplate, contact, settings.tone || 'amigavel', settings.greetings, spinner)
        text = h.text
        broadcast('chip_campaign', h.ok
          ? { type: 'spin', ok: true, number: contact.number }
          : { type: 'spin', ok: false, number: contact.number, reason: h.reason })
      } else {
        text = humanizeBasic(messageTemplate, contact, settings.greetings)
      }

      const client = activeChip.client
      async function doSend(chatId) {
        if (mediaData?.type === 'image') {
          let MessageMedia
          try { ({ MessageMedia } = require('whatsapp-web.js')) } catch (e) {}
          if (MessageMedia) {
            const base64 = mediaData.base64.includes(',') ? mediaData.base64.split(',')[1] : mediaData.base64
            const media = new MessageMedia('image/jpeg', base64, 'imagem.jpg')
            return client.sendMessage(chatId, media, { caption: text })
          }
        }
        return sendChipText(client, chatId, text)
      }

      // Até 3 tentativas SÓ pra erro de página recarregando (ver
      // TRANSIENT_PAGE_ERR) — antes disso, um reload do WhatsApp Web logo
      // após escanear o QR derrubava o envio com "Execution context was
      // destroyed". Antes de reenviar confere se a mensagem já saiu.
      let msg
      let formatted = null
      let sendStartedAt = null
      for (let attempt = 1; ; attempt++) {
        try {
          // Resolve o JID de verdade (LID quando aplicável) E garante que a
          // conversa foi iniciada de verdade antes de enviar — ver resolveChatId.
          formatted = await resolveChatId(client, contact.number)
          sendStartedAt = Date.now()
          msg = await doSend(formatted)
          break
        } catch (err) {
          if (!TRANSIENT_PAGE_ERR.test(err?.message || '') || attempt >= 3) throw err
          broadcast('chip_campaign', { type: 'page_reload', number: contact.number, chip: activeChip.id, attempt })
          const stable = await waitChipPageStable(client)
          if (!stable) throw new Error(`O WhatsApp Web do chip recarregou e não voltou a tempo (${err.message})`)
          if (formatted && sendStartedAt && await wasSentAfter(client, formatted, text, sendStartedAt)) { msg = null; break }
        }
      }

      result.status = 'success'
      result.message = text
      result.ack = msg?.ack || 1
      result.sentAt = Date.now()
      result.messageId = extractMsgId(msg) || undefined
      trackCampaignMsg(result.messageId, result, campaignStartedAt)
      lastSendAt = Date.now()
      success++
      batchCount++
      chipCampaignState.sentNumbers.add(contact.number)
      chipCampaignState.delayCalc.recordSuccess()
      broadcast('chip_campaign', { type: 'result', contact: result, ...countCampaignResults(chipCampaignState.results) })
    } catch (e) {
      result.status = 'failed'
      result.error = e.message || 'Erro desconhecido'
      failed++
      chipCampaignState.delayCalc.recordFail()
      broadcast('chip_campaign', { type: 'result', contact: result, ...countCampaignResults(chipCampaignState.results) })
    }

    if (i < contacts.length - 1 && !chipCampaignState.stopped) {
      // Batch pause: após N envios bem-sucedidos, pausa longa
      if (batchEnabled && batchCount >= nextBatchAt) {
        const pause = Math.floor(Math.random() * (Math.max(bd.pauseMax, bd.pauseMin) - bd.pauseMin + 1)) + bd.pauseMin
        broadcast('chip_campaign', { type: 'batch_pause', seconds: pause, batchCount })
        await sleep(pause * 1000)
        batchCount = 0
        nextBatchAt = Math.floor(Math.random() * (Math.max(bd.everyMax, bd.everyMin) - bd.everyMin + 1)) + bd.everyMin
      }
      // Delay regular entre mensagens
      const risk = chipCampaignState.tickMonitor.getBanRiskLevel()
      const delay = chipCampaignState.delayCalc.getDelay(risk, settings.delayMin || 3, settings.delayMax || 8)
      // Próximo chip na rotação (apenas para preview no log, não altera lastUsedChipId ainda)
      const nextChipPreview = getNextReadyChipFrom(selectedChipIds, lastUsedChipId)
      broadcast('chip_campaign', { type: 'waiting', delay, risk, next: i + 2, nextChip: nextChipPreview?.id || null })
      await sleep(delay * 1000)
    }
  }

  // A recusa do WhatsApp (ack -1) chega alguns segundos depois do envio —
  // espera um pouco pela da última mensagem antes de fechar o relatório
  // (acks que chegarem depois ainda atualizam o histórico salvo).
  const ackWait = lastSendAt ? 12000 - (Date.now() - lastSendAt) : 0
  if (ackWait > 0 && !chipCampaignState.stopped) await sleep(ackWait)
  ;({ success, failed } = countCampaignResults(chipCampaignState.results))

  const campaignEndedAt = Date.now()
  broadcast('chip_campaign', {
    type: 'done', success, failed, total: contacts.length,
    results: chipCampaignState.results, stats: chipCampaignState.tickMonitor.getSummary()
  })

  saveCampaign({
    id: campaignStartedAt.toString(),
    startedAt: campaignStartedAt,
    endedAt: campaignEndedAt,
    total: contacts.length,
    success,
    failed,
    skipped: contacts.length - success - failed,
    results: chipCampaignState.results.map(r => ({ ...r })),
  })

  chipCampaignState.currentCampaign = null
  chipCampaignState.startedAt = null
}

// ── Maturador ─────────────────────────────────────────────────────────────────

const maturadorPhrases = require('./maturadorPhrases')

// Probabilidades de cada tipo de envio quando a biblioteca de mídia tem arquivos
// disponíveis (a soma não precisa ser 1 — o que sobra vira texto).
const MATURADOR_AUDIO_CHANCE = 0.15
const MATURADOR_IMAGE_CHANCE = 0.15

async function runMaturadorLoop(minDelay, maxDelay) {
  if (!maturadorState.running) return
  const readyIds = Object.keys(chipSessions).filter(id => chipSessions[id].isReady && chipSessions[id].client)

  if (readyIds.length >= 2) {
    const senderId = readyIds[Math.floor(Math.random() * readyIds.length)]
    let receiverId
    do { receiverId = readyIds[Math.floor(Math.random() * readyIds.length)] } while (senderId === receiverId)

    const receiverNumber = chipSessions[receiverId].number
    try {
      if (!receiverNumber) throw new Error(`Chip ${receiverId} sem número registrado`)
      const client = chipSessions[senderId].client
      const chatId = formatNumber(receiverNumber)

      const images = maturadorState.mediaEnabled ? safeReadDir(MATURADOR_IMAGES_DIR) : []
      const audios = maturadorState.mediaEnabled ? safeReadDir(MATURADOR_AUDIOS_DIR) : []
      const roll = Math.random()

      let msgType = 'text'
      let message
      let fileName

      if (roll < MATURADOR_AUDIO_CHANCE && audios.length) {
        const { MessageMedia } = require('whatsapp-web.js')
        fileName = audios[Math.floor(Math.random() * audios.length)]
        const media = MessageMedia.fromFilePath(path.join(MATURADOR_AUDIOS_DIR, fileName))
        await client.sendMessage(chatId, media, { sendAudioAsVoice: true })
        msgType = 'audio'
      } else if (roll < MATURADOR_AUDIO_CHANCE + MATURADOR_IMAGE_CHANCE && images.length) {
        const { MessageMedia } = require('whatsapp-web.js')
        fileName = images[Math.floor(Math.random() * images.length)]
        const media = MessageMedia.fromFilePath(path.join(MATURADOR_IMAGES_DIR, fileName))
        message = Math.random() < 0.5 ? maturadorPhrases.pickShort() : undefined
        await client.sendMessage(chatId, media, message ? { caption: message } : {})
        msgType = 'image'
      } else {
        message = maturadorPhrases.pick(maturadorState.msgCount)
        await sendChipText(client, chatId, message)
      }

      maturadorState.msgCount++
      broadcast('maturador', { type: 'log', from: senderId, to: receiverId, toNumber: receiverNumber, msgType, message, fileName, ts: Date.now() })
    } catch (e) {
      broadcast('maturador', { type: 'error', chipId: senderId, error: e.message })
    }
  } else {
    broadcast('maturador', { type: 'waiting', message: '⚠️ Aguardando pelo menos 2 chips conectados...' })
  }

  if (!maturadorState.running) return
  const delay = Math.floor(Math.random() * (maxDelay - minDelay + 1)) + minDelay
  broadcast('maturador', { type: 'delay', seconds: delay })
  maturadorState.timer = setTimeout(() => runMaturadorLoop(minDelay, maxDelay), delay * 1000)
}

// ── Autobot ───────────────────────────────────────────────────────────────────

function isInWorkingHours() {
  const wh = autoBotData.workingHours
  if (!wh?.enabled) return true
  const now = new Date()
  const day = now.getDay() === 0 ? 7 : now.getDay()
  if (!wh.days.includes(day)) return false
  const [sh, sm] = wh.start.split(':').map(Number)
  const [eh, em] = wh.end.split(':').map(Number)
  const cur = now.getHours() * 60 + now.getMinutes()
  return cur >= sh * 60 + sm && cur <= eh * 60 + em
}

function isAntiSpam(contactId) {
  const st = contactBotState[contactId]
  if (!st?.lastSeen) return false
  return (Date.now() - st.lastSeen) / 60000 < (autoBotData.antiSpamMinutes || 60)
}

async function handleIncomingChipMessage(client, msg, chipId) {
  if (!msg.from || msg.fromMe) return

  const isGroup = msg.from.endsWith('@g.us')
    || (msg.id?.remote ?? '').endsWith('@g.us')
    || !!(msg.author && msg.author !== msg.from)
  const chatId = isGroup ? (msg.id?.remote || msg.from) : msg.from
  const author = isGroup ? (msg.author || msg.from) : msg.from

  // Track response stats
  responseStats.totalResponses++
  responseStats.lastResponseAt = Date.now()
  responseStats.responses.push({ from: msg.from, author, body: msg.body, timestamp: Date.now(), chipId, chipNumber: chipSessions[chipId]?.number })
  if (responseStats.responses.length > 500) responseStats.responses.shift()

  // Get group name and contact pushname asynchronously
  let groupName = null
  let pushname = null
  let contactNumber = null
  if (isGroup) {
    try {
      const chat = await client.getChatById(msg.from)
      groupName = chat?.name || null
    } catch (_) {}
  } else {
    // Real phone numbers have at most 13 digits (E.164). 14+ digits = WhatsApp LID — ignore.
    const looksLikePhone = (num) => num && /^\d+$/.test(num) && num.length <= 13

    if (msg.from.endsWith('@c.us')) {
      const candidate = msg.from.split('@')[0]
      if (looksLikePhone(candidate)) contactNumber = candidate
    }
    try {
      const contact = await msg.getContact()
      pushname = contact.pushname || contact.name || null

      // Collect every candidate field that might hold the real phone number
      const candidates = [
        contact.number,
        // id.user when server is c.us (not lid) is the real phone
        contact.id?.server === 'c.us' ? contact.id?.user : null,
        // _serialized like "553598722790@c.us" → extract user part
        contact.id?._serialized?.endsWith('@c.us')
          ? contact.id._serialized.split('@')[0]
          : null,
        // Some versions expose verifiedName or formattedNumber
        contact.formattedNumber?.replace(/\D/g, ''),
      ]
      const resolved = candidates.find(looksLikePhone)
      if (resolved) contactNumber = resolved
    } catch (_) {}
  }

  // ── Mídia recebida (imagem, áudio, vídeo, documento, sticker) ──────────────
  // Mapeamento do tipo whatsapp-web.js → tipo interno
  const wwjsTypeMap = { image:'image', video:'video', audio:'audio', ptt:'audio', document:'document', sticker:'image' }
  let msgType = msg.hasMedia ? (wwjsTypeMap[msg.type] || 'document') : 'text'
  let mediaUrl = null
  let mediaFileName = null

  if (msg.hasMedia) {
    try {
      // downloadMedia() ocasionalmente falha com um erro passageiro do
      // contexto da página (ExecutionContext.evaluate) — tenta mais 2 vezes
      // com um pequeno intervalo antes de desistir.
      let mediaData = null
      for (let attempt = 1; attempt <= 3; attempt++) {
        try {
          mediaData = await msg.downloadMedia()
          break
        } catch (e) {
          if (attempt === 3) throw e
          await sleep(1500)
        }
      }
      if (mediaData?.data) {
        const rawMime = mediaData.mimetype || 'application/octet-stream'
        const mime    = rawMime.split(';')[0].trim()

        // Refine type from actual mimetype
        if      (mime.startsWith('image/'))  msgType = 'image'
        else if (mime.startsWith('audio/') || msg.type === 'ptt') msgType = 'audio'
        else if (mime.startsWith('video/'))  msgType = 'video'
        else                                 msgType = 'document'

        const extMap = {
          'image/jpeg':'jpg','image/png':'png','image/webp':'webp','image/gif':'gif',
          'audio/ogg':'ogg','audio/mpeg':'mp3','audio/mp4':'m4a','audio/webm':'webm','audio/aac':'aac',
          'video/mp4':'mp4','video/webm':'webm','video/3gpp':'3gp',
          'application/pdf':'pdf',
        }
        const ext   = extMap[mime] || (mime.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi,'')
        const fname = `${chipId}_${Date.now()}.${ext}`
        fs.writeFileSync(path.join(MEDIA_DIR, fname), Buffer.from(mediaData.data, 'base64'))
        mediaUrl      = `/api/media/files/${fname}`
        mediaFileName = mediaData.filename || fname
        console.log(`[Chip] Mídia salva: ${fname} (${msgType})`)
      }
    } catch (e) {
      console.error('[Chip] Erro ao baixar mídia:', e.message, '| name:', e.name, '| stack:', (e.stack || '').split('\n').slice(0, 3).join(' / '))
    }
  }

  const convId = getConvId(chipId, chatId)
  broadcast('chip_message', {
    chipId,
    from: chatId,
    author,
    body: msg.body || '',
    timestamp: msg.timestamp,
    isGroup,
    groupName,
    pushname,
    contactNumber,
    msgType,
    mediaUrl,
    mediaFileName,
    conversationId: convId,
  })
  fireWebhooks('message_created', {
    chipId, from: msg.from, body: msg.body,
    timestamp: msg.timestamp, isGroup, groupName, pushname, contactNumber,
    msgType, mediaUrl, mediaFileName,
    conversationId: convId,
  })

  // Disparo de webhook IA para chips conectados à IA
  try {
    const fgts = (loadIAConfig().fgts) || {}
    if (fgts.webhookEnabled && fgts.webhookUrl && Array.isArray(fgts.chipIds) && fgts.chipIds.includes(chipId)) {
      const from = String(msg.from || '').replace(/@.*$/, '')
      const name = pushname || contactNumber || from
      const message = msg.body || ''
      axios.post(fgts.webhookUrl, { chipId, from, message, name },
        { timeout: 8000, headers: { 'Content-Type': 'application/json' } }
      ).catch(e => console.error('[IA Webhook Chip]', e.message))
    }
  } catch (e) { console.error('[IA Webhook Chip] Erro:', e.message) }

  if (!autoBotData.active) return
  if (!isInWorkingHours()) return
  if (isAntiSpam(msg.from)) return
  if ((autoBotData.pausedContacts || []).includes(msg.from)) return

  const text = (msg.body || '').toLowerCase().trim()

  // Escalation to human
  if (autoBotData.escalationWord && text.includes(autoBotData.escalationWord.toLowerCase())) {
    autoBotData.pausedContacts = [...(autoBotData.pausedContacts || []), msg.from]
    saveAutoBotData(autoBotData)
    broadcast('autobot', { type: 'escalation', contact: msg.from })
    return
  }

  // Match rules
  let matchedRule = null
  for (const rule of (autoBotData.rules || [])) {
    if (!rule.trigger || !rule.response) continue
    const triggers = rule.trigger.toLowerCase().split('|').map(t => t.trim())
    const matched = triggers.some(t => {
      if (t === '*') return true
      if (rule.matchType === 'exact') return text === t
      return text.includes(t)
    })
    if (matched) { matchedRule = rule; break }
  }
  if (!matchedRule) return

  if (!contactBotState[msg.from]) contactBotState[msg.from] = {}
  contactBotState[msg.from].lastSeen = Date.now()

  try {
    const chat = await client.getChatById(msg.from)
    await chat.sendStateTyping()
    await sleep(1000 + Math.random() * 2000)
    await chat.clearState()

    const now = new Date()
    let response = matchedRule.response
      .replace('{{hora}}', now.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }))
      .replace('{{data}}', now.toLocaleDateString('pt-BR'))

    await client.sendMessage(msg.from, response)
    broadcast('autobot', { type: 'sent', contact: msg.from, rule: matchedRule.trigger, response })
  } catch (e) {
    console.error('[Autobot] Send error:', e.message)
  }
}

// ── Number filter ─────────────────────────────────────────────────────────────

async function checkNumberWa(client, raw) {
  // Tenta o número direto + variantes brasileiras (8/9 dígitos)
  if (await client.isRegisteredUser(`${raw}@c.us`)) return true
  if (raw.startsWith('55') && raw.length === 12) { // sem o 9 → tenta com 9
    if (await client.isRegisteredUser(`55${raw.slice(2,4)}9${raw.slice(4)}@c.us`)) return true
  } else if (raw.startsWith('55') && raw.length === 13) { // com o 9 → tenta sem 9
    if (await client.isRegisteredUser(`55${raw.slice(2,4)}${raw.slice(5)}@c.us`)) return true
  }
  return false
}

async function filterNumbersBulk(numbers) {
  const readyIds = Object.keys(chipSessions).filter(id => chipSessions[id].isReady && chipSessions[id].client)
  if (readyIds.length === 0) return numbers.map(n => ({ number: String(n).replace(/\D/g,''), hasWhatsapp: null, error: 'Nenhum chip conectado' }))
  const client = chipSessions[readyIds[0]].client
  const results = []
  for (const number of numbers) {
    const raw = String(number).replace(/\D/g, '')
    let hasWhatsapp = false
    try { hasWhatsapp = await checkNumberWa(client, raw) } catch (_) {}
    results.push({ number: raw, hasWhatsapp })
    await sleep(250)
  }
  return results
}

// Filtro assíncrono com progresso via WebSocket
let waFilterRunning = false

async function runWaFilterAsync(numbers) {
  const readyIds = Object.keys(chipSessions).filter(id => chipSessions[id].isReady && chipSessions[id].client)
  if (readyIds.length === 0) {
    broadcast('wa_filter_done', { error: 'Nenhum chip conectado. Conecte pelo menos um chip antes de filtrar.', results: [] })
    return
  }
  const client = chipSessions[readyIds[0]].client
  const results = []
  let hasWa = 0, noWa = 0

  broadcast('wa_filter_progress', { checked: 0, total: numbers.length, hasWa: 0, noWa: 0 })

  for (let i = 0; i < numbers.length; i++) {
    const raw = String(numbers[i]).replace(/\D/g, '')
    let found = false
    try { found = await checkNumberWa(client, raw) } catch (_) {}
    results.push({ number: raw, hasWhatsapp: found })
    found ? hasWa++ : noWa++
    // Envia progresso a cada 5 verificações ou no final
    if ((i + 1) % 5 === 0 || i === numbers.length - 1)
      broadcast('wa_filter_progress', { checked: i + 1, total: numbers.length, hasWa, noWa })
    await sleep(250)
  }

  broadcast('wa_filter_done', { results, hasWa, noWa, total: numbers.length })
}

app.post('/api/tools/wa-filter', (req, res) => {
  const { numbers } = req.body
  if (!Array.isArray(numbers) || numbers.length === 0) return res.status(400).json({ error: 'numbers obrigatório' })
  if (waFilterRunning) return res.status(409).json({ error: 'Filtro já em andamento. Aguarde terminar.' })
  waFilterRunning = true
  runWaFilterAsync(numbers)
    .catch(e => broadcast('wa_filter_done', { error: e.message, results: [] }))
    .finally(() => { waFilterRunning = false })
  res.json({ ok: true, total: numbers.length })
})

// ═══════════════════════════════════════════════════════════════════════════════
// CHIP API ROUTES
// ═══════════════════════════════════════════════════════════════════════════════

app.get('/api/chips', (_req, res) => res.json(getChipsList()))

app.post('/api/chips/connect', (req, res) => {
  const { chipId } = req.body
  if (!chipId) return res.status(400).json({ error: 'chipId obrigatório' })
  if (!chipSessions[chipId]) chipSessions[chipId] = { client: null, status: 'init', number: null, isReady: false, reconnectAttempts: 0, temperature: 'frio' }
  saveRegistry()
  initChip(chipId)
  res.json({ ok: true, chipId })
})

app.post('/api/chips/:chipId/temperature', (req, res) => {
  const { chipId } = req.params
  const { temperature } = req.body
  if (!['frio', 'morno', 'quente'].includes(temperature)) return res.status(400).json({ error: 'Valor inválido' })
  if (!chipSessions[chipId]) return res.status(404).json({ error: 'Chip não encontrado' })
  chipSessions[chipId].temperature = temperature
  saveRegistry()
  // Envia apenas a temperatura — não reenvia o estado completo para evitar
  // sobrescrever status de conexão com valores transitórios
  broadcast('chip_temperature', { chipId, temperature })
  res.json({ ok: true })
})

// ── Proxy Routes ──────────────────────────────────────────────────────────────

app.get('/api/proxies', (_req, res) => res.json(loadProxies()))

app.get('/api/proxies/rotator/status', (_req, res) => {
  const proxies = loadProxies()
  const usageCounts = [...rotatorState.active.values()].reduce((acc, p) => {
    acc[p] = (acc[p] || 0) + 1; return acc
  }, {})
  res.json({
    port: ROTATOR_PORT,
    total: proxies.length,
    activeConnections: rotatorState.active.size,
    inUseNow: usageCounts,
    recentHistory: rotatorState.history.slice(-proxies.length * 2),
  })
})

app.post('/api/proxies', (req, res) => {
  const { proxy } = req.body
  if (!proxy || !proxy.trim()) return res.status(400).json({ error: 'proxy obrigatório' })
  const list = loadProxies()
  const entry = proxy.trim()
  if (list.includes(entry)) return res.status(400).json({ error: 'Proxy já existe' })
  list.push(entry)
  saveProxies(list)
  // Reinicia chips sem proxy para que peguem o rotador
  Object.entries(chipSessions).forEach(([id, s]) => {
    if (!s.proxy || s.proxy === null) {
      console.log(`[Rotator] Proxy adicionado — reconectando chip ${id} com rotador`)
      if (s.client) try { s.client.destroy() } catch (_) {}
      setTimeout(() => initChip(id), 1000)
    }
  })
  res.json({ ok: true, list })
})

app.delete('/api/proxies/:index', (req, res) => {
  const idx = parseInt(req.params.index)
  const list = loadProxies()
  if (idx < 0 || idx >= list.length) return res.status(404).json({ error: 'Índice inválido' })
  list.splice(idx, 1)
  saveProxies(list)
  // Limpa histórico do rotador para recalibrar
  rotatorState.history = []
  if (list.length === 0) {
    // Sem proxies: reconecta chips diretamente
    Object.entries(chipSessions).forEach(([id, s]) => {
      if (s.proxy?.startsWith('rotador:')) {
        s.proxy = null
        if (s.client) try { s.client.destroy() } catch (_) {}
        setTimeout(() => initChip(id), 1000)
      }
    })
  }
  res.json({ ok: true, list })
})

app.post('/api/chips/disconnect', async (req, res) => {
  const { chipId } = req.body
  if (!chipSessions[chipId]) return res.status(404).json({ error: 'Chip não encontrado' })
  const s = chipSessions[chipId]
  try {
    if (s.client) { await s.client.logout().catch(() => {}); await s.client.destroy().catch(() => {}) }
  } catch (e) {}
  delete chipSessions[chipId]
  saveRegistry()
  // Remove session folder
  const folder = path.join(__dirname, '.wwa_sessions', chipId)
  if (fs.existsSync(folder)) try { fs.rmSync(folder, { recursive: true, force: true }) } catch (e) {}
  broadcastChipsStatus()
  res.json({ ok: true })
})

app.post('/api/chips/reconnect', async (req, res) => {
  const { chipId } = req.body
  if (!chipId) return res.status(400).json({ error: 'chipId obrigatório' })
  if (chipSessions[chipId]?.client) {
    try { await chipSessions[chipId].client.destroy() } catch (e) {}
    chipSessions[chipId].client = null
    chipSessions[chipId].isReady = false
  }
  setTimeout(() => initChip(chipId), 500)
  res.json({ ok: true })
})


// ── Chip Campaign Routes ──────────────────────────────────────────────────────

app.post('/api/chip-campaign/start', (req, res) => {
  const readyIds = Object.keys(chipSessions).filter(id => chipSessions[id].isReady)
  if (readyIds.length === 0) return res.status(400).json({ error: 'Nenhum chip conectado' })
  if (chipCampaignState.currentCampaign) return res.status(400).json({ error: 'Campanha já em andamento' })
  const data = req.body
  if (!data.force) {
    const h = new Date().getHours()
    if (h >= 20 || h < 8) return res.status(400).json({
      error: 'RISK_TIME',
      message: '⚠️ Disparos fora do horário comercial (08h-20h) têm maior risco de ban. Deseja continuar mesmo assim?'
    })
  }
  res.json({ ok: true, count: data.contacts?.length || 0 })
  runChipCampaign(data)
})

app.post('/api/chip-campaign/pause', (_req, res) => {
  chipCampaignState.paused = !chipCampaignState.paused
  broadcast('chip_campaign', { type: 'paused', paused: chipCampaignState.paused })
  res.json({ paused: chipCampaignState.paused })
})

app.post('/api/chip-campaign/stop', (_req, res) => {
  chipCampaignState.stopped = true
  broadcast('chip_campaign', { type: 'stopped' })
  res.json({ ok: true })
})

app.post('/api/chip-campaign/reset-sent', (_req, res) => {
  const count = chipCampaignState.sentNumbers.size
  chipCampaignState.sentNumbers.clear()
  res.json({ ok: true, cleared: count })
})

app.get('/api/chip-campaign/results', (_req, res) => res.json(chipCampaignState.results))

app.get('/api/chip-campaign/stats', (_req, res) => res.json({
  running: !!chipCampaignState.currentCampaign,
  paused: chipCampaignState.paused,
  tickStats: chipCampaignState.tickMonitor.getSummary(),
  riskLevel: chipCampaignState.tickMonitor.getBanRiskLevel(),
}))

// Snapshot da campanha em andamento (ou null) — sem isso, dar um F5 na tela
// do Disparador com uma campanha de chips rodando faz o front "esquecer"
// dela (o estado "current" só existe na memória do React), mesmo com a
// campanha continuando de verdade nos bastidores. Isso reidrata o front com
// o que já está rolando.
app.get('/api/chip-campaign/current', (_req, res) => {
  const cs = chipCampaignState
  if (!cs.currentCampaign) return res.json(null)
  res.json({
    startedAt: cs.startedAt,
    total: cs.currentCampaign.contacts?.length || 0,
    results: cs.results,
    paused: cs.paused,
    chipIds: cs.currentCampaign.settings?.selectedChipIds || [],
    riskLevel: cs.tickMonitor.getBanRiskLevel(),
  })
})


// ── Wuzapi Routes (BETA — teste de entrega de botões via whatsmeow) ───────────

app.get('/api/wuzapi/instances', async (_req, res) => {
  try {
    res.json(await wuzapi.listInstances())
  } catch (e) {
    res.status(502).json({ error: e?.response?.data?.error || e.message || 'Falha ao consultar Wuzapi' })
  }
})

app.post('/api/wuzapi/instances', async (req, res) => {
  const { name, label, proxyUrl, proxyEnabled } = req.body || {}
  if (!name) return res.status(400).json({ error: 'name obrigatório' })
  try {
    res.json(await wuzapi.createInstance(String(name).trim(), label, proxyUrl, !!proxyEnabled))
  } catch (e) {
    res.status(502).json({ error: e?.response?.data?.error || e.message || 'Falha ao criar instância' })
  }
})

app.get('/api/wuzapi/instances/:name', async (req, res) => {
  try {
    res.json(await wuzapi.getInstanceStatus(req.params.name))
  } catch (e) {
    res.status(e?.response?.status || 502).json({ error: e?.response?.data?.error || e.message })
  }
})

app.get('/api/wuzapi/instances/:name/qr', async (req, res) => {
  try {
    res.json(await wuzapi.getInstanceQr(req.params.name))
  } catch (e) {
    res.status(e?.response?.status || 502).json({ error: e?.response?.data?.error || e.message })
  }
})

app.post('/api/wuzapi/instances/:name/disconnect', async (req, res) => {
  try {
    res.json(await wuzapi.disconnectInstance(req.params.name))
  } catch (e) {
    res.status(502).json({ error: e?.response?.data?.error || e.message })
  }
})

app.post('/api/wuzapi/instances/:name/logout', async (req, res) => {
  try {
    res.json(await wuzapi.logoutInstance(req.params.name))
  } catch (e) {
    res.status(502).json({ error: e?.response?.data?.error || e.message })
  }
})

app.delete('/api/wuzapi/instances/:name', async (req, res) => {
  try {
    res.json(await wuzapi.removeInstance(req.params.name))
  } catch (e) {
    res.status(502).json({ error: e?.response?.data?.error || e.message })
  }
})

app.put('/api/wuzapi/instances/:name/label', (req, res) => {
  wuzapi.setLabel(req.params.name, req.body?.label || '')
  res.json({ ok: true })
})

// O wuzapi rejeita mudar proxy com a sessão conectada, então esse endpoint já
// desconecta, aplica o proxy (com retry embutido pro timing do wuzapi) e
// reconecta sozinho — o proxy fica valendo pra sessão inteira, maturador
// incluso, já que é a mesma sessão do wuzapi por trás dos dois.
app.put('/api/wuzapi/instances/:name/proxy', async (req, res) => {
  const { proxyUrl, enabled } = req.body || {}
  try {
    res.json(await wuzapi.setProxyAndReconnect(req.params.name, proxyUrl, !!enabled))
  } catch (e) {
    res.status(502).json({ error: e?.response?.data?.error || e.message })
  }
})

app.post('/api/wuzapi/send', async (req, res) => {
  const { instanceName, to, payload } = req.body || {}
  if (!instanceName || !to) return res.status(400).json({ error: 'instanceName/to obrigatórios' })
  try {
    const result = await wuzapi.sendButtons(instanceName, to, payload || {})
    // Sem isso a mensagem de botão nunca aparece como enviada em Mensagens
    // (só o disparo de campanha ecoava) — a resposta do lead então chegava
    // sem nenhum contexto do que foi perguntado, como se a conversa tivesse
    // começado do nada com só a resposta.
    wuzapi.broadcastOutboundEcho(instanceName, to, payload || {}, result?.messageId)
    res.json(result)
  } catch (e) {
    res.status(502).json({ error: e?.response?.data?.error || e.message })
  }
})

app.post('/api/wuzapi/send-text', async (req, res) => {
  const { instanceName, to, text } = req.body || {}
  if (!instanceName || !to) return res.status(400).json({ error: 'instanceName/to obrigatórios' })
  try {
    res.json(await wuzapi.sendText(instanceName, to, text || ''))
  } catch (e) {
    res.status(502).json({ error: e?.response?.data?.error || e.message })
  }
})

// Webhook chamado pelo próprio wuzapi quando chega mensagem numa instância
// conectada. Roda na rede interna (crm-internal), não exposta publicamente.
app.post('/api/wuzapi/webhook', (req, res) => {
  wuzapi.handleWebhook(req.body)
  res.json({ ok: true })
})

// ── Wuzapi Campaign Routes ─────────────────────────────────────────────────────

app.post('/api/wuzapi-campaign/start', (req, res) => {
  const data = req.body || {}
  if (wuzapi.campaignState.current) return res.status(400).json({ error: 'Campanha já em andamento' })
  if (!Array.isArray(data.instanceNames) || data.instanceNames.length === 0) {
    return res.status(400).json({ error: 'Selecione ao menos uma instância' })
  }
  if (!Array.isArray(data.contacts) || data.contacts.length === 0) {
    return res.status(400).json({ error: 'Nenhum contato informado' })
  }
  res.json({ ok: true, count: data.contacts.length })
  wuzapi.runCampaign(data)
})

// Prévia das variações da IA no wizard — gera algumas versões com o mesmo
// spinner/validação usados no disparo real, pra conferir antes de iniciar
// que o contexto e as {{variáveis}} ficam intactos.
app.post(['/api/wuzapi-campaign/spin-preview', '/api/ai/spin-preview'], async (req, res) => {
  const text = String(req.body?.text || '')
  const count = Math.min(Math.max(Number(req.body?.count) || 3, 1), 5)
  if (!text.trim()) return res.status(400).json({ error: 'Texto vazio' })
  const spinner = createTemplateSpinner(text)
  const variants = []
  for (let i = 0; i < count; i++) {
    const r = await spinner.next()
    if (!r.ok) return res.status(variants.length ? 200 : 502).json({ variants, error: r.reason || 'IA não gerou variação válida' })
    variants.push(r.text)
  }
  res.json({ variants })
})

app.post('/api/wuzapi-campaign/pause', (_req, res) => {
  wuzapi.campaignState.paused = !wuzapi.campaignState.paused
  broadcast('wuzapi_campaign', { type: 'paused', paused: wuzapi.campaignState.paused })
  wuzapi.persistCampaignProgress()
  res.json({ paused: wuzapi.campaignState.paused })
})

app.post('/api/wuzapi-campaign/stop', (_req, res) => {
  wuzapi.campaignState.stopped = true
  broadcast('wuzapi_campaign', { type: 'stopped' })
  res.json({ ok: true })
})

// Libera o estado na marra quando "Parar" normal não resolve (loop preso
// num await que nunca retorna) — mesma lógica de
// /api/chip-campaign/force-reset, ver comentário lá.
app.post('/api/wuzapi-campaign/force-reset', (_req, res) => {
  wuzapi.campaignState.current = null
  wuzapi.campaignState.startedAt = null
  wuzapi.campaignState.running = false
  wuzapi.campaignState.stopped = true
  wuzapi.clearPersistedCampaign()
  broadcast('wuzapi_campaign', { type: 'circuit_break', reason: '⚠️ Campanha encerrada manualmente (estava travada).' })
  res.json({ ok: true })
})

app.post('/api/wuzapi-campaign/reset-sent', (_req, res) => {
  const count = wuzapi.campaignState.sentNumbers.size
  wuzapi.campaignState.sentNumbers.clear()
  res.json({ ok: true, cleared: count })
})

app.get('/api/wuzapi-campaign/results', (_req, res) => res.json(wuzapi.campaignState.results))

app.get('/api/wuzapi-campaign/stats', (_req, res) => res.json({
  running: wuzapi.campaignState.running,
  paused: wuzapi.campaignState.paused,
}))

// Snapshot da campanha em andamento (ou null) — sem isso, dar um F5 na tela
// do Disparador com uma campanha rodando fazia o front "esquecer" dela (o
// estado "current" só existe na memória do React), mas o backend continuava
// recusando iniciar uma nova ("Campanha já em andamento") porque ele
// continuava rodando de verdade nos bastidores. O usuário via só o erro,
// sem nenhuma campanha visível na tela pra pausar/parar. Isso reidrata o
// front com o que já está rolando.
app.get('/api/wuzapi-campaign/current', (_req, res) => {
  const cs = wuzapi.campaignState
  if (!cs.current) return res.json(null)
  res.json({
    name: cs.current.name,
    instanceNames: cs.current.instanceNames || [],
    payload: wuzapi.summarizePayload(cs.current.payload),
    startedAt: cs.startedAt,
    total: cs.current.contacts?.length || 0,
    results: cs.results,
    paused: cs.paused,
  })
})

// Cruza números que a campanha enviou com quem respondeu (texto ou clique de
// botão) depois do envio — mesma lógica de /api/chip-campaign/interaction-rate.
app.post('/api/wuzapi-campaign/interaction-rate', (req, res) => {
  const { sentContacts } = req.body || {}
  const contacts = Array.isArray(sentContacts) ? sentContacts : []
  if (contacts.length === 0) return res.json({ sent: 0, interacted: 0, rate: '0%', interactedNumbers: [] })

  const interactedNumbers = []
  for (const { number, sentAt } of contacts) {
    const clean = String(number).replace(/\D/g, '')
    const short = clean.startsWith('55') ? clean.slice(2) : clean

    const responded = wuzapi.responseStats.responses.some(r => {
      if (sentAt && r.timestamp && r.timestamp < sentAt) return false
      const rClean = String(r.from || '').replace(/\D/g, '').replace(/^55/, '')
      return rClean === clean || rClean === short || rClean.endsWith(short) || short.endsWith(rClean)
    })

    if (responded) interactedNumbers.push(number)
  }

  const sent = contacts.length
  const interacted = interactedNumbers.length
  res.json({
    sent,
    interacted,
    notInteracted: sent - interacted,
    rate: sent > 0 ? ((interacted / sent) * 100).toFixed(1) + '%' : '0%',
    interactedNumbers,
  })
})

app.get('/api/wuzapi-campaign/history', (_req, res) => res.json(wuzapi.loadHistory()))

app.delete('/api/wuzapi-campaign/history/:id', (req, res) => {
  try {
    wuzapi.deleteHistoryRecord(req.params.id)
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// ── SMS Routes (disparo via automação do Google Messages Web) ─────────────────

app.get('/api/sms/instances', (_req, res) => {
  res.json(sms.listInstances())
})

app.post('/api/sms/instances', async (req, res) => {
  const { id, label } = req.body || {}
  if (!id) return res.status(400).json({ error: 'id obrigatório' })
  try {
    res.json(await sms.createInstance(String(id).trim(), label))
  } catch (e) {
    res.status(502).json({ error: e.message })
  }
})

app.post('/api/sms/instances/:id/disconnect', async (req, res) => {
  try {
    res.json(await sms.disconnectInstance(req.params.id))
  } catch (e) {
    res.status(502).json({ error: e.message })
  }
})

app.post('/api/sms/instances/:id/reconnect', async (req, res) => {
  try {
    res.json(await sms.reconnectInstance(req.params.id))
  } catch (e) {
    res.status(502).json({ error: e.message })
  }
})

app.delete('/api/sms/instances/:id', async (req, res) => {
  try {
    res.json(await sms.deleteInstance(req.params.id))
  } catch (e) {
    res.status(502).json({ error: e.message })
  }
})

app.put('/api/sms/instances/:id/label', (req, res) => {
  try {
    res.json(sms.updateLabel(req.params.id, req.body?.label || ''))
  } catch (e) {
    res.status(404).json({ error: e.message })
  }
})

// ── SMS Campaign Routes ─────────────────────────────────────────────────────────

app.post('/api/sms-campaign/start', (req, res) => {
  const data = req.body || {}
  if (sms.campaignState.current) return res.status(400).json({ error: 'Campanha já em andamento' })
  if (!Array.isArray(data.instanceIds) || data.instanceIds.length === 0) {
    return res.status(400).json({ error: 'Selecione ao menos uma sessão' })
  }
  if (!Array.isArray(data.contacts) || data.contacts.length === 0) {
    return res.status(400).json({ error: 'Nenhum contato informado' })
  }
  res.json({ ok: true, count: data.contacts.length })
  sms.runCampaign(data)
})

app.post('/api/sms-campaign/pause', (_req, res) => {
  sms.campaignState.paused = !sms.campaignState.paused
  broadcast('sms_campaign', { type: 'paused', paused: sms.campaignState.paused })
  res.json({ paused: sms.campaignState.paused })
})

app.post('/api/sms-campaign/stop', (_req, res) => {
  sms.campaignState.stopped = true
  broadcast('sms_campaign', { type: 'stopped' })
  res.json({ ok: true })
})

// Libera o estado na marra quando "Parar" normal não resolve (loop preso
// num await que nunca retorna, ex.: navegação do Puppeteer travada) — mesma
// lógica de /api/chip-campaign/force-reset, ver comentário lá.
app.post('/api/sms-campaign/force-reset', (_req, res) => {
  sms.campaignState.current = null
  sms.campaignState.startedAt = null
  sms.campaignState.running = false
  sms.campaignState.stopped = true
  broadcast('sms_campaign', { type: 'circuit_break', reason: '⚠️ Campanha encerrada manualmente (estava travada).' })
  res.json({ ok: true })
})

app.post('/api/sms-campaign/reset-sent', (_req, res) => {
  const count = sms.campaignState.sentNumbers.size
  sms.campaignState.sentNumbers.clear()
  res.json({ ok: true, cleared: count })
})

app.get('/api/sms-campaign/results', (_req, res) => res.json(sms.campaignState.results))

app.get('/api/sms-campaign/stats', (_req, res) => res.json({
  running: sms.campaignState.running,
  paused: sms.campaignState.paused,
}))

// Snapshot da campanha em andamento (ou null) — mesma lógica de
// /api/wuzapi-campaign/current (ver comentário lá): sem isso, um F5 na tela
// com uma campanha SMS rodando fazia o front perder ela de vista, mas o
// backend continuava recusando iniciar uma nova achando (corretamente) que
// já tinha uma em andamento — só que sem nada visível pro usuário pausar
// ou parar.
app.get('/api/sms-campaign/current', (_req, res) => {
  const cs = sms.campaignState
  if (!cs.current) return res.json(null)
  res.json({
    name: cs.current.name,
    instanceIds: cs.current.instanceIds || [],
    text: cs.current.text,
    startedAt: cs.startedAt,
    total: cs.current.contacts?.length || 0,
    results: cs.results,
    paused: cs.paused,
  })
})

// Cruza números que a campanha enviou com quem respondeu — mesma ideia de
// /api/wuzapi-campaign/interaction-rate, mas aqui precisa varrer a lista de
// conversas primeiro (Google Messages Web não tem webhook de mensagem
// recebida, ver refreshInbound em sms.js). Só escaneia as sessões
// realmente usadas na campanha (`instanceIds`); se não vier nenhuma (ex.:
// campanha antiga carregada do histórico, que não guarda essa informação),
// cai pra todas as sessões conectadas no momento.
app.post('/api/sms-campaign/interaction-rate', async (req, res) => {
  const { sentContacts, instanceIds } = req.body || {}
  const contacts = Array.isArray(sentContacts) ? sentContacts : []
  if (contacts.length === 0) return res.json({ sent: 0, interacted: 0, rate: '0%', interactedNumbers: [] })

  const ids = Array.isArray(instanceIds) && instanceIds.length
    ? instanceIds
    : sms.listInstances().filter(i => i.status === 'connected').map(i => i.id)
  await sms.refreshInbound(ids)

  const interactedNumbers = []
  for (const { number, sentAt } of contacts) {
    const clean = String(number).replace(/\D/g, '')
    const short = clean.startsWith('55') ? clean.slice(2) : clean

    const responded = sms.responseStats.responses.some(r => {
      if (sentAt && r.timestamp && r.timestamp < sentAt) return false
      const rClean = String(r.from || '').replace(/\D/g, '').replace(/^55/, '')
      return rClean === clean || rClean === short || rClean.endsWith(short) || short.endsWith(rClean)
    })

    if (responded) interactedNumbers.push(number)
  }

  const sent = contacts.length
  const interacted = interactedNumbers.length
  res.json({
    sent,
    interacted,
    notInteracted: sent - interacted,
    rate: sent > 0 ? ((interacted / sent) * 100).toFixed(1) + '%' : '0%',
    interactedNumbers,
  })
})

app.get('/api/sms-campaign/history', (_req, res) => res.json(sms.loadHistory()))

app.delete('/api/sms-campaign/history/:id', (req, res) => {
  try {
    sms.deleteHistoryRecord(req.params.id)
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// ── Wuzapi Maturador Routes ─────────────────────────────────────────────────────

app.get('/api/wuzapi-maturador/status', (_req, res) => {
  res.json(wuzapi.getMaturadorStatus())
})

app.post('/api/wuzapi-maturador/start', async (req, res) => {
  try {
    const campaign = await wuzapi.startMaturador(req.body || {})
    res.json({ ok: true, campaign })
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

app.post('/api/wuzapi-maturador/stop', (req, res) => {
  const { id } = req.body || {}
  if (!id) return res.status(400).json({ error: 'Faltou o id da campanha.' })
  res.json(wuzapi.stopMaturador(id))
})

app.get('/api/wuzapi-maturador/settings', (_req, res) => {
  res.json(wuzapi.getMaturadorSettings())
})

app.post('/api/wuzapi-maturador/settings', (req, res) => {
  try {
    res.json(wuzapi.setMaturadorSettings(req.body || {}))
  } catch (e) {
    res.status(400).json({ error: e.message })
  }
})

app.delete('/api/wuzapi-maturador/journey/:name', (req, res) => {
  res.json(wuzapi.deleteMaturadorJourney(req.params.name))
})

// ── Maturador Routes ──────────────────────────────────────────────────────────

app.get('/api/maturador/status', (_req, res) => {
  res.json({
    running: maturadorState.running,
    chipIds: maturadorState.chipIds,
    minDelay: maturadorState.minDelay,
    maxDelay: maturadorState.maxDelay,
    mediaEnabled: maturadorState.mediaEnabled,
  })
})

app.post('/api/maturador/start', (req, res) => {
  const readyIds = Object.keys(chipSessions).filter(id => chipSessions[id].isReady)
  if (readyIds.length < 2) return res.status(400).json({ error: 'Você precisa de pelo menos 2 chips conectados para o maturador.' })
  const min = Number(req.body.minDelay) || 60
  const max = Number(req.body.maxDelay) || 300
  maturadorState.running = true
  maturadorState.chipIds = req.body.chipIds || readyIds
  maturadorState.minDelay = min
  maturadorState.maxDelay = max
  maturadorState.mediaEnabled = req.body.mediaEnabled !== false
  maturadorState.msgCount = 0
  res.json({ ok: true })
  broadcast('maturador', { type: 'started' })
  runMaturadorLoop(min, max)
})

app.post('/api/maturador/stop', (_req, res) => {
  maturadorState.running = false
  if (maturadorState.timer) clearTimeout(maturadorState.timer)
  broadcast('maturador', { type: 'stopped' })
  res.json({ ok: true })
})

// ── Tool Routes ───────────────────────────────────────────────────────────────

app.post('/api/tools/filter', async (req, res) => {
  const { numbers } = req.body
  if (!Array.isArray(numbers) || numbers.length === 0) return res.status(400).json({ error: 'Envie um array de números.' })
  if (numbers.length > 500) return res.status(400).json({ error: 'Máximo de 500 números por vez.' })
  try {
    const results = await filterNumbersBulk(numbers)
    res.json({ results })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// Grupos lidos direto das coleções do WhatsApp Web, sem client.getChats() /
// getChatById(): esses passam cada conversa pelo getChatModel do
// whatsapp-web.js, que quebra em conversa individual no formato LID
// ("DataError: ... IDBObjectStore: No key", erro minificado "r") — UMA conversa
// problemática derrubava a lista inteira e a tela de Grupos ficava vazia.
// Participantes hoje vêm como LID (ex.: 41949130154212@lid); o número de
// telefone real vem de participant.phoneNumber / WAWebApiContact — antes a
// rota devolvia id.user (o LID), que não serve pra nada no CSV.
function pickGroupsChip(chipId) {
  const readyIds = Object.keys(chipSessions).filter(id => chipSessions[id]?.isReady && chipSessions[id]?.client)
  const id = chipId && readyIds.includes(chipId) ? chipId : readyIds[0]
  return { id, readyIds }
}

app.get('/api/tools/groups/list', async (req, res) => {
  const { id: chipId, readyIds } = pickGroupsChip(req.query.chipId)
  if (!chipId) return res.json({ groups: [], chips: [], error: 'Nenhum chip conectado' })
  try {
    const groups = await withTimeout(chipSessions[chipId].client.pupPage.evaluate(async () => {
      const C = window.require('WAWebCollections')
      // Logo após escanear o QR o WhatsApp Web só baixa os participantes de
      // cada grupo sob demanda (75 de 88 vinham com "0 membros"), e nem
      // queryAllGroups preenche a coleção — mas ele DEVOLVE todos os grupos
      // com participantes (+ phoneNumber). Guarda a resposta 60s em
      // window.__crmGroupsQuery pra rota de membros reaproveitar.
      const missing = C.Chat.getModelsArray().some(c => c.id?.server === 'g.us' && !c.groupMetadata?.participants?.length)
      const fromQuery = new Map()
      if (missing) {
        try {
          const cache = window.__crmGroupsQuery
          let list = cache && Date.now() - cache.at < 60000 ? cache.list : null
          if (!list) {
            list = await Promise.race([
              window.require('WAWebGroupQueryJob').queryAllGroups(),
              new Promise(r => setTimeout(() => r(null), 25000)),
            ])
            if (Array.isArray(list)) window.__crmGroupsQuery = { at: Date.now(), list }
          }
          for (const g of list || []) {
            const gid = g?.id?._serialized || String(g?.id || '')
            if (gid) fromQuery.set(gid, g.participants?.length || 0)
          }
        } catch (e) { /* segue com o que tiver */ }
      }
      return C.Chat.getModelsArray()
        .filter(c => c.id?.server === 'g.us')
        .map(c => {
          const meta = c.groupMetadata
          const parts = meta?.participants
          const count = (parts ? (parts.length ?? parts.getModelsArray?.().length) : 0) || fromQuery.get(c.id._serialized) || null
          return {
            id: c.id._serialized,
            name: c.formattedTitle || c.name || meta?.subject || c.id.user,
            memberCount: count ? count : '?', // 0 = ainda não carregado, não "grupo vazio"
            isAnnounce: !!meta?.announce,
            isCommunity: !!meta?.isParentGroup,
          }
        })
    }), 30000, 'timeout lendo grupos do WhatsApp Web')
    groups.sort((a, b) => String(a.name).localeCompare(String(b.name), 'pt-BR'))
    res.json({ groups, chipId, chips: readyIds.map(id => ({ id, number: chipSessions[id].number || null })) })
  } catch (e) {
    res.status(500).json({ groups: [], chipId, chips: readyIds.map(id => ({ id, number: chipSessions[id].number || null })), error: e.message })
  }
})

app.post('/api/tools/groups/members', async (req, res) => {
  let { groupId, chipId: wantedChip } = req.body || {}
  const { id: chipId } = pickGroupsChip(wantedChip)
  if (!chipId) return res.json({ members: [], error: 'Nenhum chip conectado' })
  if (!groupId) return res.status(400).json({ members: [], error: 'groupId é obrigatório' })
  groupId = String(groupId)
  if (!groupId.includes('@')) groupId = `${groupId.replace(/\D/g, '')}@g.us`
  try {
    const out = await withTimeout(chipSessions[chipId].client.pupPage.evaluate(async (gid) => {
      const C = window.require('WAWebCollections')
      const W = window.require('WAWebWidFactory')
      let api = null; try { api = window.require('WAWebApiContact') } catch (e) {}
      const wid = W.createWid(gid)
      const GM = C.GroupMetadata || C.WAWebGroupMetadataCollection
      const read = () => C.Chat.get(gid)?.groupMetadata || GM?.get?.(gid)
      let meta = read()
      const toParts = m => m?.participants ? (m.participants.getModelsArray ? m.participants.getModelsArray() : Array.from(m.participants)) : []
      let parts = toParts(meta)
      // Grupo sem participantes na memória do WhatsApp Web (comum logo após
      // conectar) → 1º a resposta do queryAllGroups (traz participantes +
      // phoneNumber de todos; a lista já guardou em cache), que responde em
      // ~2s. A consulta individual (queryAndUpdateGroupMetadataById) fica de
      // último recurso: na prática ela trava ~40s logo após conectar.
      if (!parts.length) {
        try {
          const cache = window.__crmGroupsQuery
          let list = cache && Date.now() - cache.at < 60000 ? cache.list : null
          if (!list) {
            list = await Promise.race([window.require('WAWebGroupQueryJob').queryAllGroups(), new Promise(r => setTimeout(() => r(null), 25000))])
            if (Array.isArray(list)) window.__crmGroupsQuery = { at: Date.now(), list }
          }
          const g = (list || []).find(x => (x?.id?._serialized || String(x?.id || '')) === gid)
          if (g?.participants?.length) parts = g.participants
          if (g && !meta) meta = { subject: g.subject }
        } catch (e) {}
      }
      if (!parts.length) {
        try {
          await Promise.race([
            window.require('WAWebGroupQueryJob').queryAndUpdateGroupMetadataById({ id: wid }),
            new Promise(r => setTimeout(r, 15000)),
          ])
        } catch (e) {}
        meta = read() || meta
        parts = toParts(meta)
      }
      if (!parts.length) return { error: 'Grupo não encontrado neste chip (ou você não participa mais dele).' }
      const toWid = v => { if (!v) return null; if (typeof v === 'string') { try { return W.createWid(v) } catch (e) { return null } } return v }
      const members = parts.map(pt => {
        const id = toWid(pt.id) || {}
        let pn = toWid(pt.phoneNumber)
        if (!pn && id?.server === 'lid') { try { pn = api?.getPhoneNumber?.(id) || null } catch (e) {} }
        if (!pn && id?.server === 'c.us') pn = id
        const contact = (pn && C.Contact.get(pn._serialized || pn)) || C.Contact.get(id._serialized)
        return {
          number: pn ? (pn.user || String(pn._serialized || pn).split('@')[0]) : null,
          lid: id?.server === 'lid' ? id.user : null,
          name: contact?.name || contact?.pushname || contact?.verifiedName || '',
          isAdmin: !!(pt.isAdmin || pt.isSuperAdmin),
        }
      })
      return { members, subject: meta?.subject || null }
    }, groupId), 45000, 'timeout lendo membros do grupo')
    if (out.error) return res.status(404).json({ members: [], error: out.error })
    const unresolved = out.members.filter(m => !m.number).length
    res.json({ members: out.members, subject: out.subject, chipId, unresolved })
  } catch (e) {
    res.status(500).json({ members: [], error: e.message })
  }
})

app.post('/api/tools/groups/search', async (req, res) => {
  const { query, pages = 3 } = req.body
  if (!query) return res.status(400).json({ error: 'query é obrigatório' })
  let browser = null
  try {
    const fse = require('fs')

    function findChrome() {
      const candidates = [
        process.env.PUPPETEER_EXECUTABLE_PATH,
        '/usr/bin/google-chrome-stable',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium',
        '/usr/bin/chromium-browser',
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        (process.env.LOCALAPPDATA || '') + '\\Google\\Chrome\\Application\\chrome.exe',
      ].filter(Boolean)
      for (const p of candidates) {
        try { if (fse.existsSync(p)) return p } catch (_) {}
      }
      return null
    }

    let puppeteerModule
    try {
      puppeteerModule = require('puppeteer-extra')
      const StealthPlugin = require('puppeteer-extra-plugin-stealth')
      puppeteerModule.use(StealthPlugin())
    } catch (_) {
      puppeteerModule = require('puppeteer')
    }

    const chromePath = findChrome()
    browser = await puppeteerModule.launch({
      headless: 'new',
      executablePath: chromePath || undefined,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-blink-features=AutomationControlled',
        '--disable-gpu',
        '--lang=pt-BR,pt',
        '--window-size=1366,768',
        '--window-position=-9999,-9999',
      ],
      ignoreDefaultArgs: ['--enable-automation'],
    })

    const page = await browser.newPage()
    await page.evaluateOnNewDocument(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined })
      window.chrome = { runtime: {} }
      Object.defineProperty(navigator, 'languages', { get: () => ['pt-BR', 'pt'] })
      Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] })
    })
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36')
    await page.setViewport({ width: 1366, height: 768 })

    const links = new Set()
    const maxPages = Math.min(parseInt(pages) || 3, 5)

    const extractFromPage = async () => {
      return page.evaluate(function() {
        var waRe = /https?:\/\/chat\.whatsapp\.com\/[A-Za-z0-9]{10,}/g
        var results = new Set()
        var pageText = document.body ? document.body.innerText : ''
        var pageHtml = document.documentElement.innerHTML
        var fromText = pageText.match(waRe) || []
        var fromHtml = pageHtml.match(waRe) || []
        fromText.forEach(function(m) { results.add(m) })
        fromHtml.forEach(function(m) { results.add(m) })
        return Array.from(results)
      })
    }

    for (let p = 0; p < maxPages && links.size < 100; p++) {
      const start = p * 10
      const searchUrl = `https://www.google.com.br/search?q=${encodeURIComponent(`"chat.whatsapp.com" ${query}`)}&start=${start}&hl=pt-BR&num=10`
      await page.goto(searchUrl, { waitUntil: 'domcontentloaded', timeout: 25000 })

      // Aguarda a página ter conteúdo real (pode demorar até 12s com JS assíncrono)
      try {
        await page.waitForFunction(function() {
          return document.body && document.body.innerText.length > 3000
        }, { timeout: 12000 })
      } catch (_) {}

      // Verifica se o Google bloqueou (página mínima de redirecionamento)
      const textLen = await page.evaluate(function() {
        return document.body ? document.body.innerText.length : 0
      })
      if (textLen < 1000) {
        // Google detectou automação — informa ao usuário
        await browser.close(); browser = null
        return res.json({ links: [], blocked: true, message: 'O Google limitou as buscas automatizadas. Aguarde 2-3 minutos e tente novamente.' })
      }

      const found = await extractFromPage()
      found.forEach(l => links.add(l))
      if (p < maxPages - 1) await sleep(2000 + Math.random() * 1000)
    }

    await browser.close()
    browser = null
    res.json({ links: [...links] })
  } catch (e) {
    console.error('[Groups] ERRO:', e.message)
    if (browser) browser.close().catch(() => {})
    res.status(500).json({ links: [], error: e.message })
  }
})

app.get('/api/tools/contacts/export', async (_req, res) => {
  const readyIds = Object.keys(chipSessions).filter(id => chipSessions[id].isReady)
  if (readyIds.length === 0) return res.json({ contacts: [] })
  try {
    const client = chipSessions[readyIds[0]].client
    const allContacts = await client.getContacts()
    const contacts = allContacts.filter(c => c.isMyContact && !c.isGroup && c.id?.user).map(c => ({
      number: c.id.user, name: c.pushname || c.name || c.notify || ''
    }))
    res.json({ contacts })
  } catch (e) {
    res.status(500).json({ contacts: [], error: e.message })
  }
})

// ── GMaps Routes ──────────────────────────────────────────────────────────────

app.post('/api/tools/gmaps/start', (req, res) => {
  const { query, limit } = req.body
  if (!query) return res.status(400).json({ error: 'query é obrigatório' })
  try {
    const { startGmapsScraper } = require('./tools/gmaps_scraper')
    startGmapsScraper(query, parseInt(limit) || 50, (msg) => {
      try { broadcast(msg.type || 'gmaps', msg) } catch {}
    }).catch(e => {
      console.error('[GMaps] Erro não tratado:', e.message)
      try { broadcast('gmaps_log', { type: 'gmaps_log', message: 'Erro: ' + e.message }) } catch {}
      try { broadcast('gmaps_done', { type: 'gmaps_done' }) } catch {}
    })
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: 'Erro ao iniciar GMaps: ' + e.message })
  }
})

app.post('/api/tools/gmaps/stop', (_req, res) => {
  try {
    const { stopGmapsScraper } = require('./tools/gmaps_scraper')
    stopGmapsScraper()
  } catch (e) {}
  res.json({ ok: true })
})

app.get('/api/tools/gmaps/status', (_req, res) => {
  try {
    const { getScrapingStatus } = require('./tools/gmaps_scraper')
    res.json(getScrapingStatus())
  } catch (e) {
    res.json({ isScraping: false })
  }
})

// ── Auth ──────────────────────────────────────────────────────────────────────
const auth = require('./auth')
const bcrypt = require('bcryptjs')
auth.initAdmin()

app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {}
  if (!email || !password) return res.status(400).json({ error: 'Email e senha obrigatórios' })
  const users = auth.getUsers()
  const user = users.find(u => u.email === email)
  if (!user || !bcrypt.compareSync(password, user.passwordHash)) {
    return res.status(401).json({ error: 'Email ou senha inválidos' })
  }
  const token = auth.signToken(user)
  const { passwordHash: _, ...safeUser } = user
  res.json({ token, user: safeUser })
})

app.get('/api/auth/me', auth.authMiddleware, (req, res) => {
  const users = auth.getUsers()
  const user = users.find(u => u.id === req.user.id)
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado' })
  const { passwordHash: _, ...safeUser } = user
  res.json(safeUser)
})

app.get('/api/users', auth.authMiddleware, auth.adminMiddleware, (_req, res) => {
  const users = auth.getUsers().map(({ passwordHash: _, ...u }) => u)
  res.json(users)
})

app.post('/api/users', auth.authMiddleware, auth.adminMiddleware, (req, res) => {
  const { name, email, password, permissions } = req.body || {}
  if (!name || !email || !password) return res.status(400).json({ error: 'Campos obrigatórios: name, email, password' })
  const users = auth.getUsers()
  if (users.some(u => u.email === email)) return res.status(409).json({ error: 'Email já cadastrado' })
  const newUser = {
    id: crypto.randomUUID(),
    name,
    email,
    passwordHash: bcrypt.hashSync(password, 10),
    role: 'user',
    permissions: permissions || { dispatcher: false, chips: false, settings: false, channelIds: [] },
    createdAt: new Date().toISOString(),
  }
  users.push(newUser)
  auth.saveUsers(users)
  const { passwordHash: _, ...safeUser } = newUser
  res.json(safeUser)
})

app.put('/api/users/:id', auth.authMiddleware, auth.adminMiddleware, (req, res) => {
  const users = auth.getUsers()
  const idx = users.findIndex(u => u.id === req.params.id)
  if (idx === -1) return res.status(404).json({ error: 'Usuário não encontrado' })
  const { password, ...updates } = req.body || {}
  if (password) updates.passwordHash = bcrypt.hashSync(password, 10)
  users[idx] = { ...users[idx], ...updates }
  auth.saveUsers(users)
  const { passwordHash: _, ...safeUser } = users[idx]
  res.json(safeUser)
})

app.delete('/api/users/:id', auth.authMiddleware, auth.adminMiddleware, (req, res) => {
  const users = auth.getUsers()
  const user = users.find(u => u.id === req.params.id)
  if (!user) return res.status(404).json({ error: 'Usuário não encontrado' })
  if (user.role === 'admin') return res.status(403).json({ error: 'Não é possível excluir o admin' })
  auth.saveUsers(users.filter(u => u.id !== req.params.id))
  res.json({ ok: true })
})

// ── CRM Database ──────────────────────────────────────────────────────────────
const crmDb = require('./db')

app.get('/api/db/state', (_req, res) => {
  try {
    const v = crmDb.getState('crm-store')
    res.json(v ? JSON.parse(v) : null)
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.post('/api/db/state', (req, res) => {
  try {
    crmDb.setState('crm-store', JSON.stringify(req.body))
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

app.delete('/api/db/state', (_req, res) => {
  try {
    crmDb.deleteState('crm-store')
    res.json({ ok: true })
  } catch (e) { res.status(500).json({ error: e.message }) }
})

// ── Channels (sync from frontend) ─────────────────────────────────────────────
const CHANNELS_FILE = path.join(__dirname, 'data', 'channels.json')
function loadChannels() { try { return JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf8')) } catch { return [] } }
function saveChannels(list) {
  try {
    const dir = path.dirname(CHANNELS_FILE)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(CHANNELS_FILE, JSON.stringify(list, null, 2))
  } catch (e) { console.error('[Channels] Erro ao salvar:', e.message) }
}

app.get('/api/channels', (_req, res) => res.json(loadChannels()))
app.post('/api/channels', (req, res) => {
  const list = req.body
  if (!Array.isArray(list)) return res.status(400).json({ error: 'Expected array' })
  saveChannels(list)
  res.json({ ok: true })
})

// ── IA Config ─────────────────────────────────────────────────────────────────
const IA_CONFIG_FILE = path.join(__dirname, 'data', 'ia_config.json')

function loadIAConfig() {
  try { return JSON.parse(fs.readFileSync(IA_CONFIG_FILE, 'utf8')) } catch { return {} }
}

function saveIAConfig(config) {
  try {
    const dir = path.dirname(IA_CONFIG_FILE)
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(IA_CONFIG_FILE, JSON.stringify(config, null, 2))
  } catch (e) { console.error('[IA] Erro ao salvar:', e.message) }
}

app.get('/api/ia/fgts', (_req, res) => {
  const config = loadIAConfig()
  res.json(config.fgts || { enabled: false, chipIds: [], channelIds: [], webhookEnabled: false, webhookUrl: '' })
})

app.post('/api/ia/fgts', (req, res) => {
  const { enabled, chipIds, channelIds, webhookEnabled, webhookUrl } = req.body
  const config = loadIAConfig()
  config.fgts = {
    enabled: !!enabled,
    chipIds: chipIds || [],
    channelIds: channelIds || [],
    webhookEnabled: !!webhookEnabled,
    webhookUrl: typeof webhookUrl === 'string' ? webhookUrl.trim() : '',
  }
  saveIAConfig(config)
  res.json({ ok: true })
})

app.get('/api/ia/fgts/phones', (_req, res) => {
  const config = loadIAConfig()
  const fgts = config.fgts || { enabled: false, chipIds: [], channelIds: [] }
  const phones = fgts.chipIds.map(chipId => {
    const session = chipSessions[chipId]
    return { type: 'chip', id: chipId, phone: session?.number || null, status: session?.status || 'unknown', ready: session?.isReady || false }
  })
  res.json({ enabled: fgts.enabled, phones })
})

// ── CRM External API ──────────────────────────────────────────────────────────

app.post('/api/crm/contacts/:phone/labels', (req, res) => {
  const { phone } = req.params
  const { label } = req.body
  if (!label) return res.status(400).json({ error: 'label é obrigatório' })
  const cleanPhone = String(phone).replace(/\D/g, '')
  broadcast('crm_label_add', { phone: cleanPhone, label })
  fireWebhooks('contact_updated', { phone: cleanPhone, action: 'label_add', label })
  res.json({ ok: true })
})

app.delete('/api/crm/contacts/:phone/labels/:label', (req, res) => {
  const { phone, label } = req.params
  const cleanPhone = String(phone).replace(/\D/g, '')
  const decodedLabel = decodeURIComponent(label)
  broadcast('crm_label_remove', { phone: cleanPhone, label: decodedLabel })
  fireWebhooks('contact_updated', { phone: cleanPhone, action: 'label_remove', label: decodedLabel })
  res.json({ ok: true })
})

app.put('/api/crm/conversations/:phone/pipeline', (req, res) => {
  const { phone } = req.params
  const { columnId } = req.body
  if (!columnId) return res.status(400).json({ error: 'columnId é obrigatório' })
  const cleanPhone = String(phone).replace(/\D/g, '')
  broadcast('crm_pipeline_transfer', { phone: cleanPhone, columnId })
  fireWebhooks('conversation_status_changed', { phone: cleanPhone, columnId })
  res.json({ ok: true })
})

// ── Webhook CRUD ─────────────────────────────────────────────────────────────

app.get('/api/webhooks', (_req, res) => res.json(loadWebhooks()))

app.post('/api/webhooks', (req, res) => {
  const { url, events } = req.body
  if (!url || !Array.isArray(events) || events.length === 0)
    return res.status(400).json({ error: 'url e events são obrigatórios' })
  try { new URL(url) } catch (_) { return res.status(400).json({ error: 'URL inválida' }) }
  const list = loadWebhooks()
  const wh = { id: `wh_${Date.now()}`, url, events, createdAt: new Date().toISOString() }
  list.push(wh)
  saveWebhooks(list)
  res.status(201).json(wh)
})

app.patch('/api/webhooks/:id', (req, res) => {
  const list = loadWebhooks()
  const idx = list.findIndex(w => w.id === req.params.id)
  if (idx === -1) return res.status(404).json({ error: 'Webhook não encontrado' })
  const { url, events } = req.body
  if (url !== undefined) {
    try { new URL(url) } catch (_) { return res.status(400).json({ error: 'URL inválida' }) }
    list[idx].url = url
  }
  if (Array.isArray(events)) list[idx].events = events
  saveWebhooks(list)
  res.json(list[idx])
})

app.delete('/api/webhooks/:id', (req, res) => {
  const list = loadWebhooks().filter(w => w.id !== req.params.id)
  saveWebhooks(list)
  res.json({ ok: true })
})

// Teste manual de disparo
app.post('/api/webhooks/:id/test', (req, res) => {
  const wh = loadWebhooks().find(w => w.id === req.params.id)
  if (!wh) return res.status(404).json({ error: 'Webhook não encontrado' })
  axios.post(wh.url, {
    event: 'test',
    timestamp: new Date().toISOString(),
    data: { message: 'Teste de webhook do CRM WhatsApp', webhookId: wh.id },
  }, {
    timeout: 8000,
    headers: { 'Content-Type': 'application/json', 'x-crm-event': 'test', 'x-crm-webhook-id': wh.id },
  }).then(() => res.json({ ok: true }))
    .catch(e => res.status(502).json({ error: e.message }))
})

// ── Lista de conversas com seus conversationIds ───────────────────────────────

app.get('/api/conversations', (req, res) => {
  const list = Object.entries(convMap).map(([conversationId, { channel, contact }]) => ({
    conversationId,
    channel,
    contact,
  }))
  res.json(list)
})

// ── Envio unificado (chip ou canal oficial Meta) ──────────────────────────────

app.post('/api/send-message', async (req, res) => {
  let { chipId, channelId, to, message, conversationId } = req.body

  // conversationId recebido do webhook → resolve canal e contato
  if (conversationId && !to) {
    const entry = convMap[conversationId]
    if (!entry) return res.status(404).json({ error: `conversaId "${conversationId}" não encontrado. O ID deve vir do payload do webhook (campo data.conversationId) de uma mensagem recebida.` })
    chipId = chipId || entry.channel
    to = entry.contact
  }

  const id = chipId || channelId
  if (!id || !to || !message) return res.status(400).json({ error: 'Informe conversationId+message (para responder) ou chipId+to+message (para nova conversa)' })

  // 1. Tenta como chip
  const session = chipSessions[id]
  if (session?.isReady && session.client) {
    try {
      const chatId = await resolveChatId(session.client, to)
      const convId = conversationId || getConvId(id, chatId)
      const pendingAck = registerPendingAck(id, chatId)
      const msg = await sendChipText(session.client, chatId, message)
      let msgId = extractMsgId(msg)
      if (msgId) pendingAck.cancel(); else msgId = await pendingAck.promise
      fireWebhooks('message_sent', { chipId: id, to: chatId, message, msgId, conversationId: convId })
      res.json({ ok: true, msgId })
      setTimeout(() => broadcast('chip_outbound', { chipId: id, to: chatId, message, msgId, type: 'text', timestamp: Date.now(), conversationId: convId }), 300)
    } catch (e) { res.status(500).json({ error: e.message }) }
    return
  }

  // 2. Tenta como canal oficial (busca credenciais salvas no backend)
  const channels = loadChannels()
  const channel = channels.find(c =>
    c.id === id || c.name === id || String(c.phoneNumberId) === String(id)
  )
  if (!channel) return res.status(404).json({ error: `Canal ou chip "${id}" não encontrado. Verifique o nome em Configurações.` })

  try {
    const toDigits = String(to).replace(/\D/g, '')
    const convId = conversationId || getConvId(channel.phoneNumberId, toDigits)
    const resp = await axios.post(
      `https://graph.facebook.com/v20.0/${channel.phoneNumberId}/messages`,
      { messaging_product: 'whatsapp', to: toDigits, type: 'text', text: { body: message } },
      { headers: { Authorization: `Bearer ${channel.accessToken}`, 'Content-Type': 'application/json' } }
    )
    const msgId = resp.data?.messages?.[0]?.id || null
    fireWebhooks('message_sent', { channelId: channel.id, channelName: channel.name, to: toDigits, message, msgId, conversationId: convId })
    res.json({ ok: true, msgId })
  } catch (e) {
    const apiErr = e?.response?.data?.error
    res.status(500).json({ error: apiErr?.message || e.message })
  }
})

// ── Chip direct send ─────────────────────────────────────────────────────────

app.post('/api/chips/send', async (req, res) => {
  const { chipId, to, message } = req.body
  const reqId = Math.random().toString(36).slice(2, 8)
  console.log(`[Send ${reqId}] POST /api/chips/send chipId=${chipId} to=${to} msg="${(message || '').slice(0, 40)}" ip=${req.ip} ua="${(req.headers['user-agent'] || '').slice(0, 60)}"`)
  if (!chipId || !to || !message) return res.status(400).json({ error: 'chipId, to e message são obrigatórios' })
  const session = chipSessions[chipId]
  if (!session?.isReady || !session.client) return res.status(400).json({ error: `Chip "${chipId}" não está conectado` })
  const tl = await getChipTimelock(chipId)
  if (tl.locked) {
    console.log(`[Send ${reqId}] bloqueado: timelock até ${tl.endsAt ? new Date(tl.endsAt).toISOString() : '?'}`)
    return res.status(423).json({ error: timelockMessage(chipId, tl), timelockUntil: tl.endsAt })
  }
  try {
    const chatId = await resolveChatId(session.client, to)
    const convId = getConvId(chipId, chatId)
    const pendingAck = registerPendingAck(chipId, chatId)
    console.log(`[Send ${reqId}] chamando client.sendMessage...`)
    const msg = await sendChipText(session.client, chatId, message)
    console.log(`[Send ${reqId}] client.sendMessage resolveu`)
    let msgId = extractMsgId(msg)
    if (msgId) pendingAck.cancel(); else msgId = await pendingAck.promise
    console.log(`[Send ${reqId}] msgId final=${msgId}`)
    fireWebhooks('message_sent', { chipId, to: chatId, message, msgId, conversationId: convId })
    res.json({ ok: true, msgId })
    // Broadcast após resposta HTTP para o frontend exibir a mensagem enviada externamente
    setTimeout(() => broadcast('chip_outbound', { chipId, to: chatId, message, msgId, type: 'text', timestamp: Date.now(), conversationId: convId }), 300)
  } catch (e) {
    console.log(`[Send ${reqId}] ERRO: ${e.message}`)
    res.status(500).json({ error: e.message })
  }
})

// ── Chip send media ───────────────────────────────────────────────────────────

app.post('/api/chips/send-media', upload.single('file'), async (req, res) => {
  const { chipId, to, caption } = req.body
  if (!chipId || !to || !req.file) return res.status(400).json({ error: 'chipId, to e file são obrigatórios' })
  const session = chipSessions[chipId]
  if (!session?.isReady || !session.client) return res.status(400).json({ error: `Chip "${chipId}" não está conectado` })
  try {
    const chatId = await resolveChatId(session.client, to)
    const { MessageMedia } = require('whatsapp-web.js')
    const base64  = req.file.buffer.toString('base64')
    const isAudio = req.file.mimetype.startsWith('audio/')
    const media   = new MessageMedia(
      req.file.mimetype,
      base64,
      req.file.originalname || (isAudio ? 'audio.webm' : 'arquivo')
    )
    let msg
    let pendingAck = null
    if (isAudio) {
      // Converte WebM para OGG Opus (formato nativo do WhatsApp PTT) usando ffmpeg do sistema
      const { execFileSync } = require('child_process')
      const os = require('os')
      const tmpIn  = path.join(os.tmpdir(), `crm_in_${Date.now()}.webm`)
      const tmpOut = path.join(os.tmpdir(), `crm_out_${Date.now()}.ogg`)
      let sentAsPtt = false
      try {
        fs.writeFileSync(tmpIn, req.file.buffer)
        execFileSync('ffmpeg', ['-y', '-i', tmpIn, '-c:a', 'libopus', '-b:a', '64k', '-f', 'ogg', tmpOut], { timeout: 15000 })
        if (fs.existsSync(tmpOut)) {
          const oggBase64 = fs.readFileSync(tmpOut).toString('base64')
          const pttMedia  = new MessageMedia('audio/ogg; codecs=opus', oggBase64, 'audio.ogg')
          pendingAck = registerPendingAck(chipId, chatId)
          msg = await session.client.sendMessage(chatId, pttMedia, { sendAudioAsVoice: true })
          sentAsPtt = true
          console.log('[Chip] Áudio enviado como nota de voz PTT (OGG Opus)')
        }
      } catch (convErr) {
        console.warn('[Chip] Conversão OGG falhou:', convErr.message)
      } finally {
        try { fs.unlinkSync(tmpIn) } catch {}
        try { fs.unlinkSync(tmpOut) } catch {}
      }
      if (!sentAsPtt) {
        pendingAck = registerPendingAck(chipId, chatId)
        msg = await session.client.sendMessage(chatId, media, { sendAudioAsVoice: true })
        console.log('[Chip] Áudio enviado sem conversão')
      }
    } else {
      const opts = {}
      if (caption) opts.caption = caption
      pendingAck = registerPendingAck(chipId, chatId)
      msg = await session.client.sendMessage(chatId, media, opts)
    }
    let msgId = extractMsgId(msg)
    if (msgId) pendingAck?.cancel(); else msgId = await pendingAck?.promise
    const outType = isAudio ? 'audio' : req.file.mimetype.startsWith('image/') ? 'image' : req.file.mimetype.startsWith('video/') ? 'video' : 'document'
    const convId = getConvId(chipId, chatId)
    fireWebhooks('message_sent', { chipId, to: chatId, msgId, conversationId: convId })
    res.json({ ok: true, msgId })
    setTimeout(() => broadcast('chip_outbound', { chipId, to: chatId, msgId, type: outType, mediaFileName: req.file.originalname || null, caption: caption || null, timestamp: Date.now(), conversationId: convId }), 300)
  } catch (e) {
    console.error('[Chip send-media]', e.message)
    res.status(500).json({ error: e.message })
  }
})

// ── Response Stats ────────────────────────────────────────────────────────────

app.get('/api/responses/stats', (_req, res) => {
  const totalSent = chipCampaignState.sentNumbers.size
  const now = Date.now()
  res.json({
    totalSent,
    totalResponses: responseStats.totalResponses,
    responseRate: totalSent > 0 ? ((responseStats.totalResponses / totalSent) * 100).toFixed(2) : 0,
    last24h: responseStats.responses.filter(r => now - r.timestamp < 86400000).length,
    last7d: responseStats.responses.filter(r => now - r.timestamp < 604800000).length,
    lastResponseAt: responseStats.lastResponseAt,
    recent: responseStats.responses.slice(-20)
  })
})

// ── Interaction rate — cross-reference sent numbers with responders ───────────

app.post('/api/chip-campaign/interaction-rate', (req, res) => {
  // sentContacts: [{number, sentAt}] — sentAt is ms timestamp of when dispatch occurred
  // falls back to sentNumbers (legacy) for backwards compat
  const { sentContacts, sentNumbers } = req.body

  let contacts = []
  if (Array.isArray(sentContacts) && sentContacts.length > 0) {
    contacts = sentContacts  // preferred: [{number, sentAt}]
  } else if (Array.isArray(sentNumbers) && sentNumbers.length > 0) {
    contacts = sentNumbers.map(n => ({ number: n, sentAt: 0 }))  // legacy: no timestamp filter
  }

  if (contacts.length === 0) {
    return res.json({ sent: 0, interacted: 0, rate: '0%', interactedNumbers: [] })
  }

  const interactedNumbers = []
  for (const { number, sentAt } of contacts) {
    const clean = String(number).replace(/\D/g, '')
    const short = clean.startsWith('55') ? clean.slice(2) : clean

    // Only count responses received AFTER the dispatch timestamp for this contact
    const responded = responseStats.responses.some(r => {
      if (sentAt && r.timestamp && r.timestamp * 1000 < sentAt) return false  // response before dispatch
      const rClean = String(r.from || '').replace(/\D/g, '').replace(/^55/, '')
      return rClean === clean || rClean === short || rClean.endsWith(short) || short.endsWith(rClean)
    })

    if (responded) interactedNumbers.push(number)
  }

  const sent = contacts.length
  const interacted = interactedNumbers.length
  res.json({
    sent,
    interacted,
    notInteracted: sent - interacted,
    rate: sent > 0 ? ((interacted / sent) * 100).toFixed(1) + '%' : '0%',
    interactedNumbers,
  })
})

// ── Blast engagement — cross-reference Meta inbound msgs with recipient list ────
app.post('/api/blast/engagement', (req, res) => {
  const { recipients, sentAt: blastSentAt } = req.body
  // recipients: [{phone, sentAt?}]  sentAt in ms
  if (!Array.isArray(recipients) || recipients.length === 0) {
    return res.json({ engaged: 0, total: 0, rate: '0%', engagedPhones: [] })
  }
  const engagedPhones = []
  for (const { phone, sentAt } of recipients) {
    const threshold = sentAt || blastSentAt || 0
    const clean = String(phone).replace(/\D/g, '')
    const short = clean.startsWith('55') ? clean.slice(2) : clean
    const responded = metaResponseStats.responses.some(r => {
      if (threshold && r.timestamp < threshold) return false
      const rClean = String(r.from || '').replace(/\D/g, '').replace(/^55/, '')
      return rClean === clean || rClean === short || rClean.endsWith(short) || short.endsWith(rClean)
    })
    if (responded) engagedPhones.push(phone)
  }
  const total = recipients.length
  const engaged = engagedPhones.length
  res.json({ engaged, total, rate: total > 0 ? ((engaged / total) * 100).toFixed(1) + '%' : '0%', engagedPhones })
})

app.get('/api/chip-campaign/history', (_req, res) => {
  res.json(loadCampaigns())
})

app.delete('/api/chip-campaign/history/:id', (req, res) => {
  const { id } = req.params
  const list = loadCampaigns().filter(c => c.id !== id)
  try {
    fs.writeFileSync(CAMPAIGNS_FILE, JSON.stringify(list, null, 2))
    res.json({ ok: true })
  } catch (e) {
    res.status(500).json({ error: e.message })
  }
})

// ── Autobot Routes ────────────────────────────────────────────────────────────

app.get('/api/autobot/rules', (_req, res) => {
  res.json({ ...autoBotData, contactStates: Object.keys(contactBotState).length })
})

app.post('/api/autobot/rules', (req, res) => {
  const body = req.body
  if (body.rules !== undefined) autoBotData.rules = body.rules
  if (body.workingHours !== undefined) autoBotData.workingHours = body.workingHours
  if (body.antiSpamMinutes !== undefined) autoBotData.antiSpamMinutes = body.antiSpamMinutes
  if (body.aiEnabled !== undefined) autoBotData.aiEnabled = body.aiEnabled
  if (body.escalationWord !== undefined) autoBotData.escalationWord = body.escalationWord
  if (body.active !== undefined) autoBotData.active = body.active
  saveAutoBotData(autoBotData)
  res.json({ ok: true })
})

app.post('/api/autobot/toggle', (req, res) => {
  autoBotData.active = req.body.active !== undefined ? req.body.active : !autoBotData.active
  saveAutoBotData(autoBotData)
  broadcast('autobot', { type: 'status', active: autoBotData.active })
  res.json({ ok: true, active: autoBotData.active })
})

app.post('/api/autobot/unpause', (req, res) => {
  const { contact } = req.body
  autoBotData.pausedContacts = (autoBotData.pausedContacts || []).filter(c => c !== contact)
  saveAutoBotData(autoBotData)
  res.json({ ok: true })
})

// ── AI Routes ─────────────────────────────────────────────────────────────────

app.post('/api/ai/humanize', async (req, res) => {
  const { message, name, vars, tone, greetings } = req.body
  const contact = { name: name || '', vars: vars || {} }
  try {
    const result = await humanizeWithAI(message, contact, tone || 'amigavel', greetings)
    res.json({ humanized: result.text, original: message, aiOk: result.ok, reason: result.reason })
  } catch (e) {
    res.json({ humanized: humanizeBasic(message, contact, greetings), original: message })
  }
})

// ── FGTS Simulation Routes ────────────────────────────────────────────────────

const SUPABASE_URL = process.env.SUPABASE_URL || 'https://hfgpwmgqtjjmbtpzbghs.supabase.co/rest/v1'
const SUPABASE_KEY = process.env.SUPABASE_KEY

let _v8TokenCache = null
let _v8TokenExpAt = 0

async function getV8Token() {
  if (_v8TokenCache && Date.now() / 1000 < _v8TokenExpAt - 300) return _v8TokenCache
  const res = await axios.get(`${SUPABASE_URL}/v8_TOKEN_duplicate?id=eq.1&limit=1`, {
    headers: { apikey: SUPABASE_KEY, Authorization: `Bearer ${SUPABASE_KEY}` },
    timeout: 10000,
  })
  const rows = res.data
  if (!rows?.length) throw new Error('Token V8 não encontrado no Supabase')
  const token = rows[0].token
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
    _v8TokenExpAt = payload.exp || 0
  } catch { _v8TokenExpAt = 0 }
  _v8TokenCache = token
  console.log('[FGTS] Token V8 carregado do Supabase, exp:', new Date(_v8TokenExpAt * 1000).toISOString())
  return token
}

const FGTS_PROXIES = [
  '104.252.20.145:6077:wlzjsmwz:db8o122f230k',
  '104.252.92.91:6025:wlzjsmwz:db8o122f230k',
  '85.198.47.128:6396:wlzjsmwz:db8o122f230k',
  '108.165.53.166:6905:wlzjsmwz:db8o122f230k',
  '104.253.91.39:6472:wlzjsmwz:db8o122f230k',
  '85.198.47.215:6483:wlzjsmwz:db8o122f230k',
  '108.165.205.189:5426:wlzjsmwz:db8o122f230k',
  '92.112.171.67:6035:wlzjsmwz:db8o122f230k',
  '92.112.175.219:6492:wlzjsmwz:db8o122f230k',
  '92.112.171.228:6196:wlzjsmwz:db8o122f230k',
]
let fgtsProxyIdx = 0

function getFgtsProxyAgent() {
  const entry = FGTS_PROXIES[fgtsProxyIdx % FGTS_PROXIES.length]
  fgtsProxyIdx++
  const [host, port, user, pass] = entry.split(':')
  return new HttpsProxyAgent(`http://${user}:${pass}@${host}:${port}`)
}

const QUERYBUSCAS_COOKIE = 'auth_token=eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpZCI6MjU5LCJ1c2VybmFtZSI6Iml6YWx0aW5hMjAyNmZlcnJlaXJhQGdtYWlsLmNvbSIsInBsYW5vIjoibWVuc2FsIiwiZGlhcyI6MzAsInRpcG8iOiJjbGllbnRlIiwic2Vzc2lvblRva2VuIjoiZmE3NmEzYjZlNDlkODhiMjc4NThlMjQ1ODE2NjllZGQ2NTk1NzNjN2FhNTVjYjNkYWQ0YTg1NWEzMzI3MmEyNiIsImlhdCI6MTc4MjcwNTE0MiwiZXhwIjoxNzgzMzA5OTQyfQ.KmAvuxnrr1tRLuOcdPrYFZmdxjlrj38Of-b7CHLjIsY'

function padCpf(cpf) {
  return String(cpf).replace(/\D/g, '').padStart(11, '0')
}

// Faz UMA chamada ao balance bms. Retorna o rawData ou null.
async function callBalance(cpf, token) {
  const res = await axios.post('https://bff.v8sistema.com/fgts/balance', {
    documentNumber: padCpf(cpf), provider: 'bms',
  }, { headers: { Authorization: `Bearer ${token}` }, timeout: 25000 })
  console.log('[FGTS] balance status=', res.status, 'data=', JSON.stringify(res.data)?.slice(0, 400))
  return res.data ?? null
}

// Extrai item com id de várias estruturas de resposta
function extractBalanceItem(rawData) {
  if (!rawData) return null
  const candidates = [
    rawData,
    rawData?.data,
    Array.isArray(rawData?.data) ? rawData.data[0] : null,
    Array.isArray(rawData) ? rawData[0] : null,
  ]
  return candidates.find(c => c?.id) ?? null
}

// FASE 1 — CONSULTA SALDO: poll até null (autorizado) ou item com id
// FASE 2 — CONSULTA V8: quando null, tenta UMA vez mais para obter o item com id
async function queryFgtsBalance(cpf, token) {
  const docNumber = padCpf(cpf)

  // Fase 1: poll até não ser 400/429
  let gotNull = false
  for (let i = 0; i < 16; i++) {
    try {
      const raw = await callBalance(docNumber, token)
      if (raw === null) {
        console.log(`[FGTS] Fase1 t${i+1}: null → autorizado`)
        gotNull = true
        break
      }
      const item = extractBalanceItem(raw)
      if (item?.id) {
        console.log(`[FGTS] Fase1 t${i+1}: id=${item.id}`)
        return item
      }
      console.log(`[FGTS] Fase1 t${i+1}: sem id, aguardando...`)
      await new Promise(r => setTimeout(r, 5000))
    } catch (err) {
      const status = err.response?.status
      const detail = typeof err.response?.data === 'string' ? err.response.data
        : (err.response?.data?.detail || err.response?.data?.message || '')
      const retry = status === 400 || status === 429 ||
        (typeof detail === 'string' && (detail.includes('Tente novamente') || detail.includes('Try spacing')))
      if (!retry) throw err
      console.log(`[FGTS] Fase1 t${i+1}: retry status=${status}`)
      await new Promise(r => setTimeout(r, 5000))
    }
  }

  if (!gotNull) throw new Error('Tempo limite excedido aguardando autorização FGTS')

  // Fase 2 (CONSULTA V8): null confirmou autorização — tenta de novo para pegar o item com id
  console.log('[FGTS] Fase2: null confirmado, aguardando 3s e consultando de novo...')
  await new Promise(r => setTimeout(r, 3000))
  for (let j = 0; j < 5; j++) {
    try {
      const raw2 = await callBalance(docNumber, token)
      if (raw2 !== null) {
        const item2 = extractBalanceItem(raw2)
        if (item2?.id) {
          console.log(`[FGTS] Fase2 t${j+1}: id=${item2.id}`)
          return item2
        }
      }
      console.log(`[FGTS] Fase2 t${j+1}: ainda null/sem id, aguardando 3s...`)
      await new Promise(r => setTimeout(r, 3000))
    } catch (err) {
      const status = err.response?.status
      const detail = typeof err.response?.data === 'string' ? err.response.data
        : (err.response?.data?.detail || err.response?.data?.message || '')
      const retry = status === 400 || status === 429 ||
        (typeof detail === 'string' && (detail.includes('Tente novamente') || detail.includes('Try spacing')))
      if (!retry) break
      await new Promise(r => setTimeout(r, 3000))
    }
  }

  // Fase 2 também retornou null — retorna null mesmo (autorizado, sem registro)
  console.log('[FGTS] Fase2: sem id obtido, retornando null')
  return null
}

app.post('/api/fgts/consultar', async (req, res) => {
  const { cpf, tabelaId } = req.body
  if (!cpf || !tabelaId) return res.status(400).json({ error: 'CPF e tabela são obrigatórios' })
  const cpfPad = padCpf(cpf)
  let token
  try { token = await getV8Token() } catch (e) { return res.status(500).json({ error: `Erro ao obter token V8: ${e.message}` }) }

  // 1. DELETE cache
  try {
    await axios.delete(
      `https://v8-bff-prod.yellowisland-b252a8a0.eastus.azurecontainerapps.io/fgts/balance/cache/${cpfPad}`,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 15000 }
    )
    console.log('[FGTS] Cache deletado, aguardando 8s para V8 iniciar o fetch...')
  } catch (e) {
    console.log('[FGTS] Cache delete falhou (continuando):', e.response?.status, e.message)
  }
  // Aguarda V8 iniciar o processamento assíncrono antes de pollar
  await new Promise(r => setTimeout(r, 8000))

  // 2. Consulta balance (bms) — duas fases
  let balanceItem = null
  try {
    balanceItem = await queryFgtsBalance(cpfPad, token)
    console.log('[FGTS] balance final:', balanceItem ? `id=${balanceItem.id}` : 'null')
  } catch (e) {
    const msg = e.response?.data?.detail || e.response?.data?.message || e.message
    return res.status(e.response?.status || 500).json({ error: `Erro ao consultar saldo: ${typeof msg === 'string' ? msg : JSON.stringify(msg)}` })
  }

  if (!balanceItem) {
    return res.status(422).json({ error: 'FGTS não encontrado para este CPF. Verifique se o CPF está no Saque-Aniversário.' })
  }

  // 3. Simulação
  const currentYear = new Date().getFullYear()
  const desiredInstallments = Array.from({ length: 10 }, (_, i) => {
    const y = currentYear + i
    return { year: y, totalAmount: 0, dueDate: `${y}-03-31` }
  })
  const balanceId = balanceItem.id
  const simBody = {
    simulationFeesId: tabelaId,
    balanceId,
    targetAmount: 0,
    documentNumber: balanceItem?.documentNumber || cpfPad,
    isInsured: true,
    desiredInstallments,
    provider: 'bms',
  }
  console.log('[FGTS] Simulação body:', JSON.stringify(simBody))
  try {
    const simRes = await axios.post('https://bff.v8sistema.com/fgts/simulations', simBody,
      { headers: { Authorization: `Bearer ${token}` }, timeout: 30000 })
    return res.json({ balance: balanceItem, simulation: simRes.data })
  } catch (e) {
    console.log('[FGTS] Simulação erro status=', e.response?.status, 'data=', JSON.stringify(e.response?.data)?.slice(0, 800))
    const d = e.response?.data
    const msg = (typeof d === 'string' ? d : d?.detail || d?.message || d?.error || JSON.stringify(d)) || e.message
    return res.status(e.response?.status || 500).json({ error: `Erro na simulação: ${msg}` })
  }
})

app.post('/api/fgts/proposta', async (req, res) => {
  const { cpf, tabelaId, pixKey, pixKeyType, simulationId, fgtsProposalsPeriods } = req.body
  if (!cpf || !pixKey || !simulationId) return res.status(400).json({ error: 'Campos obrigatórios ausentes' })
  const cpfPad = padCpf(cpf)
  let token
  try { token = await getV8Token() } catch (e) { return res.status(500).json({ error: `Erro ao obter token V8: ${e.message}` }) }

  // 1. Fetch CPF data from querybuscas
  let pessoaData = {}
  try {
    const proxyAgent = getFgtsProxyAgent()
    const r = await axios.get(`https://querybuscas.com/api/consultas/cpf/${cpfPad}`, {
      headers: { cookie: QUERYBUSCAS_COOKIE },
      httpsAgent: proxyAgent, httpAgent: proxyAgent,
      timeout: 20000
    })
    pessoaData = r.data || {}
    console.log('[FGTS] querybuscas OK para', cpfPad)
  } catch (e) {
    console.log('[FGTS] querybuscas falhou:', e.message)
  }

  // Extract pessoa fields
  const nome = pessoaData.nome || pessoaData.name || 'NOME NAO ENCONTRADO'
  const nomeMae = pessoaData.nomeMae || pessoaData.nome_mae || pessoaData.mother_name || 'MARINA DA SILVA'
  const dataNasc = (() => {
    const raw = pessoaData.dataNascimento || pessoaData.data_nascimento || pessoaData.nascimento || ''
    if (!raw) return ''
    const s = String(raw).trim()
    if (s.includes('T')) return s.split('T')[0]
    if (s.includes('/')) { const [d, m, y] = s.split('/'); return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}` }
    return s
  })()
  const end = pessoaData.endereco || {}
  const cep = (pessoaData.cep || end.cep || '').replace(/\D/g, '') || '89240000'
  const estado = pessoaData.uf || pessoaData.estado || end.uf || end.estado || 'SP'
  const bairro = pessoaData.bairro || end.bairro || 'CENTRO'
  const numero = pessoaData.numero || end.numero || '1'
  const cidade = pessoaData.cidade || pessoaData.municipio || end.cidade || end.municipio || 'SAO PAULO'
  const rua = pessoaData.logradouro || pessoaData.endereco_rua || end.logradouro || 'RUA UM'
  const tel = String(pessoaData.telefone || pessoaData.celular || pessoaData.phone || '').replace(/\D/g, '')
  const ddd = tel.length >= 11 ? tel.slice(0, 2) : '11'
  const phoneNum = tel.length >= 9 ? tel.slice(-9) : '998765449'

  // Random email from name
  const parts = nome.toLowerCase().trim().split(/\s+/).filter(Boolean)
  const emailBase = (parts[0] || '') + (parts[parts.length - 1] || '')
  const email = emailBase + (Math.floor(Math.random() * 1000) + 1) + (Math.random() > 0.5 ? '@gmail.com' : '@hotmail.com')

  // Shuffle first 6 digits of CPF → documentIdentificationNumber
  const cpfArr = cpfPad.slice(0, 6).split('')
  for (let i = cpfArr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [cpfArr[i], cpfArr[j]] = [cpfArr[j], cpfArr[i]]
  }

  try {
    const propRes = await axios.post('https://bff.v8sistema.com/fgts/proposal', {
      simulationFeesId: tabelaId,
      name: nome,
      individualDocumentNumber: cpfPad,
      documentIdentificationNumber: cpfArr.join(''),
      motherName: nomeMae,
      nationality: 'Brasileiro(a)',
      isPEP: false,
      email,
      birthDate: dataNasc,
      personType: 'natural',
      phone: phoneNum,
      phoneCountryCode: '55',
      phoneRegionCode: ddd,
      postalCode: cep,
      state: estado,
      neighborhood: bairro,
      addressNumber: numero,
      city: cidade,
      street: typeof rua === 'string' ? rua : 'RUA UM',
      complement: 'CASA',
      formalizationLink: '',
      maritalStatus: 'single',
      payment: { type: 'pix', data: { pix: pixKey, pix_key_type: pixKeyType } },
      fgtsProposalsPeriods: fgtsProposalsPeriods || [],
      fgtsSimulationId: simulationId,
      provider: 'bms'
    }, { headers: { Authorization: `Bearer ${token}` }, timeout: 60000 })
    res.json({ ok: true, proposal: propRes.data, pessoa: { nome, nomeMae, dataNasc } })
  } catch (e) {
    const msg = e.response?.data?.detail || e.response?.data?.message || e.response?.data?.title || e.message
    res.status(e.response?.status || 500).json({ error: typeof msg === 'string' ? msg : JSON.stringify(msg) })
  }
})

// ── Server startup: restore saved chip sessions ───────────────────────────────

function restoreChipSessions() {
  const saved = loadRegistry()
  if (saved.length > 0) {
    console.log(`[Chips] Restaurando ${saved.length} sessão(ões)...`)
    saved.forEach(({ id, temperature, proxy }) => {
      chipSessions[id] = { client: null, status: 'connecting', number: null, isReady: false, reconnectAttempts: 0, temperature: temperature || 'frio', proxy: proxy || null }
      setTimeout(() => initChip(id), 2000)
    })
  }
}

// Garante que qualquer erro não tratado retorne JSON, nunca HTML
app.use((err, req, res, next) => {
  console.error('[Express error]', err)
  if (!res.headersSent) res.status(500).json({ error: err?.message || 'Erro interno do servidor' })
})

const PORT = process.env.PORT ?? 3001
server.listen(PORT, () => {
  console.log(`✅ CRM Backend running on http://localhost:${PORT}`)
  console.log(`📡 WebSocket ready on ws://localhost:${PORT}/ws`)
  console.log(`🔗 Webhook endpoint: http://localhost:${PORT}/api/webhook`)
  startProxyRotator()
  restoreChipSessions()
})
