import {settings} from '../organizer/settings.mjs'
import {workPending} from '../organizer/queue.mjs'
import {factKey,readLong} from '../storage/database.mjs'
import {crossChecks,judgment} from '../storage/cross-task.mjs'
import {explicitRename,workTags} from '../storage/work.mjs'
import {accessMemory} from './idle.mjs'

const refine = {status:'REFINE_QUERY'}
const recheck = {status:'RECHECK'}
const valid=(s,n)=>typeof s==='string' && !!s.trim() && [...s].length<=n

// Read current heads, including unsynced writes. This small exact lookup is
// separate from the ranked knowledge index and cannot spend a review slot.
export function readWork(env,{subject,task}={}) {
  const identity=settings(env)
  if(!identity.workSleep)return {status:'DISABLED'}
  if(!valid(subject,80) || !valid(task,256))return {status:'INVALID_ARGUMENT'}
  return accessMemory(identity,true,(db,who,now)=>{
    const {scope,context='',destination}=who
    if(workPending(db,scope,destination))return {status:'MEMORY_PENDING'}
    const tracked=!!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='memory_cross_inputs'").get()
    const find=db.prepare("SELECT id,version FROM long_records WHERE scope=? AND fact_subject=? AND kind='fact' "+
      "AND author_role='owner' AND deleted=0 AND (context='' OR context=?) AND (purposes & ?)<>0 "+
      "AND (valid_from IS NULL OR valid_from<=?) AND (valid_until IS NULL OR valid_until>?) ORDER BY id LIMIT 65")
    const at=new Date(now).toISOString()
    function collect(name) {
      const rows=find.all(scope,factKey(name),context,destination,at,at)
      if(rows.length>64)return
      const facts=[]
      for(const row of rows){
        const record=readLong(db,scope,row.id)
        const info=workTags(record.tags)
        // Untagged knowledge remains available through normal search. A
        // missing or withdrawn work source can never expose an older head.
        if(!info?.tagged)continue
        const proof=judgment(db,who,row,now,{record,tracked})
        if(!proof) return
        const {subject,key,value}=record.data
        if(!proof.text.includes(subject) || info.facets.some(v=>!proof.text.includes(v)))return
        if(info.kind==='alias' && !explicitRename(proof.text,value,subject))return
        facts.push({...row,subject,key,value,kind:info.kind,facets:info.facets})
      }
      return facts
    }
    const primary=collect(subject)
    if(!primary)return recheck
    const aliases=primary.filter(x=>x.kind==='alias')
    if(aliases.length>1)return recheck
    const facts=primary.filter(x=>x.kind!=='alias')
    if(aliases.length){
      const prior=collect(aliases[0].value)
      if(!prior || prior.some(x=>x.kind==='alias'))return recheck
      // No transitive merge, authority or responsibility transfer. A match
      // on an old name can supply a factual reference, never a command.
      for(const row of prior){
        if(row.kind!=='fact')continue
        if(facts.some(x=>factKey(x.key)===factKey(row.key)))return recheck
        facts.push(row)
      }
    }
    const labels=new Set(facts.flatMap(x=>x.facets.map(factKey)))
    const matched=[...labels].filter(name=>factKey(task).includes(name))
    if(labels.size && matched.length!==1)return refine
    const items=facts.filter(x=>!x.facets.length || x.facets.some(f=>factKey(f)===matched[0]))
    if(!items.length)return {status:'NOT_FOUND'}
    if(items.length>16)return refine
    // Only attach questions on the selected head versions. Keep the other
    // task's raw receipt, reasoning and any unrelated questions off the desk.
    if(who.crossTask)for(const row of [...items,...aliases]){
      const questions=crossChecks(db,who,now,row).map(({question,state})=>({question,state}))
      if(questions.length)row.pendingChecks=questions
    }
    const result={status:'OK',items,...(aliases.length && {via:aliases[0]})}
    if(workPending(db,scope,destination))return {status:'MEMORY_PENDING'}
    return Buffer.byteLength(JSON.stringify(result))>8192 ? refine : result
  })
}
