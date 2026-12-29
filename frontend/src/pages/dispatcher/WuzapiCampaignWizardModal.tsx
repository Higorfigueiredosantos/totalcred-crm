import { useState } from 'react'
import {
  FlaskConical, Upload, X, AlertCircle, Users, Loader2,
  FileText, Send, Plus, Trash2, RefreshCw, CheckCircle2, Image as ImageIcon, Link2, Zap, Eye, Shuffle,
  MessagesSquare, ShieldCheck,
} from 'lucide-react'
import { useWuzapiInstances } from '../../hooks/useWuzapiInstances'
import type { CsvContact } from '../../types'
import { parseContacts, parseCsvRaw, buildContacts } from './chipCampaign'
import type { WuzapiBatchDelay, WuzapiButton, WuzapiCampaignConfig, WuzapiMessageType } from './wuzapiCampaign'

interface Props {
  onClose: () => void
  onStart: (config: WuzapiCampaignConfig) => Promise<{ ok: boolean; error?: string }>
  onResetSent: () => Promise<{ ok: boolean; cleared: number }>
}

const MESSAGE_TYPES: { value: WuzapiMessageType; label: string; hint: string }[] = [
  { value: 'buttons', label: 'Botões', hint: 'Até 3 botões — cada um normal ou de link' },
  { value: 'imageButtons', label: 'Imagem + Botões', hint: 'Imagem com legenda e até 3 botões' },
]

const MAX_IMAGES = 10

let uidCounter = 0
const uid = () => `id_${Date.now()}_${uidCounter++}`

function firstNameOf(name?: string) {
  const trimmed = (name || '').trim()
  return trimmed ? trimmed.split(/\s+/)[0] : ''
}

function applyVarsPreview(text: string, contact?: CsvContact, firstNameOnly?: boolean) {
  if (!text.trim()) return ''
  const c = contact ?? { number: '5511999990001', name: 'João Silva', vars: {} }
  const nameValue = (firstNameOnly ? firstNameOf(c.name) : c.name) || 'Nome'
  let msg = text.replace(/\{\{name\}\}/gi, nameValue)
  if (c.vars) for (const [k, v] of Object.entries(c.vars)) msg = msg.replace(new RegExp(`\\{\\{${k}\\}\\}`, 'gi'), v)
  return msg
}

// Wizard de campanha via Wuzapi (BETA) — teste de entrega de botões nativos.
// Destinatários vem antes da mensagem de propósito: a base é que define quais
// variáveis ({{name}}, {{coluna}}...) existem pra usar no texto, então
// escrever o template só faz sentido depois de já saber o que tem na planilha.
// Cada botão escolhe individualmente se é normal (resposta rápida) ou de
// link (abre uma URL).
export default function WuzapiCampaignWizardModal({ onClose, onStart, onResetSent }: Props) {
  const [resettingSent, setResettingSent] = useState(false)
  const { instances } = useWuzapiInstances()
  const connected = instances.filter(i => i.status === 'connected')

  const [step, setStep] = useState(1)
  const [starting, setStarting] = useState(false)

  const [name, setName] = useState('')
  const [messageType, setMessageType] = useState<WuzapiMessageType>('buttons')
  const [text, setText] = useState('')
  const [footer, setFooter] = useState('')
  const [images, setImages] = useState<string[]>([])
  const [buttons, setButtons] = useState<WuzapiButton[]>([{ id: 'opt1', text: '', type: 'reply' }])
  // Variações do texto de cada botão (campo livre, separadas por "|")
  const [buttonVariants, setButtonVariants] = useState<Record<string, string>>({})
  const [twoStep, setTwoStep] = useState(false)
  const [opener, setOpener] = useState('')

  const hasImage = messageType === 'imageButtons'

  const [contactsTab, setContactsTab] = useState<'manual' | 'csv'>('manual')
  const [contactsText, setContactsText] = useState('')
  const [csvContacts, setCsvContacts] = useState<CsvContact[]>([])
  const [csvHeaders, setCsvHeaders] = useState<string[]>([])
  const [csvFileName, setCsvFileName] = useState('')
  const [csvRawRows, setCsvRawRows] = useState<Record<string, string>[]>([])
  const [csvAllHeaders, setCsvAllHeaders] = useState<string[]>([])
  const [csvPhoneColumn, setCsvPhoneColumn] = useState('')
  const [csvDups, setCsvDups] = useState(0)

  const [selectedInstanceNames, setSelectedInstanceNames] = useState<string[]>([])
  const [delayMin, setDelayMin] = useState(5)
  const [delayMax, setDelayMax] = useState(15)
  const [batchDelay, setBatchDelay] = useState<WuzapiBatchDelay>({ enabled: false, everyMin: 10, everyMax: 20, pauseMin: 90, pauseMax: 240 })
  const [spinWithAI, setSpinWithAI] = useState(false)
  const [firstNameOnly, setFirstNameOnly] = useState(false)
  const [spinPreview, setSpinPreview] = useState<{ loading: boolean; variants: string[]; openerVariants?: string[]; error?: string }>({ loading: false, variants: [] })

  function getActiveContacts(): CsvContact[] {
    return contactsTab === 'csv' ? csvContacts : parseContacts(contactsText)
  }

  // Várias imagens: cada envio sorteia uma (no backend, sem repetir até
  // passar por todas). Aceita seleção múltipla e ir adicionando aos poucos.
  function handleImages(e: React.ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files || []).filter(f => f.type.startsWith('image/'))
    e.target.value = ''
    const room = MAX_IMAGES - images.length
    if (room <= 0) return alert(`Máximo de ${MAX_IMAGES} imagens.`)
    if (files.length > room) alert(`Só cabem mais ${room} imagem(ns) — o limite é ${MAX_IMAGES}.`)
    files.slice(0, room).forEach(file => {
      const reader = new FileReader()
      reader.onload = ev => {
        const data = ev.target?.result as string
        if (data) setImages(prev => prev.length >= MAX_IMAGES || prev.includes(data) ? prev : [...prev, data])
      }
      reader.readAsDataURL(file)
    })
  }

  async function handleSpinPreview() {
    if (!text.trim()) return alert('Escreva o texto da mensagem no passo 2 primeiro.')
    setSpinPreview({ loading: true, variants: [], openerVariants: [] })
    const fetchVariants = async (t: string) => {
      const r = await fetch('/api/wuzapi-campaign/spin-preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: t, count: 3 }),
      })
      return r.json() as Promise<{ variants?: string[]; error?: string }>
    }
    try {
      // Na abordagem em 2 passos a abertura também é variada pela IA no
      // disparo (spinner próprio) — a prévia mostra as duas.
      const [main, op] = await Promise.all([
        fetchVariants(text),
        twoStep && opener.trim() ? fetchVariants(opener) : Promise.resolve(null),
      ])
      setSpinPreview({
        loading: false,
        variants: main.variants || [],
        openerVariants: op?.variants || [],
        error: main.error || op?.error,
      })
    } catch (e: any) {
      setSpinPreview({ loading: false, variants: [], openerVariants: [], error: e?.message || 'Falha ao gerar prévia' })
    }
  }

  function updateButton(id: string, data: Partial<WuzapiButton>) {
    setButtons(bs => bs.map(b => b.id === id ? { ...b, ...data } : b))
  }

  function applyPhoneColumn(rawRows: Record<string, string>[], allHeaders: string[], phoneCol: string) {
    const { contacts, extraHeaders } = buildContacts(rawRows, allHeaders, phoneCol)
    const seen = new Set<string>()
    let dups = 0
    contacts.forEach(c => { if (seen.has(c.number)) dups++; else seen.add(c.number) })
    setCsvDups(dups)
    setCsvContacts(contacts)
    setCsvHeaders(extraHeaders)
  }

  function handleCsvUpload(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]; if (!file) return
    setCsvFileName(file.name)
    const reader = new FileReader()
    reader.onload = ev => {
      const text = ev.target?.result as string
      const { allHeaders, rawRows } = parseCsvRaw(text)
      if (allHeaders.length === 0) return
      const autoPhone = allHeaders.find(h => /telefon|phone|cel|whats|mobile|fone/i.test(h)) ?? allHeaders[0]
      setCsvRawRows(rawRows)
      setCsvAllHeaders(allHeaders)
      setCsvPhoneColumn(autoPhone)
      applyPhoneColumn(rawRows, allHeaders, autoPhone)
    }
    reader.readAsText(file, 'UTF-8')
    e.target.value = ''
  }

  function handlePhoneColumnChange(col: string) {
    setCsvPhoneColumn(col)
    applyPhoneColumn(csvRawRows, csvAllHeaders, col)
  }

  function removeDuplicates() {
    if (!csvPhoneColumn) return
    const seen = new Set<string>()
    const newRaw: Record<string, string>[] = []
    csvRawRows.forEach(row => {
      const phone = (row[csvPhoneColumn] ?? '').replace(/\D/g, '')
      if (phone.length < 8) { newRaw.push(row); return }
      if (!seen.has(phone)) { seen.add(phone); newRaw.push(row) }
    })
    setCsvRawRows(newRaw)
    const { contacts, extraHeaders } = buildContacts(newRaw, csvAllHeaders, csvPhoneColumn)
    setCsvContacts(contacts)
    setCsvHeaders(extraHeaders)
    setCsvDups(0)
  }

  const activeButtons = buttons.filter(b => b.text.trim())

  function messageValid(): string | null {
    if (!text.trim()) return 'Preencha o texto da mensagem.'
    if (hasImage && images.length === 0) return 'Adicione ao menos uma imagem.'
    if (activeButtons.length === 0) return 'Adicione ao menos um botão.'
    const badLink = activeButtons.find(b => b.type === 'url' && !b.url?.trim())
    if (badLink) return `Preencha a URL do botão "${badLink.text}".`
    const longVariant = activeButtons.flatMap(b => variantsOf(b.id)).find(v => v.length > 20)
    if (longVariant) return `A variação de botão "${longVariant}" passa de 20 caracteres.`
    if (twoStep && !opener.trim()) return 'Escreva a mensagem de abertura (abordagem em 2 passos) ou desmarque a opção.'
    return null
  }

  function variantsOf(buttonId: string) {
    return (buttonVariants[buttonId] || '').split('|').map(v => v.trim()).filter(Boolean)
  }

  function buildPayload() {
    return {
      text,
      footer: footer || undefined,
      image: hasImage ? images[0] : undefined,
      images: hasImage ? images : undefined,
      opener: twoStep && opener.trim() ? opener.trim() : undefined,
      buttons: activeButtons.map(b => {
        const variants = variantsOf(b.id)
        const base = { id: b.id, text: b.text, variants: variants.length ? variants : undefined }
        return b.type === 'url'
          ? { ...base, type: 'url' as const, url: b.url!.trim() }
          : { ...base, type: 'reply' as const }
      }),
    }
  }

  async function handleResetSent() {
    setResettingSent(true)
    try {
      const d = await onResetSent()
      alert(`Números já enviados limpos: ${d.cleared}. Campanhas futuras poderão reenviar para os mesmos contatos.`)
    } finally {
      setResettingSent(false)
    }
  }

  const recipientCount = getActiveContacts().length
  const previewContact = getActiveContacts()[0]
  const previewText = applyVarsPreview(text, previewContact, firstNameOnly)
  const previewOpener = twoStep ? applyVarsPreview(opener, previewContact, firstNameOnly) : ''
  const previewFooter = footer.split('|')[0].trim()

  async function handleStart() {
    const contacts = getActiveContacts()
    if (!name.trim()) return alert('Digite o nome da campanha.')
    if (contacts.length === 0) return alert('Adicione pelo menos um número.')
    const msgErr = messageValid()
    if (msgErr) return alert(msgErr)
    if (selectedInstanceNames.length === 0) return alert('Selecione ao menos uma instância Wuzapi conectada.')

    setStarting(true)
    const result = await onStart({
      name: name.trim(),
      payload: buildPayload(),
      contacts,
      instanceNames: selectedInstanceNames,
      delayMin, delayMax,
      batchDelay,
      spinWithAI,
      firstNameOnly,
    })
    setStarting(false)
    if (!result.ok) return alert(result.error || 'Falha ao iniciar campanha.')
    onClose()
  }

  return (
    <div className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4">
      <div className="bg-gray-900 border border-gray-700 rounded-xl w-full max-w-2xl max-h-[90vh] flex flex-col">
        <div className="flex items-center justify-between p-5 border-b border-gray-800">
          <h2 className="font-semibold text-white flex items-center gap-2">
            <FlaskConical size={16} className="text-orange-400" /> Nova Campanha — Wuzapi
            <span className="text-[9px] font-bold uppercase tracking-wide bg-orange-500/20 text-orange-400 px-1.5 py-0.5 rounded">Beta</span>
          </h2>
          <button onClick={onClose} className="text-gray-400 hover:text-white"><X size={16} /></button>
        </div>

        <div className="flex border-b border-gray-800 px-5">
          {(['Destinatários', 'Mensagem', 'Instâncias & Revisar'] as const).map((label, i) => (
            <button key={label} onClick={() => setStep(i + 1)}
              className={`px-3 py-2.5 text-xs font-medium border-b-2 transition-colors ${
                step === i + 1 ? 'border-orange-500 text-white' : 'border-transparent text-gray-500 hover:text-gray-300'
              }`}>
              {i + 1}. {label}
            </button>
          ))}
        </div>

        <div className="p-5 overflow-y-auto flex-1 space-y-4">
          {/* ── STEP 1: Destinatários ── */}
          {step === 1 && (
            <>
              <div>
                <label className="block text-xs text-gray-400 mb-1.5">Nome da campanha</label>
                <input value={name} onChange={e => setName(e.target.value)}
                  placeholder="ex: Teste botão Wuzapi"
                  className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-orange-500" />
              </div>

              <div className="flex gap-2 mb-3">
                <button onClick={() => setContactsTab('manual')}
                  className={`flex-1 py-2 text-xs rounded-lg font-medium ${contactsTab === 'manual' ? 'bg-orange-600 text-white' : 'bg-gray-800 text-gray-400'}`}>
                  Manual
                </button>
                <button onClick={() => setContactsTab('csv')}
                  className={`flex-1 py-2 text-xs rounded-lg font-medium ${contactsTab === 'csv' ? 'bg-orange-600 text-white' : 'bg-gray-800 text-gray-400'}`}>
                  Importar CSV
                </button>
              </div>

              {contactsTab === 'manual' ? (
                <div>
                  <label className="block text-xs text-gray-400 mb-1.5">Números (um por linha — número,nome)</label>
                  <textarea value={contactsText} onChange={e => setContactsText(e.target.value)} rows={8}
                    placeholder={'5535998000000,João\n5535998000001,Maria'}
                    className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-orange-500 font-mono resize-none" />
                </div>
              ) : (
                <div className="space-y-3">
                  <label className="flex items-center justify-center gap-2 border-2 border-dashed border-gray-700 rounded-lg py-6 cursor-pointer hover:border-orange-500 transition-colors">
                    <Upload size={16} className="text-gray-500" />
                    <span className="text-sm text-gray-400">{csvFileName || 'Selecionar arquivo CSV'}</span>
                    <input type="file" accept=".csv" className="hidden" onChange={handleCsvUpload} />
                  </label>
                  {csvAllHeaders.length > 0 && (
                    <div>
                      <label className="block text-xs text-gray-400 mb-1.5">Coluna do telefone</label>
                      <select value={csvPhoneColumn} onChange={e => handlePhoneColumnChange(e.target.value)}
                        className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-orange-500">
                        {csvAllHeaders.map(h => <option key={h} value={h}>{h}</option>)}
                      </select>
                    </div>
                  )}
                  {csvDups > 0 && (
                    <div className="flex items-center justify-between bg-yellow-900/20 border border-yellow-800/40 rounded-lg px-3 py-2">
                      <span className="text-xs text-yellow-300 flex items-center gap-1.5"><AlertCircle size={12} /> {csvDups} duplicado(s)</span>
                      <button onClick={removeDuplicates} className="text-xs text-yellow-400 hover:text-yellow-200 underline">Remover</button>
                    </div>
                  )}
                  {csvHeaders.length > 0 && (
                    <div className="bg-indigo-950/40 border border-indigo-800/30 rounded-xl p-3 space-y-2">
                      <p className="text-[11px] font-medium text-indigo-400">Variáveis disponíveis no template:</p>
                      <div className="flex flex-wrap gap-1.5">
                        <code className="text-[11px] bg-gray-800 text-green-300 px-2 py-0.5 rounded">{'{{name}}'}</code>
                        {csvHeaders.map(h => (
                          <code key={h} className="text-[11px] bg-gray-800 text-indigo-300 px-2 py-0.5 rounded">{`{{${h}}}`}</code>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              <div className="flex items-center gap-1.5 text-xs text-gray-400 bg-gray-800/50 rounded-lg px-3 py-2">
                <Users size={12} /> {recipientCount} destinatário(s) prontos
              </div>
            </>
          )}

          {/* ── STEP 2: Mensagem ── */}
          {step === 2 && (
            <>
              <div>
                <label className="block text-xs text-gray-400 mb-1.5">Tipo de mensagem</label>
                <div className="grid grid-cols-2 gap-2">
                  {MESSAGE_TYPES.map(mt => (
                    <button key={mt.value} onClick={() => setMessageType(mt.value)}
                      className={`text-left p-2.5 rounded-lg border transition-colors ${
                        messageType === mt.value ? 'border-orange-500 bg-orange-900/20' : 'border-gray-700 bg-gray-800 hover:border-gray-600'
                      }`}>
                      <p className="text-xs font-semibold text-white">{mt.label}</p>
                      <p className="text-[10px] text-gray-500 mt-0.5">{mt.hint}</p>
                    </button>
                  ))}
                </div>
              </div>

              {hasImage && (
                <div>
                  <label className="block text-xs text-gray-400 mb-1.5">
                    Imagens <span className="text-gray-500">({images.length}/{MAX_IMAGES})</span>
                  </label>
                  {images.length === 0 ? (
                    <label className="flex items-center justify-center gap-2 border-2 border-dashed border-gray-700 rounded-lg py-6 cursor-pointer hover:border-orange-500 transition-colors">
                      <ImageIcon size={16} className="text-gray-500" />
                      <span className="text-sm text-gray-400">Selecionar uma ou mais imagens</span>
                      <input type="file" accept="image/*" multiple className="hidden" onChange={handleImages} />
                    </label>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {images.map((img, i) => (
                        <div key={i} className="relative">
                          <img src={img} alt={`imagem ${i + 1}`} className="h-20 w-20 object-cover rounded-lg border border-gray-700" />
                          <button onClick={() => setImages(prev => prev.filter((_, j) => j !== i))}
                            title="Remover imagem"
                            className="absolute -top-2 -right-2 bg-red-600 hover:bg-red-500 text-white rounded-full p-1">
                            <X size={10} />
                          </button>
                        </div>
                      ))}
                      {images.length < MAX_IMAGES && (
                        <label title="Adicionar mais imagens"
                          className="h-20 w-20 flex flex-col items-center justify-center gap-1 border-2 border-dashed border-gray-700 rounded-lg cursor-pointer hover:border-orange-500 transition-colors">
                          <Plus size={16} className="text-gray-500" />
                          <span className="text-[10px] text-gray-500">Adicionar</span>
                          <input type="file" accept="image/*" multiple className="hidden" onChange={handleImages} />
                        </label>
                      )}
                    </div>
                  )}
                  {images.length > 1 && (
                    <p className="text-[11px] text-orange-400/80 mt-1.5 flex items-center gap-1">
                      <Shuffle size={11} /> Cada envio sorteia uma das {images.length} imagens — todas saem na mesma proporção e nunca a mesma duas vezes seguidas.
                    </p>
                  )}
                </div>
              )}

              {(csvHeaders.length > 0 || contactsTab === 'csv') && (
                <div className="bg-indigo-950/40 border border-indigo-800/30 rounded-xl p-3 space-y-2">
                  <p className="text-[11px] font-medium text-indigo-400">Variáveis disponíveis (da base importada):</p>
                  <div className="flex flex-wrap gap-1.5">
                    <code className="text-[11px] bg-gray-800 text-green-300 px-2 py-0.5 rounded">{'{{name}}'}</code>
                    {csvHeaders.map(h => (
                      <code key={h} className="text-[11px] bg-gray-800 text-indigo-300 px-2 py-0.5 rounded">{`{{${h}}}`}</code>
                    ))}
                  </div>
                </div>
              )}

              <div className="bg-gray-800/60 border border-gray-700 rounded-lg p-3 space-y-2">
                <label className="flex items-center gap-2 text-xs text-gray-200 cursor-pointer select-none">
                  <input type="checkbox" checked={twoStep} onChange={e => setTwoStep(e.target.checked)} className="rounded" />
                  <MessagesSquare size={12} className="text-orange-400" /> Abordagem em 2 passos <span className="text-[10px] text-green-400">(recomendado contra anti-spam)</span>
                </label>
                <p className="text-[11px] text-gray-500 pl-5">
                  Primeiro vai um texto simples (ex: "Oi {'{{name}}'}, tudo bem?"). Alguns segundos depois, a mensagem com botão chega
                  respondendo (citando) essa abertura — como uma pessoa puxando conversa, em vez de um botão "do nada" no primeiro contato.
                </p>
                {twoStep && (
                  <textarea value={opener} onChange={e => setOpener(e.target.value)} rows={2}
                    placeholder={'Oi {{name}}, tudo bem? 😊'}
                    className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-orange-500 resize-none" />
                )}
              </div>

              <div>
                <label className="block text-xs text-gray-400 mb-1.5">{hasImage ? 'Legenda' : 'Texto da mensagem'}</label>
                <textarea value={text} onChange={e => { setText(e.target.value); setSpinPreview({ loading: false, variants: [] }) }} rows={hasImage ? 3 : 5}
                  placeholder={"Use {{name}} para nome, {{coluna}} para variáveis do CSV.\nEx: Olá {{name}}, temos uma oferta em {{cidade}}!"}
                  className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-orange-500 resize-none" />
              </div>

              <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer select-none">
                <input type="checkbox" checked={firstNameOnly}
                  onChange={e => setFirstNameOnly(e.target.checked)} className="rounded" />
                Usar apenas o primeiro nome em {'{{name}}'} <span className="text-gray-500">(ex: "João Silva" → "João")</span>
              </label>

              {previewText && (
                <div className="bg-gray-800 rounded-lg border border-gray-700 p-3 space-y-1.5">
                  <div className="flex items-center gap-1.5 text-[11px] text-gray-500">
                    <Eye size={11} /> Preview com {previewContact?.name || 'primeiro contato'}
                  </div>
                  <div className="bg-orange-900/20 border border-orange-800/30 rounded-lg px-3 py-2 text-xs text-orange-200 whitespace-pre-wrap leading-relaxed">
                    {previewText}
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs text-gray-400 mb-1.5">Rodapé (opcional)</label>
                <input value={footer} onChange={e => setFooter(e.target.value)}
                  placeholder="ex: Equipe Comercial | Atendimento | Time de Vendas"
                  className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-orange-500" />
                <p className="text-[10px] text-gray-500 mt-1">Separe variações com <code className="text-orange-300">|</code> — cada envio sorteia uma.</p>
              </div>

              <div>
                <label className="block text-xs text-gray-400 mb-1.5">Botões (até 3)</label>
                <div className="space-y-2">
                  {buttons.map((btn, i) => (
                    <div key={btn.id} className="bg-gray-800/60 border border-gray-700 rounded-lg p-2.5 space-y-2">
                      <div className="flex gap-2">
                        <input value={btn.text} maxLength={20}
                          onChange={e => updateButton(btn.id, { text: e.target.value })}
                          placeholder={`Botão ${i + 1} (máx. 20 caracteres)`}
                          className="flex-1 bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-orange-500" />
                        {buttons.length > 1 && (
                          <button onClick={() => setButtons(bs => bs.filter(b => b.id !== btn.id))}
                            className="p-2 text-red-400 hover:bg-gray-900 rounded-lg"><Trash2 size={14} /></button>
                        )}
                      </div>
                      <div className="flex items-center gap-2">
                        <button onClick={() => updateButton(btn.id, { type: 'reply' })}
                          className={`flex-1 py-1.5 text-xs rounded-lg font-medium transition-colors ${
                            (btn.type ?? 'reply') === 'reply' ? 'bg-orange-600 text-white' : 'bg-gray-900 text-gray-400 hover:text-gray-200'
                          }`}>
                          Normal
                        </button>
                        <button onClick={() => updateButton(btn.id, { type: 'url' })}
                          className={`flex-1 flex items-center justify-center gap-1 py-1.5 text-xs rounded-lg font-medium transition-colors ${
                            btn.type === 'url' ? 'bg-orange-600 text-white' : 'bg-gray-900 text-gray-400 hover:text-gray-200'
                          }`}>
                          <Link2 size={11} /> Link
                        </button>
                      </div>
                      {btn.type === 'url' && (
                        <input value={btn.url || ''} onChange={e => updateButton(btn.id, { url: e.target.value })}
                          placeholder="https://..."
                          className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white placeholder-gray-500 focus:outline-none focus:border-orange-500" />
                      )}
                      <input value={buttonVariants[btn.id] || ''}
                        onChange={e => setButtonVariants(v => ({ ...v, [btn.id]: e.target.value }))}
                        placeholder="Variações (opcional): Tenho interesse | Me conta mais"
                        className="w-full bg-gray-900 border border-gray-700 rounded-lg px-3 py-1.5 text-xs text-white placeholder-gray-600 focus:outline-none focus:border-orange-500" />
                      {variantsOf(btn.id).some(v => v.length > 20) && (
                        <p className="text-[10px] text-red-400">Cada variação pode ter no máximo 20 caracteres.</p>
                      )}
                    </div>
                  ))}
                  {buttons.length < 3 && (
                    <button onClick={() => setButtons(bs => [...bs, { id: uid(), text: '', type: 'reply' }])}
                      className="flex items-center gap-1.5 text-xs text-orange-400 hover:text-orange-300">
                      <Plus size={12} /> Adicionar botão
                    </button>
                  )}
                </div>
              </div>
            </>
          )}

          {/* ── STEP 3: Instâncias & Revisar ── */}
          {step === 3 && (
            <>
              <div>
                <label className="block text-xs text-gray-400 mb-1.5">Instâncias Wuzapi conectadas</label>
                {connected.length === 0 ? (
                  <div className="flex items-center gap-2 text-yellow-400 text-xs bg-yellow-400/10 rounded-lg px-3 py-2">
                    <AlertCircle size={12} /> Nenhuma instância conectada. Vá em Canais e conecte uma primeiro.
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {connected.map(inst => (
                      <label key={inst.name} className="flex items-center gap-2 bg-gray-800 rounded-lg px-3 py-2 cursor-pointer">
                        <input type="checkbox" checked={selectedInstanceNames.includes(inst.name)}
                          onChange={e => setSelectedInstanceNames(prev => e.target.checked ? [...prev, inst.name] : prev.filter(n => n !== inst.name))} />
                        <span className="text-sm text-white">{inst.label || inst.name}</span>
                      </label>
                    ))}
                  </div>
                )}
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs text-gray-400 mb-1.5">Delay mínimo (s)</label>
                  <input type="number" min={1} value={delayMin} onChange={e => setDelayMin(Number(e.target.value))}
                    className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-orange-500" />
                </div>
                <div>
                  <label className="block text-xs text-gray-400 mb-1.5">Delay máximo (s)</label>
                  <input type="number" min={1} value={delayMax} onChange={e => setDelayMax(Number(e.target.value))}
                    className="w-full bg-gray-800 border border-gray-700 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-orange-500" />
                </div>
              </div>

              <div className="bg-gray-800 rounded-lg border border-gray-700 overflow-hidden">
                <label className="flex items-center gap-2 px-3 py-2.5 cursor-pointer select-none">
                  <input type="checkbox" checked={batchDelay.enabled}
                    onChange={e => setBatchDelay(s => ({ ...s, enabled: e.target.checked }))}
                    className="rounded border-gray-600 bg-gray-900 text-orange-500 focus:ring-0" />
                  <span className="text-xs text-gray-300">☕ Pausa a cada lote de mensagens</span>
                </label>
                {batchDelay.enabled && (
                  <div className="border-t border-gray-700 px-3 pb-3 pt-2 space-y-2">
                    <div className="flex items-center gap-2 text-xs text-gray-400">
                      <span className="text-gray-500 w-20 shrink-0">A cada</span>
                      <input type="number" min={1} value={batchDelay.everyMin}
                        onChange={e => setBatchDelay(s => ({ ...s, everyMin: +e.target.value }))}
                        className="w-14 bg-gray-900 border border-gray-700 rounded px-2 py-1 text-center text-white focus:outline-none focus:border-orange-500" />
                      <span className="text-gray-600">a</span>
                      <input type="number" min={1} value={batchDelay.everyMax}
                        onChange={e => setBatchDelay(s => ({ ...s, everyMax: +e.target.value }))}
                        className="w-14 bg-gray-900 border border-gray-700 rounded px-2 py-1 text-center text-white focus:outline-none focus:border-orange-500" />
                      <span className="text-gray-500">envios</span>
                    </div>
                    <div className="flex items-center gap-2 text-xs text-gray-400">
                      <span className="text-gray-500 w-20 shrink-0">Pausar</span>
                      <input type="number" min={1} value={batchDelay.pauseMin}
                        onChange={e => setBatchDelay(s => ({ ...s, pauseMin: +e.target.value }))}
                        className="w-14 bg-gray-900 border border-gray-700 rounded px-2 py-1 text-center text-white focus:outline-none focus:border-orange-500" />
                      <span className="text-gray-600">a</span>
                      <input type="number" min={1} value={batchDelay.pauseMax}
                        onChange={e => setBatchDelay(s => ({ ...s, pauseMax: +e.target.value }))}
                        className="w-14 bg-gray-900 border border-gray-700 rounded px-2 py-1 text-center text-white focus:outline-none focus:border-orange-500" />
                      <span className="text-gray-500">seg</span>
                    </div>
                    <p className="text-[11px] text-orange-400/70">
                      Ex: a cada {batchDelay.everyMin}–{batchDelay.everyMax} envios, pausa de {batchDelay.pauseMin}–{batchDelay.pauseMax}s para parecer mais humano.
                    </p>
                  </div>
                )}
              </div>

              <label className="flex items-center gap-2 text-xs text-gray-300 cursor-pointer select-none">
                <input type="checkbox" checked={spinWithAI}
                  onChange={e => setSpinWithAI(e.target.checked)} className="rounded" />
                <Zap size={11} className="text-yellow-400" /> Randomizar disparo com IA — mensagem diferente a cada envio (GROQ_API_KEY ou OPENAI_API_KEY)
              </label>
              {spinWithAI && (
                <div className="-mt-2 pl-5 space-y-2">
                  <p className="text-[11px] text-gray-500">
                    A IA reescreve o texto a cada envio mantendo o mesmo contexto/oferta, e nunca repete uma versão já enviada.
                    As variáveis {'{{...}}'}, números, valores e links ficam <span className="text-gray-300">sempre idênticos ao original</span> — toda
                    versão é conferida antes do envio; se a IA mexer em qualquer um deles, a versão é descartada e é gerada outra
                    (se nenhuma passar, vai o texto original).
                    {twoStep && opener.trim() && (
                      <> A <span className="text-gray-300">mensagem de abertura</span> (2 passos) também é variada a cada envio, com as mesmas regras.</>
                    )}
                  </p>
                  <button onClick={handleSpinPreview} disabled={spinPreview.loading}
                    className="flex items-center gap-1.5 px-2.5 py-1.5 bg-gray-800 hover:bg-gray-700 text-yellow-300 text-[11px] rounded-lg disabled:opacity-50">
                    {spinPreview.loading ? <Loader2 size={11} className="animate-spin" /> : <Shuffle size={11} />} Testar variações
                  </button>
                  {spinPreview.error && (
                    <p className="text-[11px] text-red-400 flex items-center gap-1"><AlertCircle size={11} /> {spinPreview.error}</p>
                  )}
                  {(spinPreview.openerVariants?.length ?? 0) > 0 && (
                    <div className="space-y-1.5">
                      {spinPreview.openerVariants!.map((v, i) => (
                        <div key={`op${i}`} className="bg-gray-800 border border-orange-800/40 rounded-lg px-3 py-2">
                          <p className="text-[10px] text-orange-400/80 mb-0.5">Abertura — variação {i + 1}</p>
                          <p className="text-xs text-gray-200 whitespace-pre-wrap leading-relaxed">{applyVarsPreview(v, previewContact, firstNameOnly)}</p>
                        </div>
                      ))}
                    </div>
                  )}
                  {spinPreview.variants.length > 0 && (
                    <div className="space-y-1.5">
                      {spinPreview.variants.map((v, i) => (
                        <div key={i} className="bg-gray-800 border border-gray-700 rounded-lg px-3 py-2">
                          <p className="text-[10px] text-gray-500 mb-0.5">Variação {i + 1} {previewContact?.name ? `(com ${previewContact.name})` : ''}</p>
                          <p className="text-xs text-gray-200 whitespace-pre-wrap leading-relaxed">{applyVarsPreview(v, previewContact, firstNameOnly)}</p>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              <div className="bg-gray-800/50 rounded-lg p-3 text-xs text-gray-400 space-y-1">
                <p className="flex items-center gap-1.5"><FileText size={11} /> {recipientCount} destinatário(s)</p>
                <p className="flex items-center gap-1.5"><CheckCircle2 size={11} /> Mensagem: {twoStep ? 'abertura em texto + ' : ''}{MESSAGE_TYPES.find(m => m.value === messageType)?.label} · {activeButtons.length} botão(ões){hasImage && images.length > 1 ? ` · ${images.length} imagens em rodízio` : ''}{spinWithAI ? ' · texto variado por IA' : ''}</p>
              </div>

              <div className="bg-green-950/30 border border-green-800/30 rounded-lg p-3 text-[11px] text-green-200/80 space-y-1">
                <p className="flex items-center gap-1.5 font-medium text-green-300"><ShieldCheck size={12} /> Proteções automáticas deste disparo</p>
                <p>• "Digitando..." antes de cada mensagem, com online/offline em volta</p>
                <p>• Imagem com arquivo único por envio e IDs de botão aleatórios</p>
                <p>• Números conferidos em lote antes (quem não tem WhatsApp sai sem gastar envio)</p>
                <p>• Lista em ordem embaralhada e ritmo irregular entre envios</p>
                <p>• Recibo real de entrega/leitura — se as mensagens pararem de chegar, a instância sai da rotação</p>
              </div>

              {/* Preview de como a mensagem vai chegar pro cliente */}
              <div className="bg-gray-800 rounded-lg border border-gray-700 p-3 space-y-2">
                <div className="flex items-center gap-1.5 text-[11px] text-gray-500">
                  <Eye size={11} /> Como vai chegar para o cliente {previewContact?.name ? `(ex: ${previewContact.name})` : ''}
                </div>
                <div className="max-w-xs mx-auto space-y-2">
                  {previewOpener && (
                    <div className="bg-[#202c33] rounded-xl px-3 py-2 shadow-lg">
                      <p className="text-sm text-gray-100 whitespace-pre-wrap">{previewOpener}</p>
                    </div>
                  )}
                  <div className="bg-[#202c33] rounded-xl overflow-hidden shadow-lg">
                    {previewOpener && (
                      <div className="mx-2 mt-2 border-l-4 border-[#00a884] bg-black/20 rounded px-2 py-1">
                        <p className="text-[10px] text-[#00a884] font-medium">Você</p>
                        <p className="text-[11px] text-gray-400 truncate">{previewOpener}</p>
                      </div>
                    )}
                    {hasImage && (
                      <div className="relative bg-gray-700 h-28 flex items-center justify-center overflow-hidden">
                        {images[0]
                          ? <img src={images[0]} alt="header" className="w-full h-full object-cover" />
                          : <ImageIcon size={20} className="text-gray-500" />}
                        {images.length > 1 && (
                          <span className="absolute top-1.5 right-1.5 flex items-center gap-1 bg-black/70 text-white text-[10px] px-1.5 py-0.5 rounded">
                            <Shuffle size={9} /> 1 de {images.length} (sorteada por envio)
                          </span>
                        )}
                      </div>
                    )}
                    <div className="px-3 py-3">
                      <p className="text-sm text-gray-100 whitespace-pre-wrap leading-relaxed">
                        {previewText || <span className="text-gray-500">Escreva a mensagem no passo 2</span>}
                      </p>
                    </div>
                    {previewFooter && (
                      <div className="px-3 pb-2">
                        <p className="text-xs text-gray-500">{previewFooter}</p>
                      </div>
                    )}
                    {activeButtons.length > 0 && (
                      <div className="border-t border-gray-700">
                        {activeButtons.map((btn, i) => (
                          <div key={btn.id} className={`px-3 py-2 text-center text-xs text-[#00a884] font-medium flex items-center justify-center gap-1 ${i > 0 ? 'border-t border-gray-700' : ''}`}>
                            {btn.type === 'url' && <Link2 size={10} />} {btn.text}
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div className="flex items-center justify-between border-t border-gray-800 pt-3">
                <p className="text-[11px] text-gray-500">Já enviou pra alguém e quer permitir reenvio nesta campanha?</p>
                <button onClick={handleResetSent} disabled={resettingSent}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-gray-800 hover:bg-gray-700 text-gray-300 text-xs rounded-lg disabled:opacity-50">
                  {resettingSent ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />} Limpar enviados
                </button>
              </div>
            </>
          )}
        </div>

        <div className="flex items-center justify-between p-5 border-t border-gray-800">
          <button onClick={() => step > 1 ? setStep(step - 1) : onClose()}
            className="px-4 py-2 text-sm text-gray-400 hover:text-white">
            {step > 1 ? '← Anterior' : 'Cancelar'}
          </button>
          {step < 3 ? (
            <button onClick={() => setStep(step + 1)}
              className="px-4 py-2 bg-orange-600 hover:bg-orange-500 text-sm text-white rounded-lg">
              Próximo →
            </button>
          ) : (
            <button onClick={handleStart} disabled={starting}
              className="flex items-center gap-2 px-4 py-2 bg-orange-600 hover:bg-orange-500 disabled:opacity-50 text-sm text-white rounded-lg">
              {starting ? <><Loader2 size={14} className="animate-spin" /> Iniciando...</> : <><Send size={14} /> Iniciar Campanha</>}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
