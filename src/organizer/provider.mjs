import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CLOUD, LOCAL } from '../storage/policy.mjs'

export function providerConfig(env) {
  const style = env.MEMORY_API_STYLE || 'openai'
  const model = env.MEMORY_API_MODEL
  const cloud = env.MEMORY_ALLOW_CLOUD === '1' && env.MEMORY_SCOPE?.trim()
  if ((style === 'claude' || style === 'agy') && cloud)
    return {style,model,destination:CLOUD,scope:cloud}
  if (!['openai','gemini'].includes(style) || !model || !env.MEMORY_API_BASE_URL)
    throw new Error('Configure a local API or explicitly authorize the cloud backend for one scope')
  const base = new URL(env.MEMORY_API_BASE_URL)
  const local = ['127.0.0.1','localhost','[::1]'].includes(base.hostname)
  if (!['https:', 'http:'].includes(base.protocol) || base.search || base.hash || base.username || base.password ||
      (!local && (!cloud || base.protocol !== 'https:'))) throw new Error('Organizer endpoint not authorized')
  if (!base.pathname.endsWith('/')) base.pathname += '/'
  return {style,model,base,key:env.MEMORY_API_KEY,destination:local ? LOCAL : CLOUD}
}

// A fresh restricted subscription client per call. No shell, project, transcript, inherited
// memory settings, MCP servers or builtin tools. Only the fixed contract goes on the command line.
export const cliArguments = (instructions,model) => [
  '--print','--output-format','json','--no-session-persistence','--disable-slash-commands',
  '--tools','','--setting-sources','','--strict-mcp-config','--mcp-config','{"mcpServers":{}}',
  '--settings','{"disableAllHooks":true,"autoMemoryEnabled":false}','--system-prompt',instructions,
  ...(model ? ['--model',model] : []),
]

async function runCli(input,instructions,model,signal) {
  const cwd = mkdtempSync(join(tmpdir(),'agent-memory-proposal-'))
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|PATHEXT|SystemRoot|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP|LANG|CLAUDE_CODE_OAUTH_TOKEN)$/i.test(key)))
  try {
    const output = await new Promise((resolve,reject) => {
      const child = spawn('claude',cliArguments(instructions,model),{
        cwd,env:{...env,CLAUDE_CODE_DISABLE_AUTO_MEMORY:'1'},signal,windowsHide:true,shell:false,stdio:['pipe','pipe','ignore'],
      })
      let text = ''
      child.stdout.setEncoding('utf8').on('data',chunk => { text += chunk })
      child.once('error',reject)
      child.stdin.once('error',reject)
      child.once('close',code => code === 0 ? resolve(text) : reject(new Error('Organizer CLI failed')))
      child.stdin.end(input)
    })
    const answer = JSON.parse(output)
    if (answer.is_error || typeof answer.result !== 'string') throw new Error('Incomplete organizer response')
    return answer.result
  } finally { rmSync(cwd,{recursive:true,force:true}) }
}

export async function propose(batch, provider, signal, metrics, details) {
  const {style,model,base,key} = provider
  const {instructions,scope,context,events,current} = batch
  const system = instructions + '\nTo request missing bodies first, return {"requests":[{"kind":"short","id":"item","version":1}]}. Use kind "short" or "long". Request all required details together. With details supplied return an operations object only.'
  const input = JSON.stringify({scope,context,events,current,details})
  metrics.modelBytes += Buffer.byteLength(system) + Buffer.byteLength(input)
  metrics.calls++
  if (style === 'agy') {
    const key = JSON.stringify([provider.scope,events[0].authorRole])
    const task = details ? 'Details supplied. Return {"operations":[...]} now.' :
      'Return {"operations":[...]} or {"requests":[...]} if existing records need details.'
    return provider.session.turn(key,system + '\n' + task + '\n' + input,signal,metrics)
  }
  if (style === 'claude') {
    metrics.requestBytes += Buffer.byteLength(input)
    return JSON.parse(await runCli(input,system,model,signal))
  }
  const headers = {'content-type':'application/json'}
  let route, body
  if (style === 'gemini') {
    if (key) headers['x-goog-api-key'] = key
    route = 'models/' + encodeURIComponent(model) + ':generateContent'
    body = {systemInstruction:{parts:[{text:system}]},
      contents:[{role:'user',parts:[{text:input}]}],generationConfig:{responseMimeType:'application/json'}}
  } else {
    if (key) headers.authorization = 'Bearer ' + key
    route = 'chat/completions'
    body = {model,messages:[{role:'system',content:system},{role:'user',content:input}],
      response_format:{type:'json_object'}}
  }
  const payload = JSON.stringify(body)
  metrics.requestBytes += Buffer.byteLength(payload)
  const response = await fetch(new URL(route,base),{method:'POST',headers,body:payload,signal,redirect:'error'})
  if (!response.ok) throw new Error('Organizer provider HTTP ' + response.status)
  const result = await response.json()
  const choice = style === 'gemini' ? result.candidates?.[0] : result.choices?.[0]
  const finish = choice?.finishReason ?? choice?.finish_reason
  if (finish && !['STOP','stop'].includes(finish)) throw new Error('Incomplete provider response')
  const text = style === 'gemini'
    ? choice?.content?.parts?.filter(part => !part.thought).map(part => part.text ?? '').join('')
    : choice?.message?.content
  if (typeof text !== 'string') throw new Error('Missing organizer response')
  return JSON.parse(text)
}
