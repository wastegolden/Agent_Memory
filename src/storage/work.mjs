import {factKey} from './database.mjs'
import {CommitError} from './proposal.mjs'

const types = new Set(['instruction','state','alias','fact'])
const shortText = s=>typeof s==='string' && !!s.trim() && s===s.trim() && [...s].length<=80

// A name is a one-hop lookup clue. Only accept a direct, positive declaration;
// never infer identity from similar wording, a suggestion or a shared location.
export function explicitRename(text,oldName,newName) {
  const old='《'+oldName+'》', current='《'+newName+'》'
  const claims=new Set(['更名为','正式更名为','已更名为','现更名为'].map(v=>old+v+current))
  for(const v of ['原名','原名为','原称']) claims.add(current+v+old)
  return text.split(/[。；\n]/u).some(sentence=>claims.has(sentence.trim()
    .replace(/^(?:记住|更新登记|新增知识|补充知识|更新知识)[：:]\s*/u,'')))
}

export function workTags(tags) {
  const labels=tags.filter(t=>t.startsWith('work:')).map(t=>t.slice(5))
  const kinds=labels.filter(k=>types.has(k))
  const facets=labels.filter(t=>t.startsWith('for:')).map(t=>t.slice(4))
  if(kinds.length>1 || kinds.length+facets.length!==labels.length || facets.some(v=>!shortText(v))) return null
  return {kind:kinds[0]??'fact',facets,tagged:labels.length>0}
}
const facetKey=tags=>JSON.stringify([...new Set(tags.facets.map(factKey))].sort())

// Keep the existing unique (scope,context,subject,key) identity, including
// for cutoffs, history, future replacement and initiative observations.
export function qualifyField(record) {
  if(record.kind!=='fact')return
  const tags=workTags(record.tags)
  if(!tags?.facets.length)return
  const prefix=facetKey(tags)+' '
  if(!record.data.key.startsWith(prefix))record.data.key=prefix+record.data.key
}

export function checkWork(op,events,previous) {
  const info=workTags(op.tags)
  const before=previous && !previous.deleted && workTags(previous.tags)
  if(!info)throw new CommitError('INVALID_PROPOSAL','tags')
  if(!info.tagged && !before?.tagged)return
  if(before?.tagged && (!info.tagged || before.kind!==info.kind || facetKey(info)!==facetKey(before) || op.context!==previous.context ||
      factKey(op.data.subject??'')!==factKey(previous.data.subject) || factKey(op.data.key??'')!==factKey(previous.data.key)))
    throw new CommitError('VERSION_CONFLICT','tags')
  const source=events[0]
  if(events.length!==1 || source.originKind!=='user_input' || source.authorRole!=='owner' || source.quotes.length)
    throw new CommitError('FORBIDDEN','sourceIds')
  const {subject,value}=op.data
  if(op.kind!=='fact' || !shortText(subject) || !source.text.includes(subject) ||
      typeof value!=='string' || !value.trim() || !source.text.includes(value) ||
      info.facets.some(v=>!source.text.includes(v)) || Buffer.byteLength(source.text)>2048)
    throw new CommitError('INVALID_PROPOSAL','data')
  if(info.kind==='alias' && (!shortText(value) || info.facets.length || factKey(value)===factKey(subject) ||
      !explicitRename(source.text,value,subject)))throw new CommitError('INVALID_PROPOSAL','data.value')
  if(previous?.validFrom && op.validFrom && op.validFrom<previous.validFrom)
    throw new CommitError('STALE_EVIDENCE','validFrom')
}
