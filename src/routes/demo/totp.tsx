import { createFileRoute } from '@tanstack/react-router'
import { useEffect, useMemo, useState } from 'react'

export const Route = createFileRoute('/demo/totp')({
  component: TotpPage,
})

type TotpConfig = {
  secret: Uint8Array<ArrayBuffer>
  digits: number
  period: number
  algorithm: 'SHA-1' | 'SHA-256' | 'SHA-512'
  label?: string
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

function base32Decode(input: string): Uint8Array<ArrayBuffer> {
  const clean = input.toUpperCase().replace(/[\s\-=]/g, '')
  if (!clean) throw new Error('Empty secret')
  let bits = 0
  let value = 0
  const out: Array<number> = []
  for (const ch of clean) {
    const idx = BASE32.indexOf(ch)
    if (idx === -1) throw new Error(`Invalid base32 character "${ch}"`)
    value = (value << 5) | idx
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return new Uint8Array(out)
}

function parseInput(raw: string): TotpConfig {
  const text = raw.trim()
  if (text.toLowerCase().startsWith('otpauth://')) {
    const url = new URL(text)
    const secret = url.searchParams.get('secret')
    if (!secret) throw new Error('otpauth URI has no secret param')
    const algo = (url.searchParams.get('algorithm') ?? 'SHA1').toUpperCase()
    return {
      secret: base32Decode(secret),
      digits: Number(url.searchParams.get('digits') ?? 6),
      period: Number(url.searchParams.get('period') ?? 30),
      algorithm:
        algo === 'SHA256' ? 'SHA-256' : algo === 'SHA512' ? 'SHA-512' : 'SHA-1',
      label: decodeURIComponent(url.pathname.replace(/^\/+(totp\/)?/, '')),
    }
  }
  return { secret: base32Decode(text), digits: 6, period: 30, algorithm: 'SHA-1' }
}

async function generateTotp(cfg: TotpConfig, counter: number): Promise<string> {
  // RFC 4226: counter is an 8-byte big-endian integer
  const msg = new ArrayBuffer(8)
  const view = new DataView(msg)
  view.setUint32(0, Math.floor(counter / 2 ** 32))
  view.setUint32(4, counter >>> 0)

  const key = await crypto.subtle.importKey(
    'raw',
    cfg.secret,
    { name: 'HMAC', hash: cfg.algorithm },
    false,
    ['sign'],
  )
  const hmac = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg))

  // Dynamic truncation
  const offset = hmac[hmac.length - 1] & 0x0f
  const bin =
    ((hmac[offset] & 0x7f) << 24) |
    (hmac[offset + 1] << 16) |
    (hmac[offset + 2] << 8) |
    hmac[offset + 3]
  return (bin % 10 ** cfg.digits).toString().padStart(cfg.digits, '0')
}

function useNow(intervalMs: number) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(id)
  }, [intervalMs])
  return now
}

type HistoryEntry = { key: string; usedAt: number; label?: string }
const HISTORY_KEY = 'totp-history'

// Not secure on purpose: these are throwaway sample-user keys.
function readHistory(): Array<HistoryEntry> {
  try {
    return JSON.parse(localStorage.getItem(HISTORY_KEY) ?? '[]')
  } catch {
    return []
  }
}

function writeHistory(entries: Array<HistoryEntry>) {
  localStorage.setItem(HISTORY_KEY, JSON.stringify(entries))
}

function timeAgo(ms: number, now: number) {
  const s = Math.max(0, Math.round((now - ms) / 1000))
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return new Date(ms).toLocaleDateString()
}

function TotpPage() {
  const [input, setInput] = useState('')
  const [codes, setCodes] = useState<{ current: string; next: string } | null>(null)
  const [copied, setCopied] = useState<string | null>(null)
  const now = useNow(250)
  const [history, setHistory] = useState<Array<HistoryEntry>>([])

  // localStorage only exists client-side; read after hydration.
  useEffect(() => setHistory(readHistory()), [])

  const remember = (key: string, cfg: TotpConfig) => {
    const trimmed = key.trim()
    setHistory((prev) => {
      const next = [
        { key: trimmed, usedAt: Date.now(), label: cfg.label || undefined },
        ...prev.filter((h) => h.key !== trimmed),
      ].slice(0, 50)
      writeHistory(next)
      return next
    })
  }

  const forget = (key: string) => {
    setHistory((prev) => {
      const next = prev.filter((h) => h.key !== key)
      writeHistory(next)
      return next
    })
  }

  const loadKey = async (text: string) => {
    setInput(text)
    try {
      const cfg = parseInput(text)
      remember(text, cfg)
      const code = await generateTotp(cfg, Math.floor(Date.now() / 1000 / cfg.period))
      await copy(code)
    } catch {
      // error is surfaced via `parsed`
    }
  }

  const parsed = useMemo(() => {
    if (!input.trim()) return { cfg: null, error: null }
    try {
      return { cfg: parseInput(input), error: null }
    } catch (e) {
      return { cfg: null, error: (e as Error).message }
    }
  }, [input])

  const period = parsed.cfg?.period ?? 30
  const counter = Math.floor(now / 1000 / period)
  const remaining = period - ((now / 1000) % period)

  useEffect(() => {
    const cfg = parsed.cfg
    if (!cfg) {
      setCodes(null)
      return
    }
    let cancelled = false
    Promise.all([generateTotp(cfg, counter), generateTotp(cfg, counter + 1)])
      .then(([current, next]) => {
        if (!cancelled) setCodes({ current, next })
      })
      .catch(() => {
        if (!cancelled) setCodes(null)
      })
    return () => {
      cancelled = true
    }
  }, [parsed.cfg, counter])

  const copy = async (code: string) => {
    await navigator.clipboard.writeText(code)
    setCopied(code)
    setTimeout(() => setCopied((c) => (c === code ? null : c)), 1200)
  }

  // Paste → compute → copy, so the whole flow is one keystroke.
  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const text = e.clipboardData.getData('text')
    e.preventDefault()
    await loadKey(text)
  }

  const urgent = remaining < 5

  return (
    <main className="min-h-[calc(100vh-72px)] bg-gray-950 text-gray-100 flex items-start justify-center p-8 pt-24">
      <div className="w-full max-w-xl">
        <h1 className="text-3xl font-bold mb-1">TOTP Code</h1>
        <p className="text-gray-400 mb-6 text-sm">
          Paste a base32 secret or <code className="text-cyan-400">otpauth://</code> URI.
          The current code is copied automatically. Nothing leaves the browser.
        </p>

        <textarea
          autoFocus
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onPaste={handlePaste}
          onFocus={(e) => e.target.select()}
          onBlur={() => parsed.cfg && remember(input, parsed.cfg)}
          placeholder="JBSWY3DPEHPK3PXP"
          rows={2}
          spellCheck={false}
          className="w-full font-mono text-sm bg-gray-900 border border-gray-700 rounded-lg p-3 focus:outline-none focus:border-cyan-500 resize-none"
        />

        {parsed.error && <p className="text-red-400 text-sm mt-2">{parsed.error}</p>}

        {codes && (
          <div className="mt-8">
            {parsed.cfg?.label && (
              <p className="text-gray-400 text-sm mb-2">{parsed.cfg.label}</p>
            )}
            <button
              onClick={() => copy(codes.current)}
              title="Click to copy"
              className={`w-full text-left font-mono text-6xl tracking-[0.2em] tabular-nums transition-colors ${
                urgent ? 'text-amber-400' : 'text-white'
              } hover:text-cyan-300`}
            >
              {codes.current.slice(0, 3)} {codes.current.slice(3)}
            </button>

            <div className="h-1 bg-gray-800 rounded mt-4 overflow-hidden">
              <div
                className={`h-full ${urgent ? 'bg-amber-400' : 'bg-cyan-500'}`}
                style={{ width: `${(remaining / period) * 100}%` }}
              />
            </div>

            <div className="flex justify-between items-center mt-3 text-sm text-gray-400">
              <span>
                {copied === codes.current ? (
                  <span className="text-green-400">Copied ✓</span>
                ) : (
                  `${Math.ceil(remaining)}s remaining`
                )}
              </span>
              <button
                onClick={() => copy(codes.next)}
                className="font-mono hover:text-cyan-300"
                title="Click to copy next code"
              >
                {copied === codes.next ? (
                  <span className="text-green-400">Copied ✓</span>
                ) : (
                  <>next: {codes.next}</>
                )}
              </button>
            </div>
          </div>
        )}

        {history.length > 0 && (
          <div className="mt-12">
            <div className="flex justify-between items-center mb-2">
              <h2 className="text-sm uppercase tracking-wide text-gray-500">Recent keys</h2>
              <button
                onClick={() => {
                  writeHistory([])
                  setHistory([])
                }}
                className="text-xs text-gray-500 hover:text-red-400"
              >
                Clear all
              </button>
            </div>
            <ul className="divide-y divide-gray-800 border border-gray-800 rounded-lg">
              {history.map((h) => (
                <li
                  key={h.key}
                  className={`flex items-center gap-3 px-3 py-2 text-sm ${
                    h.key === input.trim() ? 'bg-gray-900' : ''
                  }`}
                >
                  <button
                    onClick={() => loadKey(h.key)}
                    className="flex-1 min-w-0 text-left hover:text-cyan-300"
                    title="Load and copy current code"
                  >
                    {h.label && <span className="text-gray-300 mr-2">{h.label}</span>}
                    <span className="font-mono text-gray-500 truncate inline-block max-w-full align-bottom">
                      {h.key}
                    </span>
                  </button>
                  <span className="text-gray-500 whitespace-nowrap">{timeAgo(h.usedAt, now)}</span>
                  <button
                    onClick={() => forget(h.key)}
                    className="text-gray-600 hover:text-red-400"
                    title="Remove"
                  >
                    ×
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </main>
  )
}
