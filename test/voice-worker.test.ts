import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { LocalWorker } from '../src/voice.js'

// A stand-in for "python -u worker.py": same line protocol as the faster-whisper worker
// (ready, load, progress per segment, result), driven by the audio file's name.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wo-worker-'))
const fake = path.join(tmp, 'fake-python')
fs.writeFileSync(
  fake,
  `#!${process.execPath}
const path = require('node:path')
const out = (o) => process.stdout.write(JSON.stringify(o) + '\\n')
// a worker that is slow to die (a busy or swapping server): its exit comes after the next worker started
process.on('SIGTERM', () => setTimeout(() => process.exit(0), 400))
out({ ready: true })
let buf = ''
process.stdin.on('data', (d) => {
  buf += d
  let i
  while ((i = buf.indexOf('\\n')) >= 0) {
    const job = JSON.parse(buf.slice(0, i))
    buf = buf.slice(i + 1)
    if (job.load) { out({ id: job.id, loaded: job.load }); continue }
    const name = path.basename(job.file)
    if (name.startsWith('stuck')) continue
    if (name.startsWith('slow')) {
      // 8 segments, 60 ms apart: 480 ms in all, more than the 200 ms limit, but always alive
      let n = 0
      const t = setInterval(() => {
        out({ id: job.id, progress: ++n })
        if (n === 8) { clearInterval(t); out({ id: job.id, text: 'slow but done', language: 'it', duration: 8 }) }
      }, 60)
      continue
    }
    out({ id: job.id, progress: 1.5 })
    out({ id: job.id, text: 'ciao ' + name, language: 'it', duration: 1.5 })
  }
})
`,
  { mode: 0o755 },
)
// the fake is CommonJS (require); give it its own package scope
fs.writeFileSync(path.join(tmp, 'package.json'), '{"type":"commonjs"}')

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }))

describe('local transcriber worker (issue #5: transcriptions that ended in 504 / "stopped")', () => {
  it('a long transcription that keeps producing segments is not cut by the time limit', async () => {
    const w = new LocalWorker(() => fake)
    try {
      const r = await w.run(path.join(tmp, 'slow.ogg'), 'tiny', null, 200)
      expect(r.text).toBe('slow but done')
    } finally {
      w.stop()
    }
  })

  it('a stuck one still ends with STT_TIMEOUT', async () => {
    const w = new LocalWorker(() => fake)
    try {
      await expect(w.run(path.join(tmp, 'stuck.ogg'), 'tiny', null, 150)).rejects.toMatchObject({ code: 'STT_TIMEOUT', status: 504 })
    } finally {
      w.stop()
    }
  })

  it('the next voice note is not failed by the exit of the worker stopped after a time-out', async () => {
    const w = new LocalWorker(() => fake)
    try {
      await expect(w.run(path.join(tmp, 'stuck.ogg'), 'tiny', null, 100)).rejects.toMatchObject({ code: 'STT_TIMEOUT' })
      // the old worker is still dying (400 ms) while this one (480 ms) runs on a new worker
      const r = await w.run(path.join(tmp, 'slow-next.ogg'), 'tiny', null, 2_000)
      expect(r.text).toBe('slow but done')
      // and after the old worker is gone the new one still works
      await new Promise((res) => setTimeout(res, 500))
      expect((await w.run(path.join(tmp, 'again.ogg'), 'tiny', null, 2_000)).text).toBe('ciao again.ogg')
    } finally {
      w.stop()
    }
  })
})
