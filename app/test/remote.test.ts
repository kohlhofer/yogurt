import { describe, expect, it } from 'vitest'
import { RemoteEngine, remoteConfig, remoteInstalled, remoteSpeechServer, sseText, isRemotePath } from '../src/main/remote'
import { createTranscriber } from '../src/main/asr/transcribe'
import { SetupController } from '../src/main/setup'
import type { Chunk } from '../src/main/asr/chunker'

const cfg = remoteConfig({ remote: { url: 'http://studio.test:8443/v1/', key: 'k' } }, {})!

type Call = { url: string; init: RequestInit }
/** a fetch that records each call and answers with what reply() makes of it */
function fakeFetch(reply: (c: Call) => Response) {
  const calls: Call[] = []
  const fn = (async (url: string | URL, init?: RequestInit) => { const c = { url: String(url), init: init ?? {} }; calls.push(c); return reply(c) }) as typeof fetch
  return { fn, calls }
}
const sse = (lines: string[]) => new Response(new ReadableStream({
  start(ctl) { for (const l of lines) ctl.enqueue(new TextEncoder().encode(l)); ctl.close() },
}), { headers: { 'content-type': 'text/event-stream' } })

describe('remoteConfig', () => {
  it('is off without a URL, and with one that is not http', () => {
    expect(remoteConfig({}, {})).toBeUndefined()
    expect(remoteConfig({ remote: { url: 'studio:8443' } }, {})).toBeUndefined()
  })
  it('fills in the defaults, trims the trailing slash, and lets the environment win', () => {
    expect(cfg).toMatchObject({ url: 'http://studio.test:8443/v1', key: 'k', speech: 'whisper-large-v3-turbo', embedDims: 1024 })
    const env = remoteConfig({ remote: { url: 'http://a/v1', notes: 'small' } }, { YOGURT_REMOTE_URL: 'https://b/v1', YOGURT_REMOTE_NOTES: 'big' })!
    expect([env.url, env.notes]).toEqual(['https://b/v1', 'big'])
  })
  it('names every model as a remote path, so setup has nothing to download', () => {
    const i = remoteInstalled(cfg)
    expect([i.asr, i.llm, i.embed].every(isRemotePath)).toBe(true)
  })
})

describe('sseText', () => {
  it('reads the words of a delta and nothing else', () => {
    expect(sseText('data: {"choices":[{"delta":{"content":"Hi"}}]}')).toBe('Hi')
    expect(sseText('data: {"choices":[{"delta":{"role":"assistant"}}]}')).toBe('')
    expect(sseText('data: [DONE]')).toBe('')
    expect(sseText(': keep-alive')).toBe('')
  })
  it('throws the error a server sends mid-stream', () => {
    expect(() => sseText('data: {"error":{"message":"model not found"}}')).toThrow('model not found')
  })
})

describe('RemoteEngine', () => {
  it('streams a chat with thinking off, even when a line is split across reads', async () => {
    const f = fakeFetch(() => sse(['data: {"choices":[{"delta":{"content":"Hel"}}]}\n', 'data: {"choices":[{"del', 'ta":{"content":"lo"}}]}\n\ndata: [DONE]\n']))
    const tokens: string[] = []
    const out = await new RemoteEngine(cfg, f.fn).chat({ messages: [{ role: 'user', content: 'hi' }], maxTokens: 50 }, (t) => tokens.push(t))
    expect(out).toBe('Hello')
    expect(tokens).toEqual(['Hel', 'lo'])
    expect(f.calls[0].url).toBe('http://studio.test:8443/v1/chat/completions')
    const body = JSON.parse(String(f.calls[0].init.body))
    expect(body).toMatchObject({ model: cfg.notes, stream: true, max_tokens: 50, chat_template_kwargs: { enable_thinking: false } })
    expect((f.calls[0].init.headers as Record<string, string>).authorization).toBe('Bearer k')
  })
  it('says what the server answered when it refuses', async () => {
    const f = fakeFetch(() => new Response('API key required', { status: 401 }))
    await expect(new RemoteEngine(cfg, f.fn).chat({ messages: [] }, () => {})).rejects.toThrow(/401.*API key required/)
  })
  it('gives the embeddings back in the order of the texts', async () => {
    const f = fakeFetch(() => Response.json({ data: [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }] }))
    expect(await new RemoteEngine(cfg, f.fn).embed('remote:x', ['a', 'b'])).toEqual([[1], [2]])
  })
  it('never loads past the context the server was given', async () => {
    expect((await new RemoteEngine({ ...cfg, contextSize: 8192 }).load('remote:x', 32_768)).contextSize).toBe(8192)
  })
})

describe('remote speech', () => {
  const chunk: Chunk = { track: 'them', startMs: 10_000, samples: new Float32Array(16000 * 2) }
  it('sends a chunk to /audio/transcriptions and reads the answer like whisper-server\'s', async () => {
    const f = fakeFetch(() => Response.json({ language: 'en', segments: [{ start: 0.5, end: 1.5, text: ' Hello there.', avg_logprob: -0.1, no_speech_prob: 0.01 }] }))
    const heard: string[] = []
    const srv = remoteSpeechServer(cfg)
    const tr = createTranscriber({ url: srv.url, remote: srv.remote, fetchFn: f.fn, onLanguage: (_t, lang) => heard.push(lang) })
    expect(await tr(chunk)).toEqual([{ track: 'them', startMs: 10_500, endMs: 11_500, text: 'Hello there.' }])
    expect(f.calls[0].url).toBe('http://studio.test:8443/v1/audio/transcriptions')
    const form = f.calls[0].init.body as FormData
    expect(form.get('model')).toBe('whisper-large-v3-turbo')
    // whisper-server's "auto" is no language at all for an OpenAI server
    expect(form.get('language')).toBeNull()
    expect(heard).toEqual(['english'])
  })
  it('passes a language that was picked', async () => {
    const f = fakeFetch(() => Response.json({ language: 'de', segments: [] }))
    const srv = remoteSpeechServer(cfg)
    await createTranscriber({ url: srv.url, remote: srv.remote, fetchFn: f.fn, language: () => 'de' })(chunk)
    expect((f.calls[0].init.body as FormData).get('language')).toBe('de')
  })
})

describe('SetupController with remote models', () => {
  it('is ready at once, downloads nothing, and tells the notes and embedding listeners', async () => {
    const download = { download: async () => { throw new Error('nothing should download') }, hashFile: async () => '', freeDiskGB: async () => 1000 }
    const c = new SetupController({ getHardware: async () => { throw new Error('no hardware check') }, getCatalog: async () => { throw new Error('no catalog') }, modelsDir: '/nonexistent', download, remote: () => remoteInstalled(cfg) })
    let notes = 0, embed = 0
    c.onNotesModel(() => notes++); c.onEmbedModel(() => embed++)
    await c.start()
    expect(c.state.phase).toBe('ready')
    expect(c.notesPath()).toBe('remote:Qwen3.8-27B-oQ6e-mtp')
    expect([notes, embed]).toEqual([1, 1])
  })
})
