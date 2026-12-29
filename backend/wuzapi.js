'use strict'
// Integração com o serviço "Wuzapi" (asternic/wuzapi, biblioteca whatsmeow),
// usada em BETA como teste de entrega de mensagens com botão nativo. Imagem
// oficial do Docker Hub, sem build próprio. O wuzapi modela cada número
// conectado como um "usuário" com um token próprio — mantemos um registro
// local (nome amigável -> token/id) pra expor uma interface simples de
// instâncias.
const axios = require('axios')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { applyVars, resolvePayload, normalizeBrazilPhone, randDelaySec, createTemplateSpinner, createShuffleBag } = require('./campaignVars')
const stealth = require('./wuzapiStealth')

const WUZAPI_URL = process.env.WUZAPI_URL || 'http://wuzapi:8080'
const WUZAPI_ADMIN_TOKEN = process.env.WUZAPI_ADMIN_TOKEN || ''
// URL que o próprio wuzapi chama quando chega mensagem — precisa ser
// alcançável a partir do container do wuzapi (rede crm-internal).
const WUZAPI_WEBHOOK_URL = process.env.WUZAPI_WEBHOOK_URL || 'http://backend:3001/api/wuzapi/webhook'

const DATA_DIR = path.join(__dirname, 'data')
const INSTANCES_FILE = path.join(DATA_DIR, 'wuzapi_instances.json')
const HISTORY_FILE = path.join(DATA_DIR, 'wuzapi_campaigns_history.json')
const MATURADOR_JOURNEY_FILE = path.join(DATA_DIR, 'wuzapi_maturador_journey.json')
const MATURADOR_SETTINGS_FILE = path.join(DATA_DIR, 'wuzapi_maturador_settings.json')

// Mesma biblioteca de fotos/áudios usada pelo maturador dos chips (whatsapp-web.js)
// — um único lugar pra gerenciar mídia, reaproveitado pelos dois maturadores.
const MATURADOR_MEDIA_DIR = path.join(DATA_DIR, 'maturador_media')
const MATURADOR_IMAGES_DIR = path.join(MATURADOR_MEDIA_DIR, 'images')
const MATURADOR_AUDIOS_DIR = path.join(MATURADOR_MEDIA_DIR, 'audios')

let _broadcast = () => {}
let _getConvId = (channel, contact) => `${channel}:${contact}`

function init({ broadcast, getConvId }) {
  if (broadcast) _broadcast = broadcast
  if (getConvId) _getConvId = getConvId
  resyncAllWebhooks()
  startWuzapiWatchdog()
  // Campanha interrompida por reinício do servidor/deploy: retoma sozinha.
  setTimeout(() => {
    try { resumePersistedCampaign() } catch (e) { console.error('[Wuzapi] Erro ao retomar campanha:', e.message) }
  }, 20000)
}

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true })
}

function admin() {
  return axios.create({ baseURL: WUZAPI_URL, timeout: 15000, headers: { Authorization: WUZAPI_ADMIN_TOKEN } })
}

function userClient(token) {
  return axios.create({ baseURL: WUZAPI_URL, timeout: 20000, headers: { Token: token } })
}

// ── Registro local (nome amigável -> token/id do wuzapi) ────────────────────

function loadRegistry() {
  try {
    if (fs.existsSync(INSTANCES_FILE)) return JSON.parse(fs.readFileSync(INSTANCES_FILE, 'utf8'))
  } catch (e) {}
  return {}
}

function saveRegistry(reg) {
  try {
    ensureDataDir()
    fs.writeFileSync(INSTANCES_FILE, JSON.stringify(reg, null, 2))
  } catch (e) { console.error('[Wuzapi] Erro ao salvar registro:', e.message) }
}

// ── Instâncias ──────────────────────────────────────────────────────────────

// Última leitura bem-sucedida de /admin/users — usada como fallback quando
// essa chamada falha pontualmente (ex.: wuzapi ocupado processando o envio
// de uma campanha em andamento), pra não mentir que TODAS as instâncias
// caíram só porque essa checagem específica não respondeu a tempo uma vez.
// Isso já disparava reconexão automática desnecessária pelo watchdog e
// mostrava o canal selecionado como "desconectado" na tela no meio de um
// disparo que continuava funcionando normalmente por trás.
let _lastKnownInstances = []

async function listInstances() {
  const registry = loadRegistry()
  const names = Object.keys(registry)
  if (names.length === 0) return []

  let remoteUsers = []
  try {
    const { data } = await admin().get('/admin/users')
    // Respostas do wuzapi vêm envelopadas em {code, data, success}, não no
    // formato plano documentado — confirmado testando direto contra o serviço.
    remoteUsers = Array.isArray(data?.data) ? data.data : []
  } catch (e) {
    return names.map(name => {
      const cached = _lastKnownInstances.find(i => i.name === name)
      return cached || { name, label: registry[name].label || null, status: 'disconnected', hasQr: false, qr: null }
    })
  }

  const result = names.map(name => {
    const entry = registry[name]
    const remote = remoteUsers.find(u => u.token === entry.token)
    if (!remote) return { name, label: entry.label || null, status: 'disconnected', hasQr: false, qr: null }
    const hasQr = Boolean(remote.qrcode)
    // "connected" no wuzapi só indica que o socket com o WhatsApp está aberto
    // — fica true mesmo antes de escanear o QR. "loggedIn" é quem confirma
    // que o número está de fato pareado/autenticado.
    const status = remote.loggedIn ? 'connected' : (hasQr ? 'qr' : (remote.connected ? 'connecting' : 'disconnected'))
    return {
      name,
      label: entry.label || null,
      status,
      hasQr,
      qr: hasQr ? remote.qrcode : null,
      jid: remote.jid || null,
      proxyUrl: remote.proxy_config?.proxy_url || remote.proxy_url || null,
      proxyEnabled: Boolean(remote.proxy_config?.enabled),
    }
  })
  _lastKnownInstances = result
  return result
}

async function createInstance(name, label, proxyUrl, proxyEnabled) {
  const registry = loadRegistry()
  let entry = registry[name]

  if (!entry) {
    const token = crypto.randomBytes(20).toString('hex')
    const { data } = await admin().post('/admin/users', {
      name,
      token,
      webhook: WUZAPI_WEBHOOK_URL,
      events: 'Message,ReadReceipt',
    })
    entry = { token, userId: data?.data?.id ?? null, label: label || null }
    registry[name] = entry
    saveRegistry(registry)
  } else if (label && label !== entry.label) {
    entry.label = label
    registry[name] = entry
    saveRegistry(registry)
  }

  // Garante o webhook configurado mesmo pra instâncias criadas antes dessa
  // funcionalidade existir (o registro local não muda, então precisa
  // reconfirmar do lado do wuzapi a cada (re)conexão). Pra instância recém
  // criada, o usuário pode não estar imediatamente disponível pro wuzapi
  // aceitar chamadas autenticadas com o token — sem retry, essa chamada
  // falhava silenciosamente logo após criar e a instância nunca recebia
  // mensagens no CRM (o próximo reconectar já funcionava, porque por aí o
  // wuzapi já tinha processado o usuário novo).
  await ensureWuzapiWebhook(entry.token)

  // Se um proxy ja foi escolhido na criacao, aplica ANTES de conectar - o QR
  // (e o pareamento do dispositivo ao escaneá-lo) ja sai pelo proxy certo
  // desde o primeiro contato com o WhatsApp, em vez de nascer no IP direto
  // do servidor e so trocar de proxy depois de ja pareado.
  if (proxyEnabled && proxyUrl) {
    await setProxy(name, proxyUrl, true)
  }

  await connectSession(entry.token)

  let qr = null
  try {
    const { data } = await userClient(entry.token).get('/session/qr')
    qr = data?.data?.QRCode || null
  } catch (e) { /* pode não ter QR ainda (sessão já pareada) */ }

  return { ok: true, instance: name, status: qr ? 'qr' : 'connecting', qr }
}

async function getInstanceStatus(name) {
  const entry = loadRegistry()[name]
  if (!entry) throw new Error('Instância não encontrada')
  const { data } = await userClient(entry.token).get('/session/status')
  const d = data?.data || {}
  const loggedIn = Boolean(d.LoggedIn ?? d.loggedIn)
  return { instance: name, status: loggedIn ? 'connected' : 'disconnected' }
}

async function getInstanceQr(name) {
  const entry = loadRegistry()[name]
  if (!entry) throw new Error('Instância não encontrada')
  const { data } = await userClient(entry.token).get('/session/qr')
  return { qr: data?.data?.QRCode || null }
}

async function disconnectInstance(name) {
  const entry = loadRegistry()[name]
  if (!entry) throw new Error('Instância não encontrada')
  await userClient(entry.token).post('/session/disconnect')
  return { ok: true }
}

async function logoutInstance(name) {
  const entry = loadRegistry()[name]
  if (!entry) throw new Error('Instância não encontrada')
  await userClient(entry.token).post('/session/logout')
  return { ok: true }
}

async function removeInstance(name) {
  const registry = loadRegistry()
  const entry = registry[name]
  if (!entry) throw new Error('Instância não encontrada')
  if (entry.userId) {
    try { await admin().delete(`/admin/users/${entry.userId}/full`) } catch (e) { /* segue removendo local mesmo se já não existir */ }
  }
  delete registry[name]
  saveRegistry(registry)
  return { ok: true }
}

function setLabel(name, label) {
  const registry = loadRegistry()
  if (!registry[name]) return
  registry[name].label = label
  saveRegistry(registry)
}

// Tenta configurar o webhook algumas vezes antes de desistir — cobre o caso
// de instância recém criada, onde o wuzapi pode levar um instante pra aceitar
// chamadas autenticadas com o token novo. Não lança erro no final: falha de
// webhook não deve impedir a instância de existir, só fica sem receber
// mensagens no CRM até o próximo reconectar tentar de novo.
async function ensureWuzapiWebhook(token) {
  const MAX_ATTEMPTS = 5
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await userClient(token).post('/webhook', { webhookurl: WUZAPI_WEBHOOK_URL, events: ['Message', 'ReadReceipt'] })
      return
    } catch (e) {
      if (attempt >= MAX_ATTEMPTS) {
        console.error('[Wuzapi] Falha ao configurar webhook após tentativas:', e.message)
        return
      }
      await new Promise(r => setTimeout(r, 400))
    }
  }
}

// Reconfirma o webhook de todas as instâncias já registradas — roda uma vez
// ao subir o backend, sem travar o startup (chamada solta, sem await lá
// fora). Cobre o caso de WUZAPI_WEBHOOK_URL ter mudado (ex.: trocar a URL
// interna pela pública, necessária pra instâncias com proxy — ver
// ensureWuzapiWebhook) sem precisar reconectar cada instância na mão.
async function resyncAllWebhooks() {
  const registry = loadRegistry()
  for (const name of Object.keys(registry)) {
    try { await ensureWuzapiWebhook(registry[name].token) } catch (e) {}
  }
}

// Watchdog: a cada poucos minutos, verifica todas as instâncias cadastradas
// e tenta reconectar sozinho qualquer uma que caiu (status "disconnected" —
// nem logada, nem com QR pendente, nem com socket aberto). Sessão pareada
// reconecta sem precisar de novo QR; se realmente precisar de QR (logout de
// verdade), /session/connect não resolve isso sozinho, mas não tem problema
// tentar — só não muda nada nesse caso.
const WUZAPI_WATCHDOG_INTERVAL_MS = 3 * 60 * 1000

async function reconnectDisconnectedWuzapiInstances() {
  let all
  try { all = await listInstances() } catch (e) { return }
  const registry = loadRegistry()
  // Instâncias em uso agora por um disparo de campanha em andamento nunca
  // devem ser tocadas aqui — um "disconnected" reportado nesse meio tempo é
  // bem mais provável de ser uma falha pontual da checagem de status (ver
  // fallback em listInstances) do que a sessão ter caído de verdade, e forçar
  // reconexão/reafirmar proxy no meio de um disparo é exatamente o tipo de
  // interferência que fazia o canal selecionado parecer "desconectar sozinho"
  // assim que a campanha começava.
  const dispatching = new Set(campaignState.current?.instanceNames || [])
  for (const inst of all) {
    if (inst.status !== 'disconnected') continue
    if (dispatching.has(inst.name)) continue
    const entry = registry[inst.name]
    if (!entry) continue
    try {
      // Reafirma o proxy configurado antes de reconectar — não dá pra confiar
      // cegamente que o wuzapi preserva esse estado sozinho num reinício do
      // próprio container dele; sem isso, uma instância com proxy poderia
      // voltar reconectando direto (sem proxy) depois de cair, e ninguém
      // perceberia (a tela continua mostrando "proxy ativado" porque isso vem
      // do valor configurado, não de uma confirmação de uso real).
      if (inst.proxyEnabled && inst.proxyUrl) {
        await setProxy(inst.name, inst.proxyUrl, true)
      }
      await connectSession(entry.token)
      console.log(`[Wuzapi] Instância "${inst.name}" estava desconectada — reconexão automática disparada${inst.proxyEnabled ? ' (proxy reafirmado)' : ''}.`)
    } catch (e) {
      console.error(`[Wuzapi] Falha ao reconectar automaticamente "${inst.name}":`, e.message)
    }
  }
}

function startWuzapiWatchdog() {
  reconnectDisconnectedWuzapiInstances()
  setInterval(() => { reconnectDisconnectedWuzapiInstances() }, WUZAPI_WATCHDOG_INTERVAL_MS)
}

async function connectSession(token) {
  try {
    await userClient(token).post('/session/connect', { Subscribe: ['Message'], Immediate: false })
  } catch (e) {
    // whatsmeow reconecta sessões salvas sozinho ao subir o container — se a
    // gente chamar /session/connect de novo nesse meio tempo, o wuzapi
    // responde erro "already connected". Não é falha, é o estado que já
    // queríamos alcançar.
    if (!/already connected/i.test(e?.response?.data?.error || e.message || '')) throw e
  }
}

// O wuzapi recusa mudar o proxy enquanto a sessão está conectada ("cannot
// set proxy while connected") — o /session/disconnect não garante que o
// estado interno já reflete a desconexão no exato instante em que retorna,
// então tenta de novo algumas vezes com um intervalo curto antes de desistir,
// em vez de expor esse detalhe de timing pra quem chama.
async function setProxy(name, proxyUrl, enabled) {
  const entry = loadRegistry()[name]
  if (!entry) throw new Error('Instância não encontrada')
  const payload = { proxy_url: enabled ? String(proxyUrl || '').trim() : '', enable: !!enabled }

  const MAX_ATTEMPTS = 6
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await userClient(entry.token).post('/session/proxy', payload)
      return { ok: true }
    } catch (e) {
      const msg = e?.response?.data?.error || e.message || ''
      if (attempt >= MAX_ATTEMPTS || !/connect/i.test(msg)) throw e
      await new Promise(r => setTimeout(r, 500))
    }
  }
}

// Desconecta (se estiver conectada), aplica o proxy e reconecta sozinho —
// fluxo padrão usado pela tela de configuração da instância pra trocar o
// proxy sem exigir passos manuais do usuário. O mesmo proxy fica valendo
// pra qualquer coisa que use essa sessão depois, maturador incluso (é a
// mesma sessão do wuzapi por trás do envio manual e do maturador).
async function setProxyAndReconnect(name, proxyUrl, enabled) {
  const entry = loadRegistry()[name]
  if (!entry) throw new Error('Instância não encontrada')

  try { await userClient(entry.token).post('/session/disconnect') } catch (e) { /* pode já estar desconectada */ }
  await setProxy(name, proxyUrl, enabled)
  await connectSession(entry.token)
  return { ok: true }
}

// ── Envio de botões ───────────────────────────────────────────────────────────

function cleanPhone(number) {
  return normalizeBrazilPhone(String(number || '').replace(/\D/g, ''))
}

// "no LID found for X@s.whatsapp.net from server" não é sobre PN vs LID
// cacheado — é porque o contato às vezes SÓ existe no WhatsApp como LID (sem
// JID de telefone nenhum, comum em contas no modo de privacidade mais novo).
// Forçar "@s.whatsapp.net" nesses casos falha sempre, porque esse endereço
// nunca existiu pra esse contato. Confirmado contra a API do wuzapi: /user/check
// pra um número que dava esse erro devolveu IsInWhatsapp:true com
// JID:"...@lid" — ou seja, o endereço de verdade é o LID, não o telefone.
// Resolve o JID real antes de mandar em vez de adivinhar o formato.
async function resolveWhatsappJid(client, phone) {
  try {
    const { data } = await client.post('/user/check', { Phone: [phone] })
    const user = (data?.data?.Users || data?.Users || [])[0]
    if (user?.IsInWhatsapp === false) return { jid: null, notOnWhatsapp: true }
    if (user?.JID) return { jid: user.JID, notOnWhatsapp: false }
  } catch (e) { /* endpoint indisponível — cai no fallback de telefone puro */ }
  return { jid: `${phone}@s.whatsapp.net`, notOnWhatsapp: false }
}

// Consulta vários números de uma vez (o /user/check aceita lista). Na
// campanha isso substitui o "consulta e manda na hora" contato a contato —
// uma rajada perfeita de consulta→envio é assinatura clássica de robô.
// Devolve Map(telefone limpo -> { jid, notOnWhatsapp }); números que o
// wuzapi não devolveu ficam fora do Map (o envio cai no resolve individual).
async function checkNumbersBatch(client, phones) {
  const out = new Map()
  if (!phones.length) return out
  const { data } = await client.post('/user/check', { Phone: phones })
  const users = data?.data?.Users || data?.Users || []
  users.forEach((u, idx) => {
    const key = cleanPhone(u?.Query || '') || phones[idx]
    if (!key) return
    if (u?.IsInWhatsapp === false) out.set(key, { jid: null, notOnWhatsapp: true })
    else if (u?.JID) out.set(key, { jid: u.JID, notOnWhatsapp: false })
  })
  return out
}

// JID do próprio número da instância (sem sufixo de dispositivo) — usado
// como "Participant" ao citar a mensagem de abertura na abordagem em 2 passos.
async function getOwnJid(client) {
  try {
    const { data } = await client.get('/session/status')
    const raw = data?.data?.Jid || data?.data?.jid || ''
    const user = String(raw).split('@')[0].split(':')[0]
    return user ? `${user}@s.whatsapp.net` : null
  } catch (e) { return null }
}

// "Digitando..." antes do envio: online -> digitando N s -> pausa. Falha de
// presença nunca impede o envio (é só disfarce).
async function simulateTyping(client, jid, seconds) {
  try { await client.post('/user/presence', { type: 'available' }) } catch (e) {}
  await sleep(stealth.randBetween(700, 1800))
  try { await client.post('/chat/presence', { Phone: jid, State: 'composing' }) } catch (e) {}
  await sleep(seconds * 1000)
  try { await client.post('/chat/presence', { Phone: jid, State: 'paused' }) } catch (e) {}
  await sleep(stealth.randBetween(300, 900))
}

async function goOffline(client) {
  try { await client.post('/user/presence', { type: 'unavailable' }) } catch (e) {}
}

// Texto simples — usado pra responder pelo Mensagens (equivalente ao envio
// normal de um chip comum).
async function sendText(instanceName, to, text) {
  const entry = loadRegistry()[instanceName]
  if (!entry) throw new Error('Instância não encontrada')
  const phone = cleanPhone(to)
  if (phone.length < 10) throw new Error('Número inválido')
  const client = userClient(entry.token)

  const { jid, notOnWhatsapp } = await resolveWhatsappJid(client, phone)
  if (notOnWhatsapp) throw new Error('Esse número não tem WhatsApp')

  const { data } = await client.post('/chat/send/text', {
    Phone: jid,
    Body: text || '',
  })
  if (!data) throw new Error('Falha ao enviar')
  return { ok: true, messageId: data?.Id || data?.data?.Id || null }
}

// payload: { text, footer, image?, buttons: [{ id, text, type?: 'reply'|'url', url? }] }
// Um único endpoint (/chat/send/buttons) cobre os 4 formatos do wizard —
// botões simples, link no botão (cta_url), imagem+botões e imagem+link —
// a única diferença é presença de Image e o "type" de cada botão.
// opts (usado pela campanha):
//   jid          — JID já resolvido em lote (pula o /user/check individual)
//   randomIds    — IDs de botão aleatórios por envio (sem "btn_0" fixo)
//   quote        — { id, text, participant }: manda o botão citando essa mensagem
async function sendButtons(instanceName, to, payload = {}, opts = {}) {
  const entry = loadRegistry()[instanceName]
  if (!entry) throw new Error('Instância não encontrada')
  const phone = cleanPhone(to)
  if (phone.length < 10) throw new Error('Número inválido')
  const client = userClient(entry.token)

  const buttons = (payload.buttons || []).filter(b => b?.text?.trim()).slice(0, 3).map((b, idx) => {
    const id = opts.randomIds ? stealth.randomButtonId() : (b.id || `btn_${idx}`)
    if (b.type === 'url' && b.url?.trim()) {
      return { type: 'cta_url', title: String(b.text).slice(0, 20), id, url: b.url.trim() }
    }
    return { type: 'reply', title: String(b.text).slice(0, 20), id }
  })
  if (buttons.length === 0) throw new Error('Adicione ao menos um botão')

  let jid = opts.jid
  if (!jid) {
    const r = await resolveWhatsappJid(client, phone)
    if (r.notOnWhatsapp) throw new Error('Esse número não tem WhatsApp')
    jid = r.jid
  }

  const body = {
    Phone: jid,
    Body: payload.text || '',
    Footer: payload.footer || undefined,
    Image: payload.image || undefined,
    Buttons: buttons,
  }
  if (opts.quote?.id && opts.quote?.participant) {
    body.ContextInfo = { StanzaID: opts.quote.id, Participant: opts.quote.participant }
    body.QuotedMessage = { conversation: opts.quote.text || '' }
  }
  const { data } = await client.post('/chat/send/buttons', body)
  if (!data) throw new Error('Falha ao enviar')
  return { ok: true, messageId: data?.Id || data?.data?.Id || null }
}

// Texto puro pra um JID já resolvido — mensagem de abertura da abordagem em
// 2 passos da campanha.
async function postTextToJid(client, jid, text) {
  const { data } = await client.post('/chat/send/text', { Phone: jid, Body: text || '' })
  if (!data) throw new Error('Falha ao enviar')
  return { ok: true, messageId: data?.Id || data?.data?.Id || null }
}

// Imagem/áudio avulsos — usados pelo maturador. O wuzapi aceita o mesmo
// formato de data URI base64 já usado no campo "Image" de /chat/send/buttons.
async function sendImage(instanceName, to, imageDataUri, caption) {
  const entry = loadRegistry()[instanceName]
  if (!entry) throw new Error('Instância não encontrada')
  const phone = cleanPhone(to)
  if (phone.length < 10) throw new Error('Número inválido')
  const client = userClient(entry.token)

  const { jid, notOnWhatsapp } = await resolveWhatsappJid(client, phone)
  if (notOnWhatsapp) throw new Error('Esse número não tem WhatsApp')

  const { data } = await client.post('/chat/send/image', {
    Phone: jid,
    Image: imageDataUri,
    Caption: caption || undefined,
  })
  if (!data) throw new Error('Falha ao enviar')
  return { ok: true, messageId: data?.Id || data?.data?.Id || null }
}

async function sendAudio(instanceName, to, audioDataUri) {
  const entry = loadRegistry()[instanceName]
  if (!entry) throw new Error('Instância não encontrada')
  const phone = cleanPhone(to)
  if (phone.length < 10) throw new Error('Número inválido')
  const client = userClient(entry.token)

  const { jid, notOnWhatsapp } = await resolveWhatsappJid(client, phone)
  if (notOnWhatsapp) throw new Error('Esse número não tem WhatsApp')

  const { data } = await client.post('/chat/send/audio', {
    Phone: jid,
    Audio: audioDataUri,
  })
  if (!data) throw new Error('Falha ao enviar')
  return { ok: true, messageId: data?.Id || data?.data?.Id || null }
}

// ── Mensagens recebidas (webhook do wuzapi) ──────────────────────────────────
//
// O wuzapi manda o evento cru do whatsmeow: postmap.event.Info (struct Go
// sem json tag — chaves em PascalCase) e postmap.event.Message (proto com
// tags camelCase). "instanceName" e "userID" vêm no nível raiz do payload
// porque o container está configurado com WEBHOOK_FORMAT=json. Confirmado
// testando direto contra o serviço (a documentação pública está incompleta
// nesse ponto): Chat/Sender/SenderAlt já vêm como STRING pronta
// "numero@servidor" (não um struct {User,Server} como o código-fonte do
// whatsmeow sugeria) — e contatos com "LID" (endereçamento novo e mais
// privado do WhatsApp) mandam o Chat/Sender como "id@lid", com o número de
// telefone de verdade só disponível em SenderAlt.
function preferPhoneJid(primary, alt) {
  if (typeof alt === 'string' && alt.endsWith('@s.whatsapp.net')) return alt
  return primary || null
}

// Mensagem mandada de um dispositivo vinculado (WhatsApp Web/Desktop, ou
// respondendo um botão por lá) costuma vir com um sufixo ":<deviceId>" antes
// do "@" (ex.: "5511999999999:90@s.whatsapp.net") — sem tirar isso, a mesma
// pessoa mandando de dispositivos diferentes vira "contatos" diferentes pro
// CRM (o match de conversa é por JID exato), e a resposta cai numa conversa
// nova em vez de continuar na conversa já existente com ela. JID de grupo
// não tem esse sufixo, então tirar isso não afeta grupos.
function stripDeviceSuffix(jid) {
  if (typeof jid !== 'string') return jid
  const at = jid.indexOf('@')
  if (at === -1) return jid
  return jid.slice(0, at).split(':')[0] + jid.slice(at)
}

// Resposta de botão nativo (o formato que o wuzapi usa pra enviar botões) —
// o proto marca esse campo como "oneof" no Go, então pode vir aninhado de
// mais de um jeito dependendo de como o encoding/json padrão (não o
// protojson) serializa a interface. Tenta os caminhos plausíveis; se nenhum
// bater, cai no log de depuração em handleWebhookMessage pra descobrir o
// formato real no próximo teste.
function extractNativeFlowResponse(msg) {
  const candidates = [
    msg?.interactiveResponseMessage?.nativeFlowResponseMessage,
    msg?.interactiveResponseMessage?.NativeFlowResponseMessage,
    msg?.interactiveResponseMessage?.InteractiveResponseMessage?.NativeFlowResponseMessage,
    msg?.interactiveResponseMessage?.InteractiveResponseMessage?.nativeFlowResponseMessage,
  ]
  const flow = candidates.find(Boolean)
  if (!flow) return null

  const paramsRaw = flow.paramsJSON || flow.paramsJson || flow.ParamsJSON
  if (typeof paramsRaw === 'string') {
    try {
      const parsed = JSON.parse(paramsRaw)
      return parsed.display_text || parsed.id || paramsRaw
    } catch {
      return paramsRaw
    }
  }
  return flow.name || flow.Name || null
}

function extractText(msg) {
  if (!msg) return ''
  if (typeof msg.conversation === 'string') return msg.conversation
  if (msg.extendedTextMessage?.text) return msg.extendedTextMessage.text
  if (msg.imageMessage?.caption) return msg.imageMessage.caption
  if (msg.videoMessage?.caption) return msg.videoMessage.caption
  if (msg.documentMessage?.caption) return msg.documentMessage.caption
  if (msg.buttonsResponseMessage?.selectedDisplayText) return msg.buttonsResponseMessage.selectedDisplayText
  if (msg.listResponseMessage?.title) return msg.listResponseMessage.title
  // Resposta de clique em botão "reply" (id/title simples, sem link) — mesmo
  // quando a gente manda o botão pelo formato novo (NativeFlowMessage, ver
  // extractNativeFlowResponse acima), o app do WhatsApp às vezes responde
  // nesse formato mais antigo/simples em vez de ecoar o mesmo formato de
  // envio. Confirmado em teste real (log cru da mensagem não reconhecida).
  const tplReply = msg.templateButtonReplyMessage
  if (tplReply) {
    const text = tplReply.selectedDisplayText || tplReply.SelectedDisplayText
      || tplReply.selectedId || tplReply.SelectedId
    if (text) return text
  }
  const nativeFlow = extractNativeFlowResponse(msg)
  if (nativeFlow) return nativeFlow
  return ''
}

function detectMedia(msg) {
  if (!msg) return null
  if (msg.imageMessage) return { type: 'image', mimetype: msg.imageMessage.mimetype || null }
  if (msg.videoMessage) return { type: 'video', mimetype: msg.videoMessage.mimetype || null }
  if (msg.audioMessage) return { type: 'audio', mimetype: msg.audioMessage.mimetype || null }
  if (msg.documentMessage) return { type: 'document', mimetype: msg.documentMessage.mimetype || null }
  if (msg.stickerMessage) return { type: 'image', mimetype: msg.stickerMessage.mimetype || null }
  return null
}

// Todo inbound (texto digitado OU clique em botão — extractText cobre os dois)
// conta como "interação" pra cruzar com quem recebeu campanha. Espelha
// responseStats do lado dos chips (whatsapp-web.js) em server.js.
const responseStats = { responses: [] }

function trackResponse(chat) {
  const clean = String(chat || '').split('@')[0].replace(/\D/g, '')
  if (!clean) return
  responseStats.responses.push({ from: clean, timestamp: Date.now() })
  if (responseStats.responses.length > 2000) responseStats.responses.shift()
}

function handleWebhookMessage(body) {
  if (body?.type !== 'Message') return
  const instanceName = body.instanceName
  const info = body.event?.Info
  const msg = body.event?.Message
  if (!instanceName || !info || info.IsFromMe) return
  if (!info.Chat) return

  const isGroup = !!info.IsGroup
  // Em DM, Chat e Sender são o mesmo contato — resolve pro JID de telefone
  // real quando o WhatsApp endereçou por LID. Em grupo, o Chat (grupo em si)
  // não tem ambiguidade; só o autor (Sender) pode vir como LID. Sempre tira o
  // sufixo de dispositivo (ver stripDeviceSuffix) pra não abrir uma conversa
  // nova toda vez que a pessoa responde de um dispositivo vinculado diferente.
  const chat = stripDeviceSuffix(isGroup ? info.Chat : preferPhoneJid(info.Chat, info.SenderAlt))
  const author = stripDeviceSuffix(isGroup ? preferPhoneJid(info.Sender, info.SenderAlt) : chat)
  if (!chat) return

  if (!isGroup) trackResponse(chat)

  const text = extractText(msg)
  const media = detectMedia(msg)
  if (!text && !media) {
    // Provavelmente reação/recibo (ignorado de propósito) — ou um formato de
    // resposta de botão que a extração ainda não reconhece. Loga a forma
    // crua pra descobrir rápido no próximo teste real, sem precisar
    // adivinhar de novo.
    if (msg && Object.keys(msg).length > 0) {
      console.log('[Wuzapi] mensagem sem texto/mídia reconhecidos, chaves:', JSON.stringify(Object.keys(msg)), JSON.stringify(msg).slice(0, 3000))
    }
    return
  }

  console.log('[Wuzapi] mensagem recebida:', JSON.stringify({ instanceName, chat, author, isGroup, text }))

  _broadcast('chip_message', {
    chipId: `wuzapi:${instanceName}`,
    from: chat,
    author,
    body: text || '',
    timestamp: info.Timestamp ? Math.floor(new Date(info.Timestamp).getTime() / 1000) : Math.floor(Date.now() / 1000),
    isGroup,
    groupName: null,
    pushname: info.PushName || null,
    contactNumber: isGroup ? null : chat.split('@')[0],
    msgType: media?.type || 'text',
    mediaUrl: null,
    mediaFileName: null,
    conversationId: _getConvId(`wuzapi:${instanceName}`, chat),
  })
}

// ── Recibos de entrega/leitura (evento ReadReceipt do wuzapi) ────────────────
// O wuzapi manda { type:'ReadReceipt', state:'Delivered'|'Read'|'ReadSelf',
// event:{ MessageIDs:[...] } }. Cada mensagem enviada pela campanha (botão e,
// na abordagem em 2 passos, também a abertura) fica indexada aqui pelo ID ->
// resultado do contato, pra campanha saber de verdade o que chegou.
const ACK_RANK = { delivered: 1, read: 2 }
const campaignMsgIndex = new Map() // messageId -> { result, campaignId, instance }
const finishedCampaignResults = new Map() // campaignId -> results (pra atualizar o histórico depois)
const pendingHistoryFlush = new Set()
let historyFlushTimer = null

function trackCampaignMsg(messageId, result, campaignId, instance) {
  if (!messageId) return
  campaignMsgIndex.set(messageId, { result, campaignId, instance })
  if (campaignMsgIndex.size > 30000) {
    // descarta os mais antigos (Map preserva ordem de inserção)
    const drop = campaignMsgIndex.size - 25000
    let n = 0
    for (const k of campaignMsgIndex.keys()) { if (n++ >= drop) break; campaignMsgIndex.delete(k) }
  }
}

// Recibo que chega depois da campanha terminar (pessoa abriu horas depois)
// também atualiza o histórico salvo — com debounce pra não reescrever o JSON
// a cada recibo.
function scheduleHistoryAckFlush(campaignId) {
  pendingHistoryFlush.add(String(campaignId))
  if (historyFlushTimer) return
  historyFlushTimer = setTimeout(() => {
    historyFlushTimer = null
    const ids = [...pendingHistoryFlush]
    pendingHistoryFlush.clear()
    try {
      const list = loadHistory()
      let changed = false
      for (const id of ids) {
        const rec = list.find(r => r.id === id)
        const live = finishedCampaignResults.get(id)
        if (!rec || !live) continue
        rec.results = live.map(r => ({ ...r }))
        rec.delivered = live.filter(r => r.ack).length
        rec.read = live.filter(r => r.ack === 'read').length
        changed = true
      }
      if (changed) fs.writeFileSync(HISTORY_FILE, JSON.stringify(list, null, 2))
    } catch (e) { console.error('[Wuzapi] Erro ao atualizar recibos no histórico:', e.message) }
  }, 5000)
}

function handleWebhookReceipt(body) {
  if (body?.type !== 'ReadReceipt') return
  const state = String(body.state || '')
  const ack = state === 'Read' ? 'read' : state === 'Delivered' ? 'delivered' : null
  if (!ack) return
  const ids = body.event?.MessageIDs || body.event?.MessageIds || []
  for (const id of ids) {
    const entry = campaignMsgIndex.get(id)
    if (!entry) continue
    const { result } = entry
    if ((ACK_RANK[result.ack] || 0) >= ACK_RANK[ack]) continue
    result.ack = ack
    if (!result.deliveredAt) result.deliveredAt = Date.now()
    if (ack === 'read') result.readAt = Date.now()
    if (campaignState.startedAt === entry.campaignId) {
      campaignState.receiptsSeen = (campaignState.receiptsSeen || 0) + 1
      _broadcast('wuzapi_campaign', { type: 'ack_update', number: result.number, messageId: id, ack })
    } else {
      scheduleHistoryAckFlush(entry.campaignId)
    }
  }
}

function handleWebhook(body) {
  try {
    handleWebhookMessage(body)
    handleWebhookReceipt(body)
  } catch (e) {
    console.error('[Wuzapi] Erro processando webhook:', e.message)
  }
}

// ── Campanha (só tipo "buttons" por enquanto — é o único motivo do teste) ────

const sleep = ms => new Promise(r => setTimeout(r, ms))

const campaignState = {
  running: false,
  paused: false,
  stopped: false,
  sentNumbers: new Set(),
  results: [],
  current: null,
  startedAt: null,
}

// ── Campanha salva em disco (sobrevive a reinício do servidor/deploy) ───────
// A campanha rodava só na memória: se o servidor reiniciasse no meio (já
// aconteceu — desligamento pelo provedor da VPS), ela sumia sem registro e a
// tela ficava parada em "Enviando...". Agora:
//   RUNNING_CONFIG_FILE  — gravado 1x no início: config + contatos na ordem
//                          sorteada (inclui as imagens, por isso não é
//                          regravado a cada envio)
//   RUNNING_PROGRESS_FILE — gravado a cada contato: resultados + próximo índice
// Ao subir, o backend retoma a campanha de onde parou (ver resumePersistedCampaign).
const RUNNING_CONFIG_FILE = path.join(DATA_DIR, 'wuzapi_campaign_running.json')
const RUNNING_PROGRESS_FILE = path.join(DATA_DIR, 'wuzapi_campaign_progress.json')

function persistCampaignConfig(data, contacts, startedAt) {
  try {
    ensureDataDir()
    fs.writeFileSync(RUNNING_CONFIG_FILE, JSON.stringify({ data: { ...data, contacts: undefined }, contacts, startedAt }))
  } catch (e) { console.error('[Wuzapi] Erro ao salvar campanha em disco:', e.message) }
}

function persistCampaignProgress(nextIndex) {
  if (!campaignState.startedAt) return
  try {
    const tmp = RUNNING_PROGRESS_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify({
      startedAt: campaignState.startedAt,
      nextIndex: nextIndex ?? campaignState.nextIndex ?? 0,
      paused: campaignState.paused,
      results: campaignState.results,
    }))
    fs.renameSync(tmp, RUNNING_PROGRESS_FILE)
    if (nextIndex != null) campaignState.nextIndex = nextIndex
  } catch (e) { console.error('[Wuzapi] Erro ao salvar progresso da campanha:', e.message) }
}

function clearPersistedCampaign() {
  for (const f of [RUNNING_CONFIG_FILE, RUNNING_PROGRESS_FILE]) {
    try { fs.rmSync(f, { force: true }) } catch (e) {}
  }
}

function loadPersistedCampaign() {
  try {
    if (!fs.existsSync(RUNNING_CONFIG_FILE)) return null
    const cfg = JSON.parse(fs.readFileSync(RUNNING_CONFIG_FILE, 'utf8'))
    let prog = { nextIndex: 0, results: [], paused: false }
    if (fs.existsSync(RUNNING_PROGRESS_FILE)) prog = JSON.parse(fs.readFileSync(RUNNING_PROGRESS_FILE, 'utf8'))
    if (!cfg?.data || !Array.isArray(cfg.contacts) || !cfg.startedAt) return null
    if (prog.startedAt && prog.startedAt !== cfg.startedAt) prog = { nextIndex: 0, results: [], paused: false }
    return { data: { ...cfg.data, contacts: cfg.contacts }, contacts: cfg.contacts, startedAt: cfg.startedAt, ...prog, startedAt: cfg.startedAt }
  } catch (e) {
    console.error('[Wuzapi] Campanha salva ilegível, descartando:', e.message)
    return null
  }
}

function loadHistory() {
  try {
    if (fs.existsSync(HISTORY_FILE)) return JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'))
  } catch (e) {}
  return []
}

function saveHistoryRecord(record) {
  try {
    ensureDataDir()
    const list = loadHistory()
    list.unshift(record)
    if (list.length > 100) list.splice(100)
    fs.writeFileSync(HISTORY_FILE, JSON.stringify(list, null, 2))
  } catch (e) { console.error('[Wuzapi] Erro ao salvar histórico:', e.message) }
}

function deleteHistoryRecord(id) {
  const list = loadHistory().filter(c => c.id !== id)
  ensureDataDir()
  fs.writeFileSync(HISTORY_FILE, JSON.stringify(list, null, 2))
}

// Campanha roda inteira no servidor — sem isso, a mensagem enviada nunca
// aparecia na conversa em Mensagens, então quando a resposta do botão
// chegava não tinha nenhum contexto do que foi mandado (igual abrir uma
// conversa do zero com só a resposta, sem a pergunta). Reaproveita o mesmo
// evento "chip_outbound" que os chips normais já usam pra ecoar mensagem
// enviada por fora da UI (envio via API/campanha).
function describeButtonPayload(payload) {
  const lines = [payload?.text || '']
  const buttons = payload?.buttons || []
  if (buttons.length) {
    lines.push(buttons.map(b => (b.type === 'url' ? `🔗 ${b.text}` : `▫️ ${b.text}`)).join('   '))
  }
  return lines.filter(Boolean).join('\n')
}

function broadcastOutboundEcho(instanceName, to, payload, messageId) {
  const phone = cleanPhone(to)
  if (phone.length < 10) return
  const chat = `${phone}@s.whatsapp.net`
  const chipId = `wuzapi:${instanceName}`
  _broadcast('chip_outbound', {
    chipId,
    to: chat,
    message: describeButtonPayload(payload),
    msgId: messageId || undefined,
    type: 'text',
    timestamp: Date.now(),
    conversationId: _getConvId(chipId, chat),
  })
}

// Circuito de segurança: mensagens de botão (recurso de Business API, "forjado"
// pelo whatsmeow) mandadas rápido demais pra números frios são um dos padrões
// mais fáceis de flagrar como spam. Depois de várias falhas seguidas o mais
// provável é a sessão ter caído (número desconectado/precisando de novo QR) —
// insistir só manda o resto da lista inteira pro vazio. Pausa longa a cada N
// envios reduz a assinatura de "disparo em massa" de um jeito que o delay
// curto entre contatos sozinho não cobre.
const CAMPAIGN_MAX_CONSECUTIVE_FAILURES = 3
const CAMPAIGN_BATCH_SIZE = 25
const CAMPAIGN_BATCH_PAUSE_MIN = 90
const CAMPAIGN_BATCH_PAUSE_MAX = 240

// Lista de imagens da campanha: "images" (novo, várias pra sortear) com
// fallback pro "image" único de campanhas/clientes antigos.
function campaignImages(payload) {
  const list = Array.isArray(payload?.images) && payload.images.length ? payload.images : (payload?.image ? [payload.image] : [])
  return list.filter(s => typeof s === 'string' && s)
}

// Versão leve do payload pra histórico/snapshot: guarda só a 1ª imagem
// (thumbnail) + quantidade, em vez de N base64 de vários MB no JSON.
function summarizePayload(payload) {
  if (!payload) return payload
  const images = campaignImages(payload)
  const { images: _omit, ...rest } = payload
  return { ...rest, image: images[0], imageCount: images.length || undefined }
}

// Freio por entrega: depois de mandar pelo menos FREIO_MIN_SAMPLE mensagens
// que já tiveram FREIO_GRACE_MS pra chegar, se menos de FREIO_MIN_RATE delas
// tiveram recibo de entrega, a instância sai da rotação — é o sinal clássico
// de número sendo filtrado/limitado pelo WhatsApp, e insistir só acelera o
// bloqueio. Só vale se o webhook de recibos estiver comprovadamente
// funcionando (pelo menos 1 recibo já chegou nessa campanha), pra uma falha
// do webhook não parar uma campanha saudável.
const FREIO_MIN_SAMPLE = 12
const FREIO_GRACE_MS = 4 * 60 * 1000
const FREIO_MIN_RATE = 0.2
// Quantos números consultar por vez no /user/check (em vez de 1 por envio)
const CHECK_BATCH_SIZE = 20

// resume (opcional): campanha salva em disco sendo retomada depois de um
// reinício — { contacts (já na ordem sorteada), results, nextIndex, startedAt, paused }.
async function runCampaign(data, resume = null) {
  const { name, payload, instanceNames, delayMin = 5, delayMax = 15, batchDelay, spinWithAI, firstNameOnly } = data
  // Ordem embaralhada: planilha costuma vir ordenada (números em sequência).
  // Na retomada mantém a ordem já sorteada (o índice salvo depende dela).
  const contacts = resume ? resume.contacts : stealth.shuffled(data.contacts || [])
  const imageBag = createShuffleBag(campaignImages(payload))
  const spinner = spinWithAI ? createTemplateSpinner(payload?.text || '') : null
  const openerTemplate = String(payload?.opener || '').trim()
  const openerSpinner = spinWithAI && openerTemplate ? createTemplateSpinner(openerTemplate) : null

  try {
    // Nenhuma dessas instâncias pode estar ocupada num maturador rodando —
    // dobrar o volume de mensagens na mesma sessão só aumenta o risco de
    // queda/ban, e as duas features brigariam pela mesma conexão.
    const busy = getBusyInstanceNames()
    const conflicting = instanceNames.filter(n => busy.has(n))
    if (conflicting.length) {
      throw new Error(`Essas instâncias já estão em uso pelo maturador: ${conflicting.join(', ')}. Pare o maturador nelas antes de disparar a campanha.`)
    }

    // Confere de verdade, instância por instância (chamada direta a
    // /session/status, não a listagem em lote de listInstances — essa pode
    // devolver um status momentaneamente errado por uma falha pontual do
    // wuzapi), se cada instância escolhida está mesmo logada ANTES de gastar
    // tentativas de envio nela.
    // Na retomada, as instâncias ainda podem estar reconectando (o servidor
    // acabou de subir) — espera até RESUME_WAIT_MS antes de desistir.
    const checkOffline = async () => {
      const statuses = await Promise.all(
        instanceNames.map(n => getInstanceStatus(n).catch(() => ({ instance: n, status: 'disconnected' })))
      )
      return statuses.filter(s => s.status !== 'connected').map(s => s.instance)
    }
    let offline = await checkOffline()
    if (resume) {
      const until = Date.now() + RESUME_WAIT_MS
      while (offline.length && Date.now() < until && !campaignState.stopped) {
        _broadcast('wuzapi_campaign', { type: 'resume_waiting', offline })
        await sleep(15000)
        offline = await checkOffline()
      }
      if (campaignState.stopped) throw new Error('Retomada cancelada')
    }
    if (offline.length) {
      throw new Error(`Essas instâncias não estão conectadas: ${offline.join(', ')}. Reconecte antes de iniciar o disparo.`)
    }

    // Recibos de entrega: garante a inscrição no ReadReceipt de cada
    // instância (já houve instância inscrita só em "Message", e aí a campanha
    // ficava cega) e guarda o JID próprio de cada uma (citação em 2 passos).
    const registry = loadRegistry()
    const clients = {}
    const ownJids = {}
    for (const n of instanceNames) {
      clients[n] = userClient(registry[n].token)
      await ensureWuzapiWebhook(registry[n].token)
      ownJids[n] = await getOwnJid(clients[n])
    }

    // Se o usuário configurou uma pausa de lote própria (mesma caixinha da via
    // Chips), usa os valores dele; senão cai na proteção padrão (sempre ativa).
    const bd = batchDelay?.enabled && batchDelay.everyMin > 0 && batchDelay.pauseMin > 0 ? batchDelay : null
    const batchSize = bd ? randDelaySec(bd.everyMin, bd.everyMax) : CAMPAIGN_BATCH_SIZE
    const batchPauseMin = bd ? bd.pauseMin : CAMPAIGN_BATCH_PAUSE_MIN
    const batchPauseMax = bd ? Math.max(bd.pauseMax, bd.pauseMin) : CAMPAIGN_BATCH_PAUSE_MAX

    const startedAt = resume ? resume.startedAt : Date.now()
    // Contato que estava "enviando" na hora da queda: não dá pra saber se a
    // mensagem saiu. Se já tinha ID, saiu; sem ID, marca como falha em vez
    // de reenviar (mandar 2x pro mesmo cliente é pior que pular 1).
    // Se o último contato reservado ainda nem tinha começado a enviar (sem
    // etapa registrada — caiu durante a consulta/"digitando"), nada saiu pra
    // ele: volta pra fila em vez de virar falha.
    if (resume?.results?.length) {
      const last = resume.results[resume.results.length - 1]
      if (last.status === 'sending' && !last.stage && !last.messageId && !last.openerId) {
        resume.results = resume.results.slice(0, -1)
        resume.nextIndex = last.index
      }
    }
    const priorResults = (resume?.results || []).map(r => r.status !== 'sending' ? r
      : r.messageId ? { ...r, status: 'success', sentAt: r.sentAt || Date.now() }
      : { ...r, status: 'failed', stage: undefined, error: r.openerId ? 'Servidor reiniciou depois da mensagem de abertura e antes do botão — não reenviado pra evitar duplicidade' : 'Interrompido no meio do envio (servidor reiniciou) — não reenviado pra evitar mensagem duplicada' })
    campaignState.results = priorResults
    campaignState.paused = !!resume?.paused
    campaignState.stopped = false
    campaignState.running = true
    campaignState.current = data
    campaignState.receiptsSeen = 0
    campaignState.startedAt = startedAt
    campaignState.nextIndex = resume?.nextIndex || 0
    let success = priorResults.filter(r => r.status === 'success').length
    let failed = priorResults.filter(r => r.status === 'failed').length
    let noWhatsapp = priorResults.filter(r => r.noWhatsapp).length
    let consecutiveFailures = 0
    let batchCount = 0
    let rrIndex = success
    let active = [...instanceNames]
    const sentByInstance = Object.fromEntries(instanceNames.map(n => [n, []]))
    for (const r of priorResults) {
      if (r.status === 'success') {
        if (r.via && sentByInstance[r.via]) sentByInstance[r.via].push({ at: r.sentAt || startedAt, result: r })
        campaignState.sentNumbers.add(r.number)
      }
      // recibos que chegarem depois da retomada continuam sendo contados
      trackCampaignMsg(r.messageId, r, startedAt, r.via)
      trackCampaignMsg(r.openerId, r, startedAt, r.via)
    }
    const jidCache = new Map()
    let warnedNoReceipts = false

    if (!resume) persistCampaignConfig(data, contacts, startedAt)
    persistCampaignProgress(campaignState.nextIndex)

    _broadcast('wuzapi_campaign', resume
      ? { type: 'resumed', instances: instanceNames, total: contacts.length, from: campaignState.nextIndex + 1, name, startedAt, results: priorResults, paused: campaignState.paused }
      : { type: 'started', instances: instanceNames, total: contacts.length, twoStep: !!openerTemplate })

    // Consulta "tem WhatsApp?" em lote, só quando o cache não tem o contato
    // da vez: pega os próximos CHECK_BATCH_SIZE ainda não consultados.
    async function ensureChecked(fromIdx, instanceName) {
      const phone = cleanPhone(contacts[fromIdx].number)
      if (jidCache.has(phone)) return
      const batch = []
      for (let j = fromIdx; j < contacts.length && batch.length < CHECK_BATCH_SIZE; j++) {
        const p = cleanPhone(contacts[j].number)
        if (p.length >= 10 && !jidCache.has(p) && !campaignState.sentNumbers.has(contacts[j].number) && !batch.includes(p)) batch.push(p)
      }
      try {
        const res = await checkNumbersBatch(clients[instanceName], batch)
        for (const [k, v] of res) jidCache.set(k, v)
      } catch (e) { /* sem cache -> sendButtons resolve individualmente */ }
    }

    // Freio por entrega (ver FREIO_*). Devolve o motivo se a instância deve sair.
    function deliveryBrake(instanceName) {
      if (!campaignState.receiptsSeen) return null
      const now = Date.now()
      const matured = sentByInstance[instanceName].filter(s => now - s.at >= FREIO_GRACE_MS)
      if (matured.length < FREIO_MIN_SAMPLE) return null
      const recent = matured.slice(-30)
      const delivered = recent.filter(s => s.result.ack).length
      const rate = delivered / recent.length
      if (rate >= FREIO_MIN_RATE) return null
      return `só ${delivered} de ${recent.length} mensagens (${Math.round(rate * 100)}%) chegaram nos aparelhos — o WhatsApp provavelmente está filtrando esse número`
    }

    // Aquecimento: o primeiro envio também espera um delay aleatório (mesma
    // faixa configurada pra entre contatos) em vez de sair na hora que o
    // usuário clica "Iniciar".
    const startIndex = campaignState.nextIndex || 0
    const warmup = stealth.humanDelaySec(delayMin, delayMax)
    _broadcast('wuzapi_campaign', { type: 'waiting', delay: warmup, next: startIndex + 1 })
    await sleep(warmup * 1000)

    for (let i = startIndex; i < contacts.length; i++) {
      if (campaignState.stopped) break
      while (campaignState.paused && !campaignState.stopped) await sleep(500)
      if (campaignState.stopped) break

      const contact = contacts[i]

      if (campaignState.sentNumbers.has(contact.number)) {
        _broadcast('wuzapi_campaign', { type: 'skipped', number: contact.number, current: i + 1, total: contacts.length })
        persistCampaignProgress(i + 1)
        continue
      }

      const result = { index: i, number: contact.number, name: contact.name || contact.number, status: 'sending' }
      campaignState.results.push(result)
      // "Reserva" o contato já com status 'sending': se o servidor cair agora,
      // a retomada sabe que esse contato estava em envio (ver priorResults).
      persistCampaignProgress(i + 1)
      _broadcast('wuzapi_campaign', { type: 'progress', contact: result, success, failed, total: contacts.length, current: i + 1 })

      const instanceName = active[rrIndex % active.length]
      rrIndex++
      const client = clients[instanceName]

      // Número sem WhatsApp: sai da lista sem gastar envio nem espera, e não
      // conta como falha seguida (não é sinal de instância caída).
      await ensureChecked(i, instanceName)
      const checked = jidCache.get(cleanPhone(contact.number))
      if (checked?.notOnWhatsapp) {
        result.status = 'failed'
        result.error = 'Número sem WhatsApp'
        result.noWhatsapp = true
        failed++
        noWhatsapp++
        _broadcast('wuzapi_campaign', { type: 'result', contact: result, success, failed })
        persistCampaignProgress(i + 1)
        continue
      }

      try {
        const jid = checked?.jid || (await resolveWhatsappJid(client, cleanPhone(contact.number))).jid
        // Spin roda em cima do template (placeholders ainda intactos) — só
        // depois disso os {{vars}} são resolvidos pro contato da vez.
        let text = payload.text
        if (spinner) {
          const spun = await spinner.next()
          text = spun.text
          _broadcast('wuzapi_campaign', spun.ok
            ? { type: 'spin', ok: true, number: contact.number }
            : { type: 'spin', ok: false, number: contact.number, reason: spun.reason })
        }
        // Variações sorteadas por envio: texto de cada botão e rodapé.
        // Imagem sorteada (sem repetir até passar por todas) e com hash único.
        const { images: _allImages, opener: _opener, ...baseTemplate } = payload
        const image = imageBag.next()
        const templateForContact = {
          ...baseTemplate,
          text,
          footer: stealth.pickVariant(payload.footer || '') || undefined,
          image: image ? stealth.uniquifyImageDataUri(image) : undefined,
          buttons: (payload.buttons || []).map(b => ({ ...b, text: stealth.pickVariant(b.text, b.variants).slice(0, 20), variants: undefined })),
        }
        const resolved = resolvePayload(templateForContact, contact, firstNameOnly)

        // Abordagem em 2 passos: texto puro primeiro (abre a conversa como
        // uma pessoa faria), depois o botão citando essa mensagem.
        let quote = null
        if (openerTemplate) {
          let openerText = openerTemplate
          if (openerSpinner) {
            const spunOpener = await openerSpinner.next()
            openerText = spunOpener.text
            _broadcast('wuzapi_campaign', { type: 'spin', part: 'opener', ok: spunOpener.ok, number: contact.number, reason: spunOpener.ok ? undefined : spunOpener.reason })
          }
          openerText = applyVars(openerText, contact, firstNameOnly)
          await simulateTyping(client, jid, stealth.typingSecondsFor(openerText))
          result.stage = 'opener'
          persistCampaignProgress()
          const op = await postTextToJid(client, jid, openerText)
          result.openerId = op.messageId || undefined
          trackCampaignMsg(op.messageId, result, startedAt, instanceName)
          broadcastOutboundEcho(instanceName, contact.number, { text: openerText }, op.messageId)
          quote = ownJids[instanceName] && op.messageId ? { id: op.messageId, text: openerText, participant: ownJids[instanceName] } : null
          // "lendo/pensando" antes de mandar a segunda parte
          await sleep(stealth.randBetween(4000, 11000))
        }

        await simulateTyping(client, jid, stealth.typingSecondsFor(resolved.text))
        result.stage = 'buttons'
        persistCampaignProgress()
        const sent = await sendButtons(instanceName, contact.number, resolved, { jid, randomIds: true, quote })
        delete result.stage
        await sleep(stealth.randBetween(800, 2500))
        await goOffline(client)

        result.status = 'success'
        result.via = instanceName
        result.sentAt = Date.now()
        if (sent?.messageId) result.messageId = sent.messageId
        trackCampaignMsg(sent?.messageId, result, startedAt, instanceName)
        sentByInstance[instanceName].push({ at: Date.now(), result })
        success++
        batchCount++
        consecutiveFailures = 0
        campaignState.sentNumbers.add(contact.number)
        _broadcast('wuzapi_campaign', { type: 'result', contact: result, success, failed })
        persistCampaignProgress(i + 1)
        broadcastOutboundEcho(instanceName, contact.number, resolved, sent?.messageId)
      } catch (e) {
        goOffline(client)
        result.status = 'failed'
        result.via = instanceName
        result.error = e?.response?.data?.error || e.message || 'Erro desconhecido'
        failed++
        consecutiveFailures++
        _broadcast('wuzapi_campaign', { type: 'result', contact: result, success, failed })
        persistCampaignProgress(i + 1)

        if (consecutiveFailures >= CAMPAIGN_MAX_CONSECUTIVE_FAILURES) {
          campaignState.stopped = true
          _broadcast('wuzapi_campaign', {
            type: 'circuit_break',
            reason: `⚠️ ${consecutiveFailures} envios seguidos falharam (último erro: "${result.error}") — pode ser a instância que caiu (pede novo QR) ou algo errado nos dados enviados (ex.: número sem DDI). Campanha parada automaticamente antes de mandar o resto da lista pro vazio.`,
          })
          break
        }
      }

      // Freio por entrega — confere todas as instâncias ativas a cada envio.
      for (const n of [...active]) {
        const why = deliveryBrake(n)
        if (!why) continue
        active = active.filter(x => x !== n)
        _broadcast('wuzapi_campaign', { type: 'instance_suspended', instance: n, reason: why, remaining: active })
      }
      if (!active.length) {
        campaignState.stopped = true
        _broadcast('wuzapi_campaign', {
          type: 'circuit_break',
          reason: '⚠️ Todas as instâncias foram freadas: as mensagens pararam de chegar nos aparelhos (sem recibo de entrega). Campanha parada pra proteger os números — espere algumas horas antes de disparar de novo.',
        })
        break
      }
      if (!warnedNoReceipts && !campaignState.receiptsSeen && success >= FREIO_MIN_SAMPLE &&
          Object.values(sentByInstance).flat().some(s => Date.now() - s.at >= FREIO_GRACE_MS)) {
        warnedNoReceipts = true
        _broadcast('wuzapi_campaign', { type: 'no_receipts' })
      }

      if (i < contacts.length - 1 && !campaignState.stopped) {
        // Pausa longa a cada N envios bem-sucedidos — quebra o padrão de
        // "disparo contínuo" que sozinho o delay curto entre contatos não cobre.
        if (batchCount >= batchSize) {
          const pause = Math.floor(Math.random() * (batchPauseMax - batchPauseMin + 1)) + batchPauseMin
          _broadcast('wuzapi_campaign', { type: 'batch_pause', seconds: pause, batchCount })
          await sleep(pause * 1000)
          batchCount = 0
        }
        const delay = stealth.humanDelaySec(delayMin, delayMax)
        _broadcast('wuzapi_campaign', { type: 'waiting', delay, next: i + 2 })
        await sleep(delay * 1000)
      }
    }

    // Dá um tempo pros últimos recibos chegarem antes de fechar o relatório
    // (os que chegarem depois atualizam o histórico salvo do mesmo jeito).
    if (success > 0 && !campaignState.stopped) await sleep(10000)

    const delivered = campaignState.results.filter(r => r.ack).length
    const read = campaignState.results.filter(r => r.ack === 'read').length
    _broadcast('wuzapi_campaign', { type: 'done', success, failed, delivered, read, noWhatsapp, total: contacts.length, results: campaignState.results })

    finishedCampaignResults.set(startedAt.toString(), campaignState.results)
    if (finishedCampaignResults.size > 5) finishedCampaignResults.delete(finishedCampaignResults.keys().next().value)

    saveHistoryRecord({
      id: startedAt.toString(),
      name: name || 'Campanha Wuzapi',
      messageType: 'buttons',
      payload: summarizePayload(payload),
      spinWithAI: !!spinWithAI,
      twoStep: !!openerTemplate,
      startedAt,
      endedAt: Date.now(),
      total: contacts.length,
      success,
      failed,
      delivered,
      read,
      noWhatsapp,
      skipped: contacts.length - success - failed,
      results: campaignState.results.map(r => ({ ...r })),
    })

    clearPersistedCampaign()
    campaignState.running = false
    campaignState.current = null
    campaignState.startedAt = null
  } catch (e) {
    // Falhou antes/durante o setup (instância indisponível, conflito com
    // maturador, etc.) — sem isso o erro só aparecia no console do servidor:
    // a rota de start já tinha respondido "ok" pro front antes de chamar essa
    // função (ver /api/wuzapi-campaign/start em server.js), então sem um
    // broadcast aqui o usuário via a campanha "sumir" sem nenhuma explicação.
    _broadcast('wuzapi_campaign', {
      type: 'circuit_break',
      reason: resume
        ? `⚠️ Não foi possível retomar a campanha "${name || 'Campanha Wuzapi'}" depois do reinício do servidor: ${e.message}. O que já tinha sido enviado ficou salvo no histórico.`
        : `⚠️ Não foi possível iniciar o disparo: ${e.message}`,
    })
    // Retomada que não deu certo: guarda o parcial no histórico em vez de
    // perder o registro do que já foi enviado.
    if (resume) {
      const results = (campaignState.results?.length ? campaignState.results : resume.results || [])
      saveHistoryRecord({
        id: String(resume.startedAt),
        name: `${name || 'Campanha Wuzapi'} (interrompida)`,
        messageType: 'buttons',
        payload: summarizePayload(payload),
        spinWithAI: !!spinWithAI,
        twoStep: !!String(payload?.opener || '').trim(),
        startedAt: resume.startedAt,
        endedAt: Date.now(),
        total: contacts.length,
        success: results.filter(r => r.status === 'success').length,
        failed: results.filter(r => r.status === 'failed').length,
        delivered: results.filter(r => r.ack).length,
        read: results.filter(r => r.ack === 'read').length,
        skipped: contacts.length - results.length,
        results: results.map(r => ({ ...r })),
      })
    }
    clearPersistedCampaign()
    campaignState.running = false
    campaignState.current = null
    campaignState.startedAt = null
  }
}

// Ao subir o backend: se havia campanha em andamento salva em disco
// (servidor reiniciou/deploy no meio), retoma de onde parou. Espera um pouco
// antes pro wuzapi e as sessões subirem; runCampaign ainda espera até
// RESUME_WAIT_MS pelas instâncias reconectarem.
const RESUME_WAIT_MS = 10 * 60 * 1000
function resumePersistedCampaign() {
  const saved = loadPersistedCampaign()
  if (!saved) { clearPersistedCampaign(); return }
  if (campaignState.current) return
  const done = (saved.results || []).length
  console.log(`[Wuzapi] Retomando campanha "${saved.data?.name}" (${done}/${saved.contacts.length} já processados)`)
  // Ocupa o estado já (antes da espera pelas instâncias) — a tela mostra a
  // campanha e ninguém inicia outra por cima enquanto ela retoma.
  campaignState.current = saved.data
  campaignState.startedAt = saved.startedAt
  campaignState.results = saved.results || []
  campaignState.paused = !!saved.paused
  campaignState.stopped = false
  campaignState.running = true
  runCampaign(saved.data, saved)
}

// ── Maturador (BETA) ──────────────────────────────────────────────────────────
// Mesma lógica do maturador dos chips (whatsapp-web.js): duas ou mais
// instâncias trocam mensagens (texto/foto/áudio) entre si em intervalos
// aleatórios pra simular uso humano e "aquecer" o número. Aqui o "número do
// destinatário" não é algo que a gente já tenha salvo localmente — vem do JID
// que o próprio wuzapi devolve em /admin/users, então cada ciclo resolve as
// instâncias prontas na hora (listInstances já cobre isso).

const maturadorPhrases = require('./maturadorPhrases')

const MATURADOR_AUDIO_CHANCE = 0.15
const MATURADOR_IMAGE_CHANCE = 0.15

// ── Configurações da jornada de aquecimento (editáveis pelo usuário, via
// engrenagem na tela) ───────────────────────────────────────────────────────
// Cada número tem sua própria jornada de 10 dias (ver maturadorData.journeys
// abaixo) — o dia 1 começa na primeira vez que o número participa, então
// números adicionados depois começam do zero mesmo que os outros já estejam
// mais avançados. Por dia: sendMin/sendMax — quantas mensagens esse número
// deve enviar; receiveMin/receiveMax — quantas mensagens esse número deve
// *receber* no dia (o maturador prioriza como destinatário quem ainda não
// bateu o mínimo, depois quem ainda não bateu o máximo, e só ignora a cota se
// todo mundo já bateu o máximo, pra não travar o envio); partners — quantos
// parceiros fixos esse número deve ter até esse dia (ver growMaturadorPartners
// abaixo — só se aplica no modo "pairs", ver adiante). participantInstances
// (fora do array de dias): nomes das instâncias que participam da jornada —
// vazio usa todas as conectadas/selecionadas ao iniciar o maturador.
// matrixInstances: nomes marcados como "número matriz" — só usado no modo
// "hub" (ver runMaturadorLoop): números matriz são os únicos que iniciam
// conversa (mandam mensagem) e não têm limite de envio/recebimento; os
// demais só recebem, respeitando a cota (receiveMin/receiveMax) do dia
// deles. O modo (pairs/hub) é escolhido ao iniciar o maturador, não é salvo
// aqui nas configurações.
const MATURADOR_JOURNEY_DAYS = 10
const DEFAULT_MATURADOR_DAYS = [
  { sendMin: 5, sendMax: 10, receiveMin: 3, receiveMax: 6, partners: 1 },
  { sendMin: 7, sendMax: 13, receiveMin: 4, receiveMax: 8, partners: 1 },
  { sendMin: 10, sendMax: 16, receiveMin: 5, receiveMax: 10, partners: 2 },
  { sendMin: 12, sendMax: 18, receiveMin: 6, receiveMax: 12, partners: 2 },
  { sendMin: 15, sendMax: 22, receiveMin: 8, receiveMax: 14, partners: 3 },
  { sendMin: 18, sendMax: 25, receiveMin: 10, receiveMax: 16, partners: 3 },
  { sendMin: 20, sendMax: 28, receiveMin: 12, receiveMax: 18, partners: 4 },
  { sendMin: 23, sendMax: 30, receiveMin: 14, receiveMax: 20, partners: 4 },
  { sendMin: 25, sendMax: 33, receiveMin: 16, receiveMax: 22, partners: 5 },
  { sendMin: 25, sendMax: 35, receiveMin: 18, receiveMax: 25, partners: 5 },
]
const DEFAULT_MATURADOR_SETTINGS = { days: DEFAULT_MATURADOR_DAYS.map(d => ({ ...d })), participantInstances: [], matrixInstances: [] }

function numOr(val, fallback) {
  const n = Number(val)
  return Number.isFinite(n) ? n : fallback
}

function sanitizeMaturadorDay(day, fallback) {
  const sendMin = Math.max(1, Math.round(numOr(day?.sendMin, fallback.sendMin)))
  const sendMax = Math.max(sendMin, Math.round(numOr(day?.sendMax, fallback.sendMax)))
  const receiveMin = Math.max(0, Math.round(numOr(day?.receiveMin, fallback.receiveMin)))
  const receiveMax = Math.max(receiveMin, Math.round(numOr(day?.receiveMax, fallback.receiveMax)))
  const partners = Math.max(1, Math.round(numOr(day?.partners, fallback.partners)))
  return { sendMin, sendMax, receiveMin, receiveMax, partners }
}

function sanitizeMaturadorDays(days, fallbackDays) {
  return Array.from({ length: MATURADOR_JOURNEY_DAYS }, (_, i) => sanitizeMaturadorDay(days?.[i], fallbackDays[i]))
}

function sanitizeParticipantInstances(list) {
  if (!Array.isArray(list)) return []
  return [...new Set(list.filter(n => typeof n === 'string' && n))]
}

function sanitizeMaturadorMode(mode, fallback) {
  return mode === 'hub' || mode === 'pairs' ? mode : (fallback === 'hub' ? 'hub' : 'pairs')
}

function loadMaturadorSettings() {
  try {
    if (fs.existsSync(MATURADOR_SETTINGS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(MATURADOR_SETTINGS_FILE, 'utf8'))
      // Compatibilidade com o formato antigo (sem array de dias — uma meta
      // única pra jornada toda): usa os valores antigos como base do dia 1 e
      // deixa o crescimento padrão nos demais dias. O antigo participantsCount
      // (quantidade aleatória) não tem equivalente direto na seleção nomeada,
      // então vira lista vazia (= todas participam).
      const legacyDay = ('sendMin' in raw && !raw.days) ? { ...DEFAULT_MATURADOR_DAYS[0], ...raw } : null
      const days = sanitizeMaturadorDays(raw.days, legacyDay ? [legacyDay, ...DEFAULT_MATURADOR_DAYS.slice(1)] : DEFAULT_MATURADOR_DAYS)
      const participantInstances = sanitizeParticipantInstances(raw.participantInstances)
      const matrixInstances = sanitizeParticipantInstances(raw.matrixInstances)
      const mode = sanitizeMaturadorMode(raw.mode, 'pairs')
      return { days, participantInstances, matrixInstances, mode }
    }
  } catch (e) {}
  return { days: DEFAULT_MATURADOR_DAYS.map(d => ({ ...d })), participantInstances: [], matrixInstances: [], mode: 'pairs' }
}

function saveMaturadorSettingsFile() {
  try {
    ensureDataDir()
    fs.writeFileSync(MATURADOR_SETTINGS_FILE, JSON.stringify(maturadorSettings, null, 2))
  } catch (e) { console.error('[Wuzapi] Erro ao salvar configurações do maturador:', e.message) }
}

let maturadorSettings = loadMaturadorSettings()

function getMaturadorSettings() {
  return maturadorSettings
}

// Retorna a meta configurada para um dia da jornada (1-indexado); dia 11+
// repete a meta do último dia configurado.
function getMaturadorDaySettings(dayIndex) {
  const idx = Math.min(Math.max(Math.round(dayIndex) || 1, 1), MATURADOR_JOURNEY_DAYS) - 1
  return maturadorSettings.days[idx]
}

function setMaturadorSettings(patch = {}) {
  const days = patch.days ? sanitizeMaturadorDays(patch.days, maturadorSettings.days) : maturadorSettings.days
  const participantInstances = patch.participantInstances !== undefined
    ? sanitizeParticipantInstances(patch.participantInstances)
    : maturadorSettings.participantInstances
  const matrixInstances = patch.matrixInstances !== undefined
    ? sanitizeParticipantInstances(patch.matrixInstances)
    : maturadorSettings.matrixInstances
  const mode = patch.mode !== undefined ? sanitizeMaturadorMode(patch.mode, maturadorSettings.mode) : maturadorSettings.mode
  maturadorSettings = { days, participantInstances, matrixInstances, mode }
  saveMaturadorSettingsFile()
  return maturadorSettings
}

function randomInt(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min
}

function todayKey() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

function loadMaturadorJourney() {
  try {
    if (fs.existsSync(MATURADOR_JOURNEY_FILE)) {
      const raw = JSON.parse(fs.readFileSync(MATURADOR_JOURNEY_FILE, 'utf8'))
      // Formato antigo era uma única jornada pro pool todo (tinha "dayIndex"
      // na raiz) — não dá pra migrar 1:1 pra jornada por número, então cada
      // instância recomeça do dia 1 (só os parceiros fixos já formados são
      // preservados, se existirem).
      if ('dayIndex' in raw) return { journeys: {}, partners: raw.partners || {} }
      return { journeys: raw.journeys || {}, partners: raw.partners || {} }
    }
  } catch (e) {}
  return { journeys: {}, partners: {} }
}

function saveMaturadorJourney() {
  try {
    ensureDataDir()
    fs.writeFileSync(MATURADOR_JOURNEY_FILE, JSON.stringify(maturadorData, null, 2))
  } catch (e) { console.error('[Wuzapi] Erro ao salvar jornada do maturador:', e.message) }
}

// maturadorData.journeys: uma jornada de aquecimento independente por número
// (nome da instância) — cada uma com seu próprio dia 1..10, criada na
// primeira vez que o número participa. maturadorData.partners: grafo de
// parceiros fixos entre números, compartilhado por todos.
let maturadorData = loadMaturadorJourney()

// Garante a jornada do dia pra uma instância: cria na primeira vez, ou avança
// pro próximo dia se a data mudou desde a última vez que essa instância
// participou. Idempotente dentro do mesmo dia calendário.
function ensureInstanceJourneyDay(name) {
  const today = todayKey()
  let j = maturadorData.journeys[name]
  if (j && j.lastActiveDate === today) return { journey: j, isNewDay: false }

  if (!j) j = maturadorData.journeys[name] = { dayIndex: 0, dailyTarget: 0, dailySent: 0, dailyReceived: 0, lastActiveDate: null, startDate: null, history: {} }
  j.dayIndex = j.lastActiveDate ? j.dayIndex + 1 : 1
  const daySettings = getMaturadorDaySettings(j.dayIndex)
  j.dailyTarget = randomInt(daySettings.sendMin, daySettings.sendMax)
  j.dailySent = 0
  j.dailyReceived = 0
  j.lastActiveDate = today
  if (!j.startDate) j.startDate = today
  j.history[today] = { day: j.dayIndex, target: j.dailyTarget, sent: 0, received: 0 }
  return { journey: j, isNewDay: true }
}

// Forma/cresce os pares fixos entre os participantes: cada canal só troca
// mensagens com os parceiros que já tem (nunca perde um parceiro antigo), e
// ganha parceiros novos aos poucos até atingir a meta de parceiros do seu
// próprio dia (targetDegreeByName) — assim "o número que um canal chama" é
// sempre o mesmo que troca mensagens com ele, o que deixa o padrão de
// conversa mais parecido com uso real. Como cada número tem sua própria
// jornada, a meta de parceiros pode ser diferente pra cada lado do par.
function growMaturadorPartners(participants, targetDegreeByName) {
  const partners = maturadorData.partners || (maturadorData.partners = {})
  participants.forEach(p => { if (!partners[p]) partners[p] = [] })

  // Conta só os parceiros que estão prontos (conectados/selecionados) hoje —
  // um parceiro antigo que já não está mais disponível nunca é removido do
  // histórico, mas também não pode ficar "ocupando vaga" pra sempre: sem
  // isso, um número cujo único parceiro histórico ficou desconectado nunca
  // ganha um parceiro novo entre os que estão prontos agora, e fica travado
  // sem conversar (só recebendo, nunca enviando).
  const readyDegree = (p) => partners[p].filter(x => participants.includes(x)).length

  let needMore = participants.filter(p => readyDegree(p) < targetDegreeByName[p])
  let guard = 0
  while (needMore.length >= 2 && guard < 1000) {
    guard++
    const aIdx = Math.floor(Math.random() * needMore.length)
    const a = needMore[aIdx]
    const candidates = participants.filter(b => b !== a && !partners[a].includes(b) && readyDegree(b) < targetDegreeByName[b])
    if (!candidates.length) { needMore.splice(aIdx, 1); continue }
    const b = candidates[Math.floor(Math.random() * candidates.length)]
    partners[a].push(b)
    partners[b].push(a)
    needMore = participants.filter(p => readyDegree(p) < targetDegreeByName[p])
  }

  // Sobra de número ímpar: o loop acima para assim que resta 1 nome em
  // needMore (não dá pra formar par sozinho), deixando esse número com ZERO
  // parceiros — e sem nenhum parceiro ele nunca é escolhido como remetente
  // nem destinatário (ver runMaturadorPairsTick), ou seja, fica de fora do
  // maturador. Com 3 participantes e meta de 1 parceiro/dia isso sobra
  // sempre o mesmo. Garante pelo menos 1 parceiro pra quem ficou zerado,
  // mesmo estourando a meta do outro lado em 1 — melhor que excluir um
  // número inteiro da campanha.
  participants.filter(p => readyDegree(p) === 0).forEach(p => {
    const candidates = participants.filter(b => b !== p && !partners[p].includes(b))
    if (!candidates.length) return
    candidates.sort((x, y) => readyDegree(x) - readyDegree(y))
    const b = candidates[0]
    partners[p].push(b)
    partners[b].push(p)
  })
}

// Enquanto a meta do dia já foi batida, só verifica de tempos em tempos se
// virou o dia — sem chamar a API do wuzapi à toa nesse meio tempo.
const MATURADOR_DAY_CHECK_MS = 20 * 60 * 1000

const MIME_BY_EXT = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' }

function safeReadDir(dir) {
  try { return fs.readdirSync(dir).filter(f => !f.startsWith('.')) } catch { return [] }
}

function fileToDataUri(filePath, mimetype) {
  const buffer = fs.readFileSync(filePath)
  return `data:${mimetype};base64,${buffer.toString('base64')}`
}

// JID pode vir como "5511999999999@s.whatsapp.net" ou com device id
// ("5511999999999:12@s.whatsapp.net") — só interessa o número.
function phoneFromJid(jid) {
  if (!jid) return null
  return String(jid).split('@')[0].split(':')[0] || null
}

// Cada campanha de aquecimento roda de forma independente (própria seleção
// de instâncias, modo, delay, jornada de mensagens) — várias podem rodar ao
// mesmo tempo, desde que não compartilhem nenhuma instância entre si (ver
// getBusyInstanceNames/startMaturador). Chaveada por id.
const maturadorCampaigns = new Map()
let maturadorCampaignSeq = 0

// runId por campanha — incrementado a cada start/stop dela. Cada
// runMaturadorLoop carrega o id que a campanha tinha quando foi iniciada e só
// continua agendando a próxima mensagem se ainda for o id vigente; isso evita
// que um Iniciar/Retomar clicado enquanto a campanha já estava rodando (ex.:
// duplo clique, ou o timer antigo ainda não tinha sido limpo) crie um segundo
// loop rodando em paralelo para a mesma campanha — o que fazia mensagens
// saírem fora do horário esperado e, no modo Matriz, às vezes o primeiro
// envio da rodada nova não ser da matriz (dois loops competindo).
function isCurrentMaturadorRun(campaign, runId) {
  return campaign.running && runId === campaign.runId
}

// Nomes de instância que já pertencem a alguma campanha em execução — usado
// pra impedir que duas campanhas simultâneas disputem o mesmo número (o que
// faria a mesma instância mandar duas rajadas de mensagens em paralelo).
function getBusyInstanceNames(excludeCampaignId) {
  const busy = new Set()
  for (const c of maturadorCampaigns.values()) {
    if (c.id === excludeCampaignId) continue
    c.instanceNames.forEach(n => busy.add(n))
  }
  return busy
}

async function getReadyMaturadorInstances(names) {
  let all
  try { all = await listInstances() } catch (e) { return [] }
  const filtered = names && names.length ? all.filter(i => names.includes(i.name)) : all
  return filtered
    .filter(i => i.status === 'connected' && i.jid)
    .map(i => ({ name: i.name, phone: phoneFromJid(i.jid) }))
    .filter(i => i.phone)
}

// Registra uma mensagem individual já enviada (bump nas duas jornadas +
// broadcast pro front).
function recordMaturadorSend(campaign, sender, receiver, senderJourney, receiverJourney, msgType, message, fileName) {
  campaign.msgCount++
  senderJourney.dailySent++
  receiverJourney.dailyReceived++
  senderJourney.history[senderJourney.lastActiveDate].sent = senderJourney.dailySent
  receiverJourney.history[receiverJourney.lastActiveDate].received = receiverJourney.dailyReceived
  saveMaturadorJourney()
  _broadcast('wuzapi_maturador', {
    type: 'log', campaignId: campaign.id, from: sender.name, to: receiver.name, toNumber: receiver.phone, msgType, message, fileName, ts: Date.now(),
    senderDay: senderJourney.dayIndex, senderTarget: senderJourney.dailyTarget, senderSent: senderJourney.dailySent,
    receiverDay: receiverJourney.dayIndex, receiverReceived: receiverJourney.dailyReceived,
  })
}

// Manda uma mensagem (texto/imagem/áudio, sorteado) do sender pro receiver e
// atualiza as duas jornadas. Sempre UMA mensagem por chamada — "mandar várias
// fotos seguidas" acontece naturalmente pelo sistema de rodadas de quem chama
// (várias mensagens da rodada podem sortear imagem, inclusive repetida, mas
// cada uma é uma "vez" própria: respeita a regra da 1ª mensagem do dia sair
// sozinha e o delay mínimo/máximo entre elas — nunca um atalho por fora
// dessas regras). Retorna true em caso de sucesso, false se falhou (já
// broadcasta o erro) — quem chama decide se para a rodada nesse caso.
async function sendOneMaturadorMessage(campaign, sender, receiver, senderJourney, receiverJourney) {
  const images = campaign.mediaEnabled ? safeReadDir(MATURADOR_IMAGES_DIR) : []
  const audios = campaign.mediaEnabled ? safeReadDir(MATURADOR_AUDIOS_DIR) : []
  const roll = Math.random()

  try {
    if (roll < MATURADOR_AUDIO_CHANCE && audios.length) {
      const fileName = audios[Math.floor(Math.random() * audios.length)]
      const dataUri = fileToDataUri(path.join(MATURADOR_AUDIOS_DIR, fileName), 'audio/ogg; codecs=opus')
      await sendAudio(sender.name, receiver.phone, dataUri)
      recordMaturadorSend(campaign, sender, receiver, senderJourney, receiverJourney, 'audio', undefined, fileName)
      return true
    }

    if (roll < MATURADOR_AUDIO_CHANCE + MATURADOR_IMAGE_CHANCE && images.length) {
      const fileName = images[Math.floor(Math.random() * images.length)]
      const ext = path.extname(fileName).toLowerCase()
      const dataUri = fileToDataUri(path.join(MATURADOR_IMAGES_DIR, fileName), MIME_BY_EXT[ext] || 'image/jpeg')
      const caption = Math.random() < 0.5 ? maturadorPhrases.pickShort() : undefined
      await sendImage(sender.name, receiver.phone, dataUri, caption)
      recordMaturadorSend(campaign, sender, receiver, senderJourney, receiverJourney, 'image', caption, fileName)
      return true
    }

    const message = maturadorPhrases.pick(campaign.msgCount)
    await sendText(sender.name, receiver.phone, message)
    recordMaturadorSend(campaign, sender, receiver, senderJourney, receiverJourney, 'text', message, undefined)
    return true
  } catch (e) {
    _broadcast('wuzapi_maturador', { type: 'error', campaignId: campaign.id, instanceName: sender.name, error: e?.response?.data?.error || e.message })
    return false
  }
}

// Modo "entre si": pares fixos entre todos os participantes (ver
// growMaturadorPartners) — qualquer um pode enviar, dentro da cota do
// próprio dia. Retorna true se todo mundo já bateu a meta de hoje.
async function runMaturadorPairsTick(campaign, ready, readyNames, journeysByName, runId) {
  const targetDegreeByName = {}
  ready.forEach(r => { targetDegreeByName[r.name] = getMaturadorDaySettings(journeysByName[r.name].dayIndex).partners })
  growMaturadorPartners(ready.map(r => r.name), targetDegreeByName)

  const eligibleSenders = ready.filter(r => {
    if (journeysByName[r.name].dailySent >= journeysByName[r.name].dailyTarget) return false
    return (maturadorData.partners[r.name] || []).some(p => readyNames.has(p))
  })

  if (!eligibleSenders.length) {
    if (ready.every(r => journeysByName[r.name].dailySent >= journeysByName[r.name].dailyTarget)) return true
    _broadcast('wuzapi_maturador', { type: 'waiting', campaignId: campaign.id, message: '⚠️ Nenhum parceiro fixo conectado hoje ainda — aguardando.' })
    return false
  }

  const opener = eligibleSenders[Math.floor(Math.random() * eligibleSenders.length)]
  const openerJourney = journeysByName[opener.name]

  // Escolhe quem recebe a primeira mensagem da rodada (sempre um dos
  // parceiros fixos de quem abre) priorizando quem ainda não bateu a cota
  // mínima de recebimento do *próprio dia dele*, depois quem ainda não bateu
  // a cota máxima, e só ignora a cota se todo mundo já estiver no máximo
  // (não trava o envio).
  const partnerNames = (maturadorData.partners[opener.name] || []).filter(p => readyNames.has(p))
  if (!partnerNames.length) return false
  const others = ready.filter(r => partnerNames.includes(r.name))
  const belowMin = (r) => journeysByName[r.name].dailyReceived < getMaturadorDaySettings(journeysByName[r.name].dayIndex).receiveMin
  const belowMax = (r) => journeysByName[r.name].dailyReceived < getMaturadorDaySettings(journeysByName[r.name].dayIndex).receiveMax
  let candidates = others.filter(belowMin)
  if (!candidates.length) candidates = others.filter(belowMax)
  if (!candidates.length) candidates = others
  const opened = candidates[Math.floor(Math.random() * candidates.length)]

  // A rodada é uma troca curta entre os dois — 1 a 3 mensagens NO TOTAL,
  // alternando o lado que fala a cada mensagem (como uma troca de mensagens
  // real: um manda, o outro responde, e às vezes um terceiro comentário),
  // nunca o mesmo remetente mandando tudo sozinho em sequência. A primeira
  // mensagem do dia de cada canal sai isolada, sem troca.
  const totalTurns = openerJourney.dailySent === 0 ? 1 : randomInt(1, 3)

  let turnSender = opener
  let turnReceiver = opened

  for (let i = 0; i < totalTurns; i++) {
    if (!isCurrentMaturadorRun(campaign, runId)) return false

    const turnSenderJourney = journeysByName[turnSender.name]
    const turnReceiverJourney = journeysByName[turnReceiver.name]
    if (turnSenderJourney.dailySent >= turnSenderJourney.dailyTarget) break

    const ok = await sendOneMaturadorMessage(campaign, turnSender, turnReceiver, turnSenderJourney, turnReceiverJourney)
    if (!ok) break

    // O intervalo entre as mensagens da troca é o mesmo delay mínimo/máximo
    // configurado pra campanha — nada de um intervalo curto à parte; se o
    // usuário configurou 60-300s, é isso que vale entre CADA mensagem, não só
    // entre rodadas.
    if (i < totalTurns - 1) {
      const gap = randomInt(campaign.minDelay, campaign.maxDelay)
      await new Promise(r => setTimeout(r, gap * 1000))
    }
    // Alterna quem fala na próxima mensagem da rodada, como numa conversa
    // de verdade — nunca duas mensagens seguidas do mesmo lado.
    ;[turnSender, turnReceiver] = [turnReceiver, turnSender]
  }
  return false
}

// Modo "matriz": só os números marcados como matriz (settings.matrixInstances)
// iniciam conversa — sempre mandando pra um número "receptor" (não-matriz).
// Sem grafo de parceiros fixos (matriz fala com qualquer receptor). Matriz
// não tem cota de envio nem de recebimento; a cota do dia (receiveMin/
// receiveMax) vale só pro receptor. Retorna true se todos os receptores já
// bateram a meta de hoje.
async function runMaturadorHubTick(campaign, ready, journeysByName, runId) {
  const matrixSet = new Set(maturadorSettings.matrixInstances)
  const matrixReady = ready.filter(r => matrixSet.has(r.name))
  const regularReady = ready.filter(r => !matrixSet.has(r.name))

  if (!matrixReady.length || !regularReady.length) {
    _broadcast('wuzapi_maturador', { type: 'waiting', campaignId: campaign.id, message: '⚠️ Selecione pelo menos 1 número matriz e 1 receptor (conectados) na engrenagem.' })
    return false
  }

  const belowMin = (r) => journeysByName[r.name].dailyReceived < getMaturadorDaySettings(journeysByName[r.name].dayIndex).receiveMin
  const belowMax = (r) => journeysByName[r.name].dailyReceived < getMaturadorDaySettings(journeysByName[r.name].dayIndex).receiveMax
  const anyPending = () => regularReady.some(belowMax)

  if (!anyPending()) return true

  const opener = matrixReady[Math.floor(Math.random() * matrixReady.length)]
  const openerJourney = journeysByName[opener.name]

  let candidates = regularReady.filter(belowMin)
  if (!candidates.length) candidates = regularReady.filter(belowMax)
  if (!candidates.length) return false
  const opened = candidates[Math.floor(Math.random() * candidates.length)]

  // Igual no modo "entre si": a rodada é uma troca curta (até 3 mensagens no
  // total), alternando quem fala a cada mensagem — nunca duas seguidas do
  // mesmo lado. A matriz não tem cota de envio (segue mandando mesmo depois
  // de várias trocas), só o lado "receptor" para quando bate a cota do dia
  // dele. A primeira mensagem do dia da matriz sai isolada, sem troca.
  const totalTurns = openerJourney.dailySent === 0 ? 1 : randomInt(1, 3)

  let turnSender = opener
  let turnReceiver = opened
  let turnIsMatrix = true

  for (let i = 0; i < totalTurns; i++) {
    if (!isCurrentMaturadorRun(campaign, runId)) return false

    const turnSenderJourney = journeysByName[turnSender.name]
    const turnReceiverJourney = journeysByName[turnReceiver.name]
    if (!turnIsMatrix && turnSenderJourney.dailySent >= turnSenderJourney.dailyTarget) break

    const ok = await sendOneMaturadorMessage(campaign, turnSender, turnReceiver, turnSenderJourney, turnReceiverJourney)
    if (!ok) break

    if (!anyPending()) break
    // Mesmo delay mínimo/máximo configurado pra campanha entre cada mensagem
    // da troca — não um intervalo curto à parte.
    if (i < totalTurns - 1) {
      const gap = randomInt(campaign.minDelay, campaign.maxDelay)
      await new Promise(r => setTimeout(r, gap * 1000))
    }
    ;[turnSender, turnReceiver] = [turnReceiver, turnSender]
    turnIsMatrix = !turnIsMatrix
  }
  return false
}

// Agenda a próxima rodada da campanha — ponto único de scheduling pra
// garantir que toda saída de runMaturadorLoop passe por aqui (nunca por um
// "return" solto que esquece de religar o timer).
function scheduleMaturadorLoop(campaign, runId, delaySeconds) {
  if (!isCurrentMaturadorRun(campaign, runId)) return
  campaign.timer = setTimeout(() => runMaturadorLoop(campaign, runId), delaySeconds * 1000)
}

async function runMaturadorLoop(campaign, runId) {
  if (!isCurrentMaturadorRun(campaign, runId)) return

  try {
    // getReadyMaturadorInstances(campaign.instanceNames) já é a seleção
    // definitiva e exclusiva dessa campanha (validada contra conflito com
    // outras campanhas em startMaturador) — não filtra de novo pelo
    // participantInstances global das configurações: esse filtro era
    // aplicado a QUALQUER campanha rodando, então uma campanha nova com
    // canais diferentes da seleção salva na engrenagem (ex.: uma "Matriz"
    // criada enquanto uma "Entre si" com outros números já estava rodando)
    // ficava com a lista de prontos sempre vazia e nunca saía do "Aguardando
    // instâncias conectadas", mesmo com os números dela conectados.
    const ready = await getReadyMaturadorInstances(campaign.instanceNames)

    if (ready.length < 2) {
      _broadcast('wuzapi_maturador', { type: 'waiting', campaignId: campaign.id, message: '⚠️ Aguardando pelo menos 2 instâncias Wuzapi conectadas...' })
      const waitDelay = Math.floor(Math.random() * (campaign.maxDelay - campaign.minDelay + 1)) + campaign.minDelay
      scheduleMaturadorLoop(campaign, runId, waitDelay)
      return
    }

    // Garante (cria ou avança) a jornada de hoje de cada número pronto — cada
    // um no seu próprio ritmo, começando do dia 1 na primeira vez que participa.
    const journeysByName = {}
    ready.forEach(r => {
      const { journey, isNewDay } = ensureInstanceJourneyDay(r.name)
      journeysByName[r.name] = journey
      if (isNewDay) _broadcast('wuzapi_maturador', { type: 'day_started', campaignId: campaign.id, instanceName: r.name, day: journey.dayIndex, target: journey.dailyTarget })
    })
    saveMaturadorJourney()

    const readyNames = new Set(ready.map(r => r.name))
    const allDone = campaign.mode === 'hub'
      ? await runMaturadorHubTick(campaign, ready, journeysByName, runId)
      : await runMaturadorPairsTick(campaign, ready, readyNames, journeysByName, runId)

    if (allDone) {
      if (!campaign.dayQuotaReached) {
        campaign.dayQuotaReached = true
        _broadcast('wuzapi_maturador', { type: 'day_complete', campaignId: campaign.id })
      }
      scheduleMaturadorLoop(campaign, runId, MATURADOR_DAY_CHECK_MS / 1000)
      return
    }
    campaign.dayQuotaReached = false

    const delay = Math.floor(Math.random() * (campaign.maxDelay - campaign.minDelay + 1)) + campaign.minDelay
    _broadcast('wuzapi_maturador', { type: 'delay', campaignId: campaign.id, seconds: delay })
    scheduleMaturadorLoop(campaign, runId, delay)
  } catch (e) {
    // Nunca deixa um erro inesperado (não previsto pelos try/catch internos
    // de cada envio) travar a campanha pra sempre com o card mostrando
    // "rodando" e nada mais acontecendo — loga, avisa e tenta de novo em
    // pouco tempo, em vez de morrer silenciosamente.
    console.error(`[Wuzapi][Maturador][${campaign.id}] Erro inesperado no loop, tentando de novo em 30s:`, e)
    _broadcast('wuzapi_maturador', { type: 'error', campaignId: campaign.id, instanceName: '-', error: 'Erro interno inesperado — tentando de novo em instantes.' })
    scheduleMaturadorLoop(campaign, runId, 30)
  }
}

async function startMaturador({ instanceNames, minDelay, maxDelay, mediaEnabled, mode } = {}) {
  const ready = await getReadyMaturadorInstances(instanceNames)
  if (ready.length < 2) throw new Error('Você precisa de pelo menos 2 instâncias Wuzapi conectadas para o maturador.')

  const names = instanceNames && instanceNames.length ? instanceNames : ready.map(r => r.name)

  // Uma instância não pode participar de duas campanhas simultâneas — cada
  // uma tem seu próprio timer mandando mensagens por ela, e duas rodando ao
  // mesmo tempo pro mesmo número dobraria o volume e brigaria pela mesma
  // sessão do wuzapi.
  const busy = getBusyInstanceNames()
  const conflicting = names.filter(n => busy.has(n))
  if (conflicting.length) {
    throw new Error(`Essas instâncias já estão em outra campanha em execução: ${conflicting.join(', ')}.`)
  }

  // Mesma lógica pro disparo em massa (runCampaign) — não dobra o volume de
  // mensagens numa sessão que já está sendo usada pra um disparo.
  if (campaignState.running && campaignState.current) {
    const dispatching = names.filter(n => (campaignState.current.instanceNames || []).includes(n))
    if (dispatching.length) {
      throw new Error(`Essas instâncias já estão em uso por um disparo de campanha em andamento: ${dispatching.join(', ')}.`)
    }
  }

  const min = Number(minDelay) || 60
  const max = Number(maxDelay) || 300
  const resolvedMode = mode === 'hub' || mode === 'pairs' ? mode : maturadorSettings.mode

  const campaign = {
    id: `c${++maturadorCampaignSeq}`,
    running: true,
    timer: null,
    runId: 0,
    instanceNames: names,
    minDelay: min,
    maxDelay: max,
    mediaEnabled: mediaEnabled !== false,
    mode: resolvedMode,
    msgCount: 0,
    dayQuotaReached: false,
    startedAt: Date.now(),
  }
  maturadorCampaigns.set(campaign.id, campaign)

  // O modo persiste entre sessões (settings) — vira o padrão sugerido pra
  // próxima campanha nova (ex.: depois de um restart do backend, "Retomar"
  // continua sugerindo o modo que estava antes, em vez de sempre voltar pro
  // "entre si"). Isso não afeta campanhas já em execução, que guardam o
  // próprio modo em campaign.mode.
  setMaturadorSettings({ mode: resolvedMode })

  _broadcast('wuzapi_maturador', { type: 'started', campaignId: campaign.id })
  runMaturadorLoop(campaign, campaign.runId)
  return campaign
}

function stopMaturador(id) {
  const campaign = maturadorCampaigns.get(id)
  if (!campaign) return { ok: false }

  campaign.running = false
  campaign.runId++
  if (campaign.timer) { clearTimeout(campaign.timer); campaign.timer = null }
  maturadorCampaigns.delete(id)
  _broadcast('wuzapi_maturador', { type: 'stopped', campaignId: id })
  return { ok: true }
}

// Apaga a jornada de um número (volta pro zero — a próxima participação
// começa de novo no dia 1) e também o tira do grafo de parceiros fixos, já
// que os parceiros que ele tinha foram formados em função do progresso que
// está sendo apagado.
function deleteMaturadorJourney(name) {
  delete maturadorData.journeys[name]
  const myPartners = maturadorData.partners[name]
  if (myPartners) {
    myPartners.forEach(other => {
      if (maturadorData.partners[other]) {
        maturadorData.partners[other] = maturadorData.partners[other].filter(n => n !== name)
      }
    })
    delete maturadorData.partners[name]
  }
  saveMaturadorJourney()
  return { ok: true }
}

function getMaturadorStatus() {
  return {
    // Uma entrada por campanha em execução — cada uma com sua própria
    // seleção de instâncias, modo e delay, rodando em paralelo.
    campaigns: [...maturadorCampaigns.values()].map(c => ({
      id: c.id,
      running: c.running,
      instanceNames: c.instanceNames,
      minDelay: c.minDelay,
      maxDelay: c.maxDelay,
      mediaEnabled: c.mediaEnabled,
      dayQuotaReached: c.dayQuotaReached,
      mode: c.mode,
      msgCount: c.msgCount,
      startedAt: c.startedAt,
    })),
    settings: maturadorSettings,
    // Uma jornada por número (nome da instância) + o grafo de parceiros
    // fixos, compartilhado entre todas as campanhas.
    journeys: maturadorData.journeys,
    partners: maturadorData.partners,
  }
}

module.exports = {
  init,
  clearPersistedCampaign,
  persistCampaignProgress,
  summarizePayload,
  listInstances,
  createInstance,
  getInstanceStatus,
  getInstanceQr,
  disconnectInstance,
  logoutInstance,
  removeInstance,
  setLabel,
  setProxy,
  setProxyAndReconnect,
  sendText,
  sendButtons,
  sendImage,
  sendAudio,
  broadcastOutboundEcho,
  handleWebhook,
  runCampaign,
  campaignState,
  responseStats,
  loadHistory,
  deleteHistoryRecord,
  startMaturador,
  stopMaturador,
  getMaturadorStatus,
  getMaturadorSettings,
  setMaturadorSettings,
  deleteMaturadorJourney,
}
