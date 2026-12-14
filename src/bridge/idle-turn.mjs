import {settings} from '../organizer/settings.mjs'
import {agySession} from '../organizer/agy.mjs'
import {providerConfig} from '../organizer/provider.mjs'
import {reviewer,packet,decode} from '../organizer/cross-review.mjs'
import {tryReserveReview} from './prospective.mjs'
import {pullCrossTask,submitCrossTask} from './cross-task.mjs'
import {syncKnowledge} from './knowledge.mjs'

// A fresh, tool-free curator per batch. Never forward historical transcripts
// or an archive to the host. Only the recipient-filtered comparison is sent.
async function askAgy(env,data,signal,instructions) {
  const provider=providerConfig(env)
  const session=agySession(provider.model)
  try {
    const prompt=instructions+'\n'+JSON.stringify(data)
    const answer=await session.turn('cross-task',prompt,signal,{requestBytes:0})
    return JSON.stringify(answer)
  } finally {
    await session.close()
  }
}

// At most one page and one existing review batch. No recursive follow-ups.
// A trusted local harness can supply an offline answer instead of using agy.
export async function runIdleTurn(env,{signal,shouldYield,onAttempt,ask}){
  const cfg=settings(env)
  if(!cfg.initiative || !cfg.scope) return {status:'DISABLED'}
  const interrupted=()=>signal.aborted || shouldYield()
  if(interrupted()) return {status:'YIELDED'}
  if(env.PA_KNOWLEDGE==='1'){
    const page=syncKnowledge(env,{limit:64})
    if(page.status!=='OK') return {status:page.status}
  }
  if(!cfg.crossTask || (!ask && (env.MEMORY_API_STYLE!=='agy' ||
      env.MEMORY_ALLOW_CLOUD!=='1' || (env.MEMORY_RECIPIENT || 'cloud')!=='cloud'))) return {status:'IDLE'}
  if(interrupted()) return {status:'YIELDED'}
  const batch=pullCrossTask(env)
  if(batch.status!=='OK') return {status:batch.status}
  // No model, reservation or budget charge for a wholly reusable batch.
  // The write transaction repeats the source and foreground checks.
  if(batch.reused && !batch.tasks.length){
    if(interrupted())return {status:'YIELDED'}
    const receipt=submitCrossTask(env,{batchId:batch.batchId,findings:[]})
    return {status:receipt.status,...(receipt.status==='OK' && {reused:batch.reused})}
  }
  const slot=tryReserveReview(env)
  if(slot.status!=='OK') return {status:slot.status}
  let findings
  try {
    if(interrupted()) return {status:'YIELDED'}
    const data=packet(batch)
    onAttempt()
    const instructions=cfg.workSleep ? reviewer+'\n问题中保留对象、适用条件和待核事项，同一问题使用相同表述，不把回单编号写进问题。只复查本批已有材料，不续派新工作。' : reviewer
    const answer=await (ask ? ask(data,instructions,signal) : askAgy(env,data,signal,instructions))
    if(interrupted()) return {status:'YIELDED'}
    findings=decode(batch,answer)
  } finally {
    slot.release()
  }
  // The write bridge rechecks foreground, queue, bindings and all versions
  // in its own short transaction. A lost race leaves the batch unconsumed.
  if(interrupted()) return {status:'YIELDED'}
  const receipt=submitCrossTask(env,{batchId:batch.batchId,findings})
  return {status:receipt.status,...(receipt.status==='OK' && batch.reused && {reused:batch.reused})}
}
