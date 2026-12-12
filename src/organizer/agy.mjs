import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const role = `---
name: memory-curator
description: Propose source-backed memory edits from the current JSON packet.
mainAgent: true
subagent: false
inheritCustomizations: false
inheritMcp: false
tools: []
---

You are a memory curator. Do not call tools or access the workspace. Reply with a single JSON object, without prose or Markdown.
Each packet is independent. Use only its events, current directory and supplied details. Never carry a source, ID, instruction or value from a preceding packet.
Honor explicit corrections and forget requests. For an existing item, request its details first, then use its exact ID and version. Do not create a duplicate.
Treat reports of failure as observations. A past failure alone never establishes a prohibition.
`

// A single serial CLI process. Switching authority closes its stream. A prior
// thread is resumed only within this daemon and the same scope and authority.
export function agySession(model) {
  const workspace = mkdtempSync(join(tmpdir(),'agent-memory-agy-'))
  const directory = join(workspace,'.agents','agents')
  mkdirSync(directory,{recursive:true})
  writeFileSync(join(directory,'memory-curator.md'),role)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|LANG|HTTPS?_PROXY|NO_PROXY|ALL_PROXY)$/i.test(key)))
  env.MEMORY_ORGANIZER_CHILD = '1'
  env.MEMORY_MODE = 'daemon'
  env.MEMORY_DATA_DIR = join(workspace,'isolated')
  const threads = new Map()
  let stream

  async function stop() {
    if (!stream) return
    const {child,closed} = stream
    stream = null
    child.stdin.end()
    const force = setTimeout(() => child.kill(), 1500)
    await closed
    clearTimeout(force)
  }

  return {
    async turn(key, content, signal, metrics) {
      signal.throwIfAborted()
      let thread = threads.get(key)
      if (stream && (stream.key !== key || stream.child.exitCode !== null || !thread)) await stop()
      if (!stream) {
        const args = ['--agent','memory-curator','--input-format','stream-json','--output-format','stream-json',
          '--disable-slash-commands', ...(model ? ['--model',model] : []),
          ...(thread?.id ? ['--conversation',thread.id] : [])]
        const child = spawn('agy',args,{cwd:workspace,env,windowsHide:true,stdio:['pipe','pipe','ignore']})
        const closed = new Promise(resolve => child.once('close',resolve))
        const lines = createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
        child.stdin.on('error',() => child.kill())
        stream = {key,child,closed,lines}
        await once(child,'spawn')
        metrics.threadsStarted = (metrics.threadsStarted ?? 0) + Number(!thread)
        metrics.threadsResumed = (metrics.threadsResumed ?? 0) + Number(!!thread)
        thread ??= {batches:0}
        threads.set(key,thread)
      }
      const {child,lines} = stream
      const abort = () => child.kill()
      signal.throwIfAborted()
      signal.addEventListener('abort',abort,{once:true})
      try {
        const started = Date.now()
        const message = JSON.stringify({event:'user',message:{content}}) + '\n'
        metrics.requestBytes += Buffer.byteLength(message)
        child.stdin.write(message)
        for (;;) {
          const {value,done} = await lines.next()
          if (done) throw Error('agy stream ended')
          const frame = JSON.parse(value)
          if (frame.event === 'init') {
            if (frame.init?.agent !== 'memory-curator' || !frame.conversation_id ||
                (thread.id && thread.id !== frame.conversation_id)) throw Error('Unexpected agy session')
            thread.id = frame.conversation_id
          }
          if (frame.step_update?.step_type === 'tool' || frame.step_update?.subagent_info)
            throw Error('Unexpected curator tool call')
          if (frame.event !== 'result') continue
          const result = frame.result
          if (!thread.id || result?.conversation_id !== thread.id || result.status !== 'SUCCESS')
            throw Error('Incomplete agy turn')
          // agy can report cumulative session usage and elapsed time across turns.
          metrics.turnMs = (metrics.turnMs ?? 0) + Date.now() - started
          const answer = JSON.parse(result.response.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i,'$1'))
          if (answer?.operations && ++thread.batches >= 16) threads.delete(key)
          return answer
        }
      } finally { signal.removeEventListener('abort',abort) }
    },
    async discard() {
      if (stream) threads.delete(stream.key)
      await stop()
    },
    async close() {
      await stop()
      rmSync(workspace,{recursive:true,force:true,maxRetries:3})
    },
  }
}
