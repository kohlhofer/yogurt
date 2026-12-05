# Remote models

Yogurt can use models on another machine instead of downloading and running them on this one. Any server with an OpenAI-compatible API works (oMLX, llama-server, vLLM, LM Studio). Recording, the meeting library and search stay on this computer. Notes, Ask, embeddings and transcription go to the server.

Add a `remote` block to `settings.json` (on a Mac, `~/Library/Application Support/Yogurt/settings.json`) and restart Yogurt:

```json
"remote": {
  "url": "https://studio.example.ts.net:8443/v1",
  "key": "…",
  "notes": "Qwen3.8-27B-oQ6e-mtp",
  "embed": "Qwen3-Embedding-0.6B",
  "speech": "whisper-large-v3-turbo",
  "contextSize": 65536,
  "embedDims": 1024
}
```

Only `url` is required. You can also set the `YOGURT_REMOTE_URL`, `YOGURT_REMOTE_KEY`, `YOGURT_REMOTE_NOTES`, `YOGURT_REMOTE_EMBED` and `YOGURT_REMOTE_SPEECH` environment variables, which override the file.

With a remote server set:

- Setup downloads nothing.
- Parakeet and the local whisper-server are not used. Every chunk goes to the server's `/audio/transcriptions`.
- The notes model is called with thinking turned off (`chat_template_kwargs.enable_thinking: false`).
- Ask uses the plain answer path. The agent mode needs a local Gemma model.
- If you change the embedding model, every meeting is embedded again.

When the server can't be reached during a meeting, the recording carries on. The meeting is then queued to be transcribed from the saved audio after it ends, the same way Yogurt handles a local whisper-server that stopped.
