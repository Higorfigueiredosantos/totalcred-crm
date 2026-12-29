// Helpers "anti-assinatura" do disparo via wuzapi: tudo o que faz cada envio
// de uma campanha parecer uma mensagem mandada por uma pessoa, e não a
// mesma mensagem carimbada em série. Nenhum deles muda o que o cliente vê —
// só tira as marcas repetidas que o anti-spam do WhatsApp usa pra agrupar
// envios (mesmo hash de imagem, mesmos IDs de botão, mesmo ritmo, etc.).
const crypto = require('crypto')
const zlib = require('zlib')

// IDs de botão aleatórios por envio. Os IDs fixos (btn_0, btn_1) eram
// idênticos em todas as mensagens da campanha. A resposta do clique é
// lida pelo display_text (ver extractNativeFlowResponse em wuzapi.js), então
// trocar o ID não afeta o CRM.
function randomButtonId() {
  return crypto.randomBytes(8).toString('hex')
}

// CRC32 do PNG — zlib.crc32 só existe a partir do Node 20.15/22.2; fallback
// em JS pra não depender da versão do container.
let CRC_TABLE = null
function crc32(buf) {
  if (typeof zlib.crc32 === 'function') return zlib.crc32(buf) >>> 0
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
      CRC_TABLE[n] = c >>> 0
    }
  }
  let c = 0xFFFFFFFF
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8)
  return (c ^ 0xFFFFFFFF) >>> 0
}

// Mesma imagem, arquivo diferente: insere um bloco de comentário aleatório
// (JPEG: segmento COM; PNG: chunk tEXt) logo após o cabeçalho. Nenhum pixel
// muda, mas o SHA-256 do arquivo — que é o que o WhatsApp usa pra
// reconhecer "o mesmo arquivo mandado pra centenas de pessoas" — passa a ser
// único por envio. Formato não reconhecido volta intacto.
function uniquifyImageDataUri(dataUri) {
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]*)$/i.exec(dataUri || '')
  if (!m) return dataUri
  const mime = m[1].toLowerCase()
  const buf = Buffer.from(m[2], 'base64')
  const tag = Buffer.from(crypto.randomBytes(12).toString('hex'))
  let out = null

  if ((mime === 'image/jpeg' || mime === 'image/jpg') && buf[0] === 0xFF && buf[1] === 0xD8) {
    const len = tag.length + 2
    const seg = Buffer.concat([Buffer.from([0xFF, 0xFE, len >> 8, len & 0xFF]), tag])
    out = Buffer.concat([buf.subarray(0, 2), seg, buf.subarray(2)])
  } else if (mime === 'image/png' && buf.length > 33 && buf.subarray(12, 16).toString('latin1') === 'IHDR') {
    // assinatura (8) + IHDR [len(4) + tipo(4) + dados(13) + crc(4)] = 33
    const type = Buffer.from('tEXt', 'latin1')
    const data = Buffer.concat([Buffer.from('Comment\0', 'latin1'), tag])
    const lenBuf = Buffer.alloc(4); lenBuf.writeUInt32BE(data.length)
    const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE(crc32(Buffer.concat([type, data])))
    out = Buffer.concat([buf.subarray(0, 33), lenBuf, type, data, crcBuf, buf.subarray(33)])
  }

  return out ? `data:${mime};base64,${out.toString('base64')}` : dataUri
}

// Ritmo "humano" entre contatos. O sorteio uniforme entre min e max é
// regular demais (cada valor igualmente provável). Aqui a maioria das esperas
// cai perto do meio da faixa (média de 3 sorteios), e ~8% das vezes vem uma
// distração mais longa (mais 0,5× a 2× o máximo), como quem parou pra fazer
// outra coisa. Nunca fica abaixo do mínimo configurado.
function humanDelaySec(min, max) {
  const lo = Math.max(0, Number(min) || 0)
  const hi = Math.max(lo, Number(max) || lo)
  const tri = (Math.random() + Math.random() + Math.random()) / 3
  let d = lo + (hi - lo) * tri
  if (Math.random() < 0.08) d += hi * (0.5 + Math.random() * 1.5)
  return Math.max(lo, Math.round(d))
}

// Quanto tempo "digitando..." mostrar antes de mandar: proporcional ao
// tamanho do texto (como alguém digitando/colando e revisando), entre 2 e 9 s.
function typingSecondsFor(text) {
  const len = String(text || '').length
  const cps = 18 + Math.random() * 14 // caracteres por segundo
  return Math.min(9, Math.max(2, len / cps)) + Math.random()
}

// Embaralha sem alterar o array original — planilhas costumam vir ordenadas
// (números em sequência), e mandar nessa ordem também é uma assinatura.
function shuffled(list) {
  const a = [...list]
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

// "Texto principal | variação 1 | variação 2" ou [principal, ...variações]
// -> uma das opções sorteada. Opções vazias são ignoradas.
function pickVariant(main, variants) {
  const opts = [main, ...(Array.isArray(variants) ? variants : [])]
    .flatMap(v => String(v ?? '').split('|'))
    .map(v => v.trim())
    .filter(Boolean)
  if (!opts.length) return ''
  return opts[Math.floor(Math.random() * opts.length)]
}

const randBetween = (a, b) => a + Math.random() * (b - a)

module.exports = {
  randomButtonId, uniquifyImageDataUri, humanDelaySec, typingSecondsFor,
  shuffled, pickVariant, randBetween, crc32,
}
