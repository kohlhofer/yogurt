import type { ChatRequest, Engine } from './engine'
import type { Installed } from './setup'
import type { Settings } from './settings'
import type { EngineMessage } from '../shared/engine-protocol'
import { languageName } from './asr/appleSpeech'

/**
 * Remote models: notes, embeddings and speech from an OpenAI-compatible server on another machine (a Mac Studio on the
 * tailnet running oMLX, say) instead of models downloaded and run here. Set in settings.json as "remote", or with
 * YOGURT_REMOTE_URL and YOGURT_REMOTE_KEY (the environment wins). With it set, nothing is downloaded and no model runs
 * on this computer; recording and the meeting library stay here.
 */
export type RemoteConfig = {
  /** the API's base, ending in /v1 */
  url: string
  key?: string
  /** model ids as the server's /v1/models lists them */
  notes: string
  embed: string
  speech: string
  /** the notes model's context, in tokens: long meetings are split into parts that fit */
  contextSize: number
  /** the embedding's length kept (Matryoshka models can be cut shorter) */
  embedDims: number
}

const DEFAULTS = { notes: 'Qwen3.8-27B-oQ6e-mtp', embed: 'Qwen3-Embedding-0.6B', speech: 'whisper-large-v3-turbo', contextSize: 65_536, embedDims: 1024 }

export function remoteConfig(s: Settings, env: Record<string, string | undefined> = process.env): RemoteConfig | undefined {
  const r = s.remote ?? {}
  const url = (env.YOGURT_REMOTE_URL ?? r.url)?.trim().replace(/\/+$/, '')
  if (!url || !/^https?:\/\//.test(url)) return undefined
  const num = (v: unknown, d: number) => (typeof v === 'number' && v > 0 ? Math.floor(v) : d)
  return {
    url,
    key: env.YOGURT_REMOTE_KEY ?? r.key,
    notes: env.YOGURT_REMOTE_NOTES ?? r.notes ?? DEFAULTS.notes,
    embed: env.YOGURT_REMOTE_EMBED ?? r.embed ?? DEFAULTS.embed,
    speech: env.YOGURT_REMOTE_SPEECH ?? r.speech ?? DEFAULTS.speech,
    contextSize: num(r.contextSize, DEFAULTS.contextSize),
    embedDims: num(r.embedDims, DEFAULTS.embedDims),
  }
}

/** a model "path" that names a remote model: the rest of the app passes it around like a file it never opens */
export const REMOTE = 'remote:'
export const remotePath = (model: string) => REMOTE + model
export const isRemotePath = (p: string | undefined): p is string => !!p && p.startsWith(REMOTE)
export const remoteModel = (p: string) => p.slice(REMOTE.length)

/** what setup reports as installed: every model on the server, none on disk */
export const remoteInstalled = (c: RemoteConfig): Installed => ({ asr: remotePath(c.speech), llm: remotePath(c.notes), embed: remotePath(c.embed) })

/** Qwen3-Embedding's prompts: an instruction on the question, the passage as it is */
export const remoteQueryText = (q: string) => `Instruct: Given a question about past meetings, find the parts of meeting transcripts and notes that answer it\nQuery: ${q}`
export const remoteDocText = (title: string, text: string) => `${title.trim() || 'Untitled meeting'}\n${text}`

const headers = (c: RemoteConfig): Record<string, string> => ({ 'content-type': 'application/json', ...(c.key ? { authorization: `Bearer ${c.key}` } : {}) })

/** a model the server has to load first can take a minute before its first word */
const FIRST_WORD_MS = 5 * 60_000

async function failed(res: Response, what: string): Promise<Error> {
  const body = await res.text().catch(() => '')
  return new Error(`${what}: the server answered ${res.status}${body ? ` (${body.slice(0, 200)})` : ''}`)
}

/**
 * The notes model as an OpenAI-compatible server gives it. Thinking is turned off (chat_template_kwargs), as the local
 * engine does with a zero thought budget. Token counts are an estimate: the server has no tokenizer endpoint, and a
 * count only decides where a long meeting is split, so it errs long (a word piece every 3 characters).
 */
export class RemoteEngine implements Engine {
  private c: RemoteConfig
  private fetchFn: typeof fetch
  constructor(c: RemoteConfig, fetchFn: typeof fetch = fetch) { this.c = c; this.fetchFn = fetchFn }

  async load(_modelPath: string, contextSize: number) { return { contextSize: Math.min(contextSize, this.c.contextSize) } }
  async unload() {}
  async count(texts: string[]) { return texts.map((t) => Math.ceil(t.length / 3)) }
  async preload(_messages: EngineMessage[]) { return 0 }
  async unloadEmbed() {}
  onExit() {}
  dispose() {}

  async chat(req: ChatRequest, onToken: (text: string) => void, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    const first = AbortSignal.timeout(FIRST_WORD_MS)
    const ctl = new AbortController()
    const stop = () => ctl.abort(signal?.reason ?? first.reason)
    signal?.addEventListener('abort', stop, { once: true })
    first.addEventListener('abort', stop, { once: true })
    try {
      const res = await this.fetchFn(`${this.c.url}/chat/completions`, {
        method: 'POST', headers: headers(this.c), signal: ctl.signal,
        body: JSON.stringify({
          model: this.c.notes, messages: req.messages, stream: true,
          ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
          ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
          chat_template_kwargs: { enable_thinking: false },
        }),
      })
      if (!res.ok || !res.body) throw await failed(res, 'The notes model')
      let out = '', buf = '', started = false
      const decoder = new TextDecoder()
      for await (const part of res.body as unknown as AsyncIterable<Uint8Array>) {
        buf += decoder.decode(part, { stream: true })
        let nl: number
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          const text = sseText(line)
          if (!text) continue
          if (!started) { started = true; first.removeEventListener('abort', stop) }
          out += text
          onToken(text)
        }
      }
      return out
    } catch (e) {
      if (signal?.aborted) throw new Error('Stopped')
      throw e
    } finally {
      signal?.removeEventListener('abort', stop)
      first.removeEventListener('abort', stop)
    }
  }

  async embed(_modelPath: string, texts: string[]): Promise<number[][]> {
    if (!texts.length) return []
    const res = await this.fetchFn(`${this.c.url}/embeddings`, { method: 'POST', headers: headers(this.c), signal: AbortSignal.timeout(FIRST_WORD_MS), body: JSON.stringify({ model: this.c.embed, input: texts }) })
    if (!res.ok) throw await failed(res, 'The embedding model')
    const body = (await res.json()) as { data?: Array<{ index?: number; embedding: number[] }> }
    const data = [...(body.data ?? [])].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
    if (data.length !== texts.length) throw new Error(`The embedding model gave ${data.length} vectors for ${texts.length} texts`)
    return data.map((d) => d.embedding)
  }
}

/** the words in one server-sent line of a streamed chat ('' for anything else: comments, [DONE], a role-only delta) */
export function sseText(line: string): string {
  if (!line.startsWith('data:')) return ''
  const data = line.slice(5).trim()
  if (!data || data === '[DONE]') return ''
  try {
    const j = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string | null } }>; error?: { message?: string } }
    if (j.error) throw new Error(j.error.message ?? 'The notes model failed')
    return j.choices?.[0]?.delta?.content ?? ''
  } catch (e) {
    if (e instanceof SyntaxError) return ''
    throw e
  }
}

/**
 * One whisper-server /inference request sent as an OpenAI /audio/transcriptions request instead, its answer in
 * whisper-server's shape. The server gives no language probability: a language it reports counts as heard clearly
 * enough to keep a track on (0.85: over the lock's 0.8, under the 0.9 it takes to move a locked track to another).
 */
export async function remoteTranscription(c: RemoteConfig, wav: Blob, fields: Record<string, string>, o: { signal: AbortSignal; fetchFn?: typeof fetch }): Promise<Response> {
  const form = new FormData()
  form.set('file', wav, 'chunk.wav')
  form.set('model', c.speech)
  form.set('response_format', 'verbose_json')
  if (fields.language && fields.language !== 'auto') form.set('language', fields.language)
  if (fields.prompt) form.set('prompt', fields.prompt)
  if (fields.temperature) form.set('temperature', fields.temperature)
  const res = await (o.fetchFn ?? fetch)(`${c.url}/audio/transcriptions`, { method: 'POST', body: form, signal: o.signal, headers: c.key ? { authorization: `Bearer ${c.key}` } : {} })
  if (!res.ok) return res
  const body = (await res.json()) as { language?: string; segments?: unknown[] }
  const told = fields.language && fields.language !== 'auto' ? fields.language : undefined
  const code = body.language?.toLowerCase()
  const language = code ? (code.length <= 3 ? languageName(code) : code) : told ? languageName(told) : undefined
  return Response.json({ segments: body.segments ?? [], ...(language ? { detected_language: language, detected_language_probability: told ? 1 : 0.85 } : {}) })
}

/** speech on the server, standing where a whisper-server process would: nothing to start, stop or relaunch here */
export function remoteSpeechServer(c: RemoteConfig) {
  return {
    remote: c,
    running: true, launches: 0, cpuOnly: false, cpuRtf: null, tooSlow: false,
    url: async () => c.url,
    resetBudget() {},
    gpuAgain: () => false,
    /** a chunk of audio takes well under a second; a model the server loads first, about a minute */
    timeoutMs: (samples: number) => Math.max(120_000, Math.round(samples / 16) * 2),
    timed() {},
    slow() {},
    wedged: async () => c.url,
    alive: async () => true,
    kill() {},
    stop: async () => {},
  }
}
