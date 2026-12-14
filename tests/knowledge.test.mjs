import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createKnowledgeIndex, groupKnowledge, searchKnowledge, syncKnowledge, ungroupKnowledge } from '../src/bridge/knowledge.mjs'
import { listWakeCues, settleWakeCue } from '../src/bridge/prospective.mjs'
import { enqueue, pullBatch, publishActivity } from '../src/organizer/queue.mjs'
import { replayOnce } from '../src/organizer/replay.mjs'
import { settings } from '../src/organizer/settings.mjs'
import { MemorySearch } from '../src/retrieval/index.mjs'
import { CommitService } from '../src/storage/commit.mjs'
import { openDatabase } from '../src/storage/database.mjs'
import { prospectiveRead } from '../src/storage/initiative.mjs'
import { LOCAL, CLOUD } from '../src/storage/policy.mjs'
import { onExit, sandbox } from './helpers/host-process.mjs'

function experiment(t) {
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  return createKnowledgeIndex(db)
}
const row=(i,overrides={})=>({id:'memo'+i,version:1,sourceId:'source'+i,subject:'图书馆',key:'通行',
  text:'扫描借阅卡。',condition:'日间',observedAt:new Date(1700000000000+i).toISOString(),...overrides})
const ref=({id,version})=>({id,version})

test('SQLite drives candidate fetches by rowid even without ANALYZE',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const plans=[], semantic=[]
  createKnowledgeIndex({
    exec:sql=>db.exec(sql),
    prepare(sql) {
      if (sql.includes('knowledge_docs') && sql.includes('json_each'))
        plans.push(...db.prepare('EXPLAIN QUERY PLAN '+sql).all().map(r=>r.detail))
      if (sql.includes('UNION ALL') && sql.includes('knowledge_unmasked'))
        semantic.push(...db.prepare('EXPLAIN QUERY PLAN '+sql).all().map(r=>r.detail))
      return db.prepare(sql)
    }
  })
  assert.ok(plans.some(plan=>/USING INTEGER PRIMARY KEY \(rowid=\?\)/.test(plan)),plans.join('\n'))
  assert.equal(semantic.filter(plan=>plan.includes('SEARCH knowledge_postings')).length,2)
  assert.ok(semantic.some(plan=>plan.includes('knowledge_unmasked')))
  assert.ok(!semantic.some(plan=>plan.includes('TEMP B-TREE') || plan.includes('SCAN knowledge_postings')))
})

test('an existing exact index upgrades without losing postings and keeps confirmations across instances',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const old=createKnowledgeIndex(db)
  const rows=[row(1),row(2,{text:'刷卡入馆。'})]
  old.upsert(rows)
  const before=old.query('图书馆',{mode:'diverse'})
  db.exec(`DROP TABLE knowledge_aliases; DROP TABLE knowledge_alias_labels;
    DROP INDEX knowledge_free; DROP INDEX knowledge_bound; DROP INDEX knowledge_unmasked;
    ALTER TABLE knowledge_members DROP COLUMN family;
    ALTER TABLE knowledge_postings DROP COLUMN masked`)
  const upgraded=createKnowledgeIndex(db)
  assert.deepEqual(upgraded.query('图书馆',{mode:'semantic'}),before)
  assert.equal(upgraded.group([rows.map(ref)]).grouped,1)
  const reopened=createKnowledgeIndex(db)
  assert.equal(reopened.query('图书馆',{mode:'semantic'}).cards[0].memberCount,2)
  assert.deepEqual(reopened.query('图书馆',{mode:'diverse'}),before)
})

test('the indexed modes reach beyond 48 recent documents under the same budgets',t=>{
  const index=experiment(t)
  index.upsert([row(0,{subject:'天台花园',text:'雨天关闭。'})])
  index.upsert(Array.from({length:49},(_,i)=>row(i+1)))
  const budget={maxCandidates:8,maxTerms:4,maxCards:2,maxBytes:500}
  for (const mode of ['recent','indexed','compact','diverse']) {
    const {stats,cards}=index.query('天台花园 雨天',{...budget,mode})
    assert.equal(cards.length,mode==='recent'?0:1)
    if (cards.length) assert.equal(cards[0].refs[0].id,'memo0')
    assert.ok(stats.candidates<=8 && stats.postings<=8 && stats.terms<=4 && stats.cards<=2)
    assert.equal(stats.bytes,Buffer.byteLength(JSON.stringify(cards)))
    assert.ok(stats.bytes<=500)
  }
})

test('different conditions, contradictions and exceptions survive an overflow of repeated sources',t=>{
  const index=experiment(t)
  const examples=[row(0,{text:'暂停通行。'}),row(1,{exception:true}),row(2,{condition:'夜间'}),
    ...Array.from({length:8},(_,i)=>row(i+3,{sourceId:'paper'+(i%7)}))]
  assert.equal(index.upsert(examples).indexed,11)
  const query=(mode,options={})=>index.query('图书馆',{mode,maxCandidates:4,...options})
  const indexed=query('indexed'), compact=query('compact'), diverse=query('diverse')
  assert.equal(indexed.cards.length,4)
  assert.equal(compact.cards.length,1)
  assert.equal(compact.cards[0].sourceCount,4)
  assert.equal(diverse.stats.candidates,4)
  assert.deepEqual(diverse.cards.map(c=>[c.text,c.condition,c.exception,c.sourceCount]),[
    ['扫描借阅卡。','日间',false,7],['扫描借阅卡。','夜间',false,1],
    ['扫描借阅卡。','日间',true,1],['暂停通行。','日间',false,1]])
  assert.equal(new Set(diverse.cards[0].refs.map(r=>r.sourceId)).size,3)
  assert.equal(query('compact',{maxCandidates:20}).cards[0].sourceCount,7)
  assert.equal(query('diverse',{maxBytes:2}).stats.bytes,2)
  const exact=Buffer.byteLength(JSON.stringify(diverse.cards.map(c=>({...c,refs:c.refs.slice(0,1)}))))
  const small=query('diverse',{maxBytes:exact})
  assert.equal(small.stats.bytes,exact)
  assert.equal(small.cards.length,4)
  assert.ok(small.cards.every(c=>c.refs.length===1))
  assert.throws(()=>query('indexed',{maxBytes:1}),RangeError)
  assert.throws(()=>query('compact',{maxCandidates:257}),RangeError)
})

test('group representatives, sources and postings follow versions, removals, failed transactions and expiry',t=>{
  const index=experiment(t)
  const rows=[row(1),row(3),row(2,{sourceId:'source3'}),row(4,{sourceId:null})]
  const query=()=>index.query('图书馆',{mode:'diverse'}).cards
  index.upsert(rows)
  assert.equal(index.upsert(rows).unchanged,4)
  assert.equal(query()[0].sourceCount,2)
  assert.equal(index.remove('memo4',1).result,'removed')
  assert.equal(index.remove('memo4',1).result,'unchanged')
  assert.equal(index.upsert([row(4)]).stale,1)
  assert.equal(index.upsert([row(1,{text:'不同'})]).stale,1)
  assert.equal(query()[0].refs[0].id,'memo3')
  index.remove('memo3',1)
  assert.equal(query()[0].refs[0].id,'memo2')
  assert.equal(query()[0].sourceCount,2)
  const replacement=row(2,{version:2,text:'借用钥匙。'})
  assert.throws(()=>index.upsert([replacement,row(5,{text:''})]),TypeError)
  assert.equal(query().length,1)
  assert.equal(query()[0].sourceCount,2)
  assert.equal(index.upsert([replacement]).indexed,1)
  assert.equal(index.remove('memo2',1).result,'stale')
  assert.deepEqual(query().map(c=>c.sourceCount),[1,1])
  index.upsert([row(6,{validUntil:'2000-01-01'}),row(7,{validFrom:'3000-01-01'})])
  assert.equal(query().length,2)
  index.remove('memo1',1)
  assert.deepEqual(index.query('扫描',{mode:'diverse'}).cards,[])
  assert.equal(query().length,1)
})

test('semantic sets occupy one candidate, recall any wording and keep other modes and contrary originals intact',t=>{
  const index=experiment(t)
  const copies=['刷卡入馆','出示借阅卡','凭读者证进入','凭证入馆','出示读者证'].map((text,i)=>
    row(i+1,{text,sourceId:'s'+(i%4),groups:['not-trusted']}))
  const contrary=row(0,{text:'读者证不能用于通行。'})
  index.upsert([contrary,...copies])
  const query=(mode='semantic',text='图书馆',options={})=>index.query(text,{mode,maxCandidates:2,...options})
  const baseline=()=>['recent','indexed','compact','diverse'].map(mode=>query(mode))
  const before=baseline()
  assert.deepEqual(query(),query('diverse'))
  assert.deepEqual(index.group([copies.map(ref)]),{status:'OK',grouped:1,unchanged:0})
  assert.deepEqual(index.group([copies.map(ref).reverse()]),{status:'OK',grouped:0,unchanged:1})
  assert.deepEqual(baseline(),before)
  const {cards,stats}=query()
  assert.equal(stats.candidates,2)
  assert.equal(stats.bytes,Buffer.byteLength(JSON.stringify(cards)))
  assert.equal(cards[0].text,copies.at(-1).text)
  assert.equal(cards[0].memberCount,5)
  assert.equal(cards[0].sourceCount,4)
  assert.equal(new Set(cards[0].refs.map(r=>r.sourceId)).size,3)
  assert.equal(cards[1].text,contrary.text)
  assert.equal(query('semantic','刷卡').cards[0].memberCount,5)
  assert.equal(query('semantic','通行',{maxBytes:2}).cards.length,0)
})

test('semantic confirmation is atomic, bounded, versioned and never transitive',t=>{
  const index=experiment(t)
  const source=[row(0),row(1,{text:'刷卡进馆。'}),row(2,{text:'持卡过闸。'}),row(3,{text:'出示证件。'})]
  const mismatches=[{subject:'其他'},{key:'借还'},{kind:'belief'},{exception:true},{condition:'休息日'},
    {validUntil:'3000-02-01'},{validFrom:'2005-01-01'}].map((fields,i)=>row(5+i,fields))
  const expired=row(20,{validUntil:'2000-01-01'})
  index.upsert([...source,...mismatches,expired])
  const [a,b,c,d]=source.map(ref)
  for (const item of mismatches) assert.equal(index.group([[a,b],[c,ref(item)]]).status,'INVALID_ARGUMENT')
  const first=()=>index.query('图书馆',{mode:'semantic',maxCards:16}).cards
  for (const bad of [null,{},[[a]],[[a,a]],[[a,b],[b,c]],[[a,{...b,text:'自行批准'}]],
    [Array(65).fill(a)],Array(33).fill([a,b])]) assert.equal(index.group(bad).status,'INVALID_ARGUMENT')
  for (const bad of [ref(expired),{...d,version:2},{...d,sourceId:'forged'}])
    assert.equal(index.group([[a,b],[c,bad]]).status,'STALE')
  assert.equal(first().some(card=>card.memberCount),false)
  assert.equal(index.group([[a,b],[c,d]]).grouped,2)
  assert.equal(index.group([[a,c]]).status,'INVALID_ARGUMENT')
  assert.equal(index.group([[a,b,c]]).status,'INVALID_ARGUMENT')
  assert.equal(first().filter(card=>card.memberCount===2).length,2)
  const replacement=row(1,{version:2,text:'无需借阅卡。'})
  assert.throws(()=>index.upsert([replacement,row(21,{text:''})]),TypeError)
  assert.equal(first().filter(card=>card.memberCount===2).length,2)
  assert.equal(index.upsert([replacement]).indexed,1)
  assert.equal(index.group([[a,b]]).status,'STALE')
  assert.equal(first().filter(card=>card.memberCount===2).length,1)
  assert.ok(first().find(card=>card.text===replacement.text && card.refs[0].version===2))
  index.remove(c.id,c.version)
  assert.equal(index.group([[c,d]]).status,'STALE')
  assert.equal(first().some(card=>card.memberCount),false)
  assert.ok(first().some(card=>card.text===source[3].text))
})

test('a fresh exact copy cannot inherit a confirmed equivalence or inflate its independent sources',t=>{
  const index=experiment(t)
  const a=row(0), b=row(1), c=row(2,{sourceId:b.sourceId,text:'借阅卡过闸。'})
  index.upsert([a,b,c])
  const query=()=>index.query('图书馆',{mode:'semantic'}).cards
  assert.equal(index.group([[ref(b),ref(c)]]).grouped,1)
  assert.deepEqual(query().map(r=>[r.memberCount,r.sourceCount]),[[2,1],[undefined,1]])
  assert.equal(query()[0].refs.length,1)
  assert.equal(index.query('图书馆',{mode:'diverse'}).cards[1].sourceCount,2)
  index.upsert([row(3)])
  assert.deepEqual(query().map(r=>[r.memberCount,r.sourceCount]),[[undefined,2],[2,1]])
  index.remove('memo3',1)
  assert.equal(query()[1].refs[0].id,a.id)
  index.remove(b.id,b.version)
  assert.ok(query().every(card=>card.memberCount===undefined))
  assert.equal(query().length,2)
})

test('a caller can retract a bad equivalence without rewriting facts, partial changes or collateral splits',t=>{
  const index=experiment(t)
  const records=Array.from({length:5},(_,i)=>row(i,{text:'表述'+i}))
  const [a,b,c,d,e]=records.map(ref)
  index.upsert(records)
  const original=()=>index.query('图书馆',{mode:'indexed'})
  const read=()=>index.query('图书馆',{mode:'semantic'}).cards
  const before=original()
  index.group([[a,b,c],[d,e]])
  assert.equal(index.ungroup([[d,e],[a,b]]).status,'INVALID_ARGUMENT')
  assert.equal(index.ungroup([[d,e],[a,b,{...c,version:2}]]).status,'STALE')
  assert.equal(read().length,2)
  assert.deepEqual(index.ungroup([[c,a,b]]),{status:'OK',ungrouped:1,unchanged:0})
  assert.deepEqual(index.ungroup([[a,b,c]]),{status:'OK',ungrouped:0,unchanged:1})
  assert.equal(read().length,4)
  assert.equal(read().find(card=>card.memberCount).memberCount,2)
  assert.deepEqual(original(),before)
  assert.equal(index.group([[a,b]]).grouped,1)
  assert.equal(read().length,3)
})

test('correcting an older item leaves a pairwise confirmed subset and a separately discoverable conflict',t=>{
  for (const count of [1,10]) {
    const index=experiment(t)
    const originals=Array.from({length:10},(_,i)=>row(i,{text:'原始说法'+i,sourceId:'s'+i%count}))
    const group=[originals.map(ref)]
    index.upsert(originals)
    assert.equal(index.group(group).grouped,1)
    const read=()=>index.query('图书馆',{mode:'semantic',maxCards:6}).cards
    const card=read()[0]
    assert.deepEqual([card.memberCount,card.sourceCount,card.refs.length],[10,count,Math.min(count,3)])
    const changed={...originals[1],version:2,text:'原规定已经取消。'}
    index.upsert([changed])
    assert.equal(index.group(group).status,'STALE')
    const [kept,conflict]=read()
    assert.equal(read().length,2)
    assert.equal(kept.memberCount,9)
    assert.equal(kept.sourceCount,Math.min(9,count))
    assert.equal(conflict.text,changed.text)
    assert.equal(conflict.refs[0].observedAt,originals[1].observedAt)
    assert.equal(conflict.refs[0].version,2)
    assert.equal(index.group([originals.filter((_,i)=>i!==1).map(ref)]).unchanged,1)
    index.remove(originals[9].id,1)
    assert.equal(read()[0].memberCount,8)
    assert.equal(read()[0].text,originals[8].text)
    assert.equal(read()[0].sourceCount,Math.min(count,8))
    assert.ok(read()[0].refs.every(r=>r.id!==originals[9].id))
    index.upsert(originals.slice(6,9).map(r=>({...r,version:2,text:r.text+'已更正'})))
    assert.equal(read().find(r=>r.memberCount).memberCount,5)
    assert.equal(read().length,5)
    assert.equal(index.query('原始说法9',{mode:'semantic'}).cards.some(c=>c.text===originals[9].text),false)
  }
})

const scope='work'
const fact=(id,value,expectedVersion=0)=>({type:'long.put',kind:'fact',id,title:'登记时间',expectedVersion,
  tags:[id],data:{subject:id,key:'登记时间',value}})

function live(t,options={}) {
  const {env}=sandbox(t)
  Object.assign(env,{MEMORY_SCOPE:scope,PA_INITIATIVE:'1',PA_BELIEFS:'1',PA_KNOWLEDGE:'1'},options)
  const identity={...settings(env),sessionId:'root',authorRole:'owner'}
  const db=openDatabase(identity.databaseFile)
  onExit(t,()=>db.close())
  db.exec("INSERT INTO session_roles(conversationId,role,scope) VALUES ('root','owner','work')")
  let sequence=0
  function write(text,op,source={}) {
    const eventId=enqueue(db,{scope,sourceSessionId:'root',sourceId:'item'+(++sequence),authorRole:'owner',
      originKind:'user_input',text,purposes:LOCAL|CLOUD,...source})
    const batch=pullBatch(db,{scope,consumerId:'organizer',destination:identity.destination})
    const proposal={scope,batchId:batch.batchId,proposalId:'p'+sequence,
      operations:[op].flat().map(item=>({...item,sourceIds:[eventId]}))}
    const result=new CommitService(db,identity).commit(proposal,'organizer')
    assert.equal(result.status,'COMMITTED',JSON.stringify(result))
    return eventId
  }
  return {env,identity,db,write}
}

test('live seeding is paged, isolated and checks corrections, deletion and source permissions before resync',t=>{
  const {db,env,write}=live(t)
  const before='前厅早班八点登记。'
  write(before,fact('a',before))
  const next='后厅下午三点登记。'
  const source=write(next,fact('b',next),{purposes:LOCAL})
  const disabled={...env,PA_KNOWLEDGE:'0'}
  assert.equal(syncKnowledge(disabled).status,'DISABLED')
  assert.equal(searchKnowledge(env,'登记').status,'NOT_INDEXED')
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name LIKE 'knowledge_%'").get(),undefined)
  const first=syncKnowledge(env,{limit:1})
  assert.deepEqual(first,{status:'OK',processed:1,indexed:1,removed:0,more:true})
  assert.equal(searchKnowledge(env,'登记').cards[0].text,before)
  assert.equal(JSON.stringify(db.prepare('SELECT * FROM knowledge_docs').all()).includes('前厅'),false)
  const correction='更正，前厅早班十点登记。'
  write(correction,fact('a',correction,1))
  assert.deepEqual(searchKnowledge(env,'登记').cards,[])
  assert.equal(syncKnowledge(env,{limit:1}).more,true)
  assert.equal(syncKnowledge(env,{limit:1}).more,false)
  assert.equal(syncKnowledge(env).processed,0)
  const cards=searchKnowledge(env,'登记').cards
  assert.deepEqual(new Set(cards.map(c=>c.text)),new Set([correction,next]))
  assert.equal(cards.find(c=>c.text===correction).refs[0].version,2)
  for (const opts of [{MEMORY_CONTEXT:'other'},{MEMORY_SCOPE:'other'},{MEMORY_RECIPIENT:'cloud'}])
    assert.equal(searchKnowledge({...env,...opts},'登记').status,'NOT_INDEXED')
  const cloud={...env,MEMORY_RECIPIENT:'cloud'}
  assert.equal(syncKnowledge(cloud).indexed,1)
  assert.equal(searchKnowledge(cloud,'登记').cards[0].text,correction)
  write('请忘记前厅登记时间。',{type:'long.remove',id:'a',expectedVersion:2})
  assert.deepEqual(searchKnowledge(cloud,'登记').cards,[])
  assert.equal(syncKnowledge(env).removed,1)
  db.prepare('UPDATE memory_queue SET purposes=0 WHERE id=?').run(source)
  assert.deepEqual(searchKnowledge(env,'登记').cards,[])
  assert.equal(syncKnowledge(env,{refresh:true}).removed,1)
})

test('foreground blocks background indexing, pending requests also block search',t=>{
  const {identity,env,write}=live(t)
  write('八点登记',fact('day','八点登记'))
  assert.equal(syncKnowledge(env).indexed,1)
  publishActivity(identity.databaseFile,scope,'root',true,600000,false)
  assert.equal(syncKnowledge(env).status,'BUSY')
  assert.equal(searchKnowledge(env,'登记').cards.length,1)
  publishActivity(identity.databaseFile,scope,'root',true,600000,true)
  assert.equal(searchKnowledge(env,'登记').status,'MEMORY_PENDING')
  assert.equal(syncKnowledge(env).status,'MEMORY_PENDING')
})

test('only explicitly classified facts merge, retaining original keys, constraints and live source checks',t=>{
  const {db,write,env}=live(t,{MEMORY_CONTEXT:'馆内',PA_CROSS_TASK:'1'})
  const text='须在闭馆前交还雨伞。'
  const add=(key,tags=['knowledge:group:借伞'],extra={},original=key+'：'+text)=>{
    const op={...fact(key,text),tags,data:{subject:'服务台',key,value:text},...extra}
    return write(original,op)
  }
  add('receipt1')
  const second=add('receipt2')
  add('receipt3',['knowledge:group:借伞','knowledge:exception'])
  add('receipt4',[],{context:'馆内'})
  add('receipt5',[],{context:'馆内'})
  add('receipt6',undefined,{context:'馆内'})
  add('receipt7',undefined,{},'仅在周末'+text)
  add('receipt8',undefined,{validUntil:'2000-01-01'})
  add('receipt9',undefined,{context:'馆外'})
  add('receipt10',undefined,{},'没有提到借伞要求。')
  assert.equal(syncKnowledge(env).indexed,7)
  const query=mode=>searchKnowledge(env,'服务台',{mode,maxCards:12}).cards
  const original=query('indexed')
  assert.equal(original.length,7)
  assert.equal(original.find(r=>r.key==='receipt2').text,'receipt2：'+text)
  for (const mode of ['compact','diverse']) {
    const cards=query(mode)
    assert.equal(cards.length,6)
    const group=cards.find(r=>r.sourceCount===2)
    assert.equal(group.key,'借伞')
    assert.equal(group.text,text)
    assert.deepEqual(group.refs.map(r=>r.key),['receipt2','receipt1'])
    assert.equal(cards.find(r=>r.exception).refs[0].key,'receipt3')
    assert.ok(cards.find(r=>r.key==='receipt4'))
    assert.ok(cards.find(r=>r.key==='receipt5'))
    assert.ok(cards.some(r=>r.text.startsWith('仅在周末')))
    assert.equal(cards.find(r=>r.key==='借伞' && r.condition==='馆内').refs[0].key,'receipt6')
  }
  const limited=searchKnowledge(env,'服务台',{mode:'diverse',maxCandidates:1})
  assert.equal(limited.stats.candidates,1)
  assert.equal(limited.cards[0].sourceCount,1)
  db.prepare('UPDATE memory_queue SET purposes=0 WHERE id=?').run(second)
  for (const mode of ['compact','diverse']) {
    const cards=query(mode)
    assert.ok(cards.every(c=>c.sourceCount===1))
    assert.ok(cards.flatMap(c=>c.refs).every(r=>r.key!=='receipt2'))
    assert.ok(cards.flatMap(c=>c.refs).some(r=>r.key==='receipt1'))
  }
})

test('live semantic views revalidate every original, respect budgets and lose an approval on correction',t=>{
  const {db,env,identity,write}=live(t)
  const cloud={...env,MEMORY_RECIPIENT:'cloud'}
  const op=(id,value,expectedVersion=0)=>({...fact(id,value,expectedVersion),tags:['knowledge:group:领用凭据'],
    data:{subject:'前台',key:id,value}})
  const a='凭取件码领取。', b='出示领取码后交付。', c='请提供领取编号。'
  const first=write(a,op('a',a))
  write(b,op('b',b))
  const last=write(c,op('c',c),{purposes:LOCAL})
  const refs=['a','b','c'].map(id=>({id,version:1}))
  const query=(options={},target=env)=>searchKnowledge(target,'前台',{mode:'semantic',...options})
  assert.equal(groupKnowledge({...env,PA_KNOWLEDGE:'0'},[refs]).status,'DISABLED')
  assert.equal(groupKnowledge(env,[refs]).status,'NOT_INDEXED')
  assert.equal(syncKnowledge(env).indexed,3)
  assert.equal(syncKnowledge(cloud).indexed,2)
  assert.equal(groupKnowledge(cloud,[refs]).status,'STALE')
  assert.equal(groupKnowledge(env,[refs]).grouped,1)
  const [whole]=query().cards
  assert.deepEqual([whole.text,whole.memberCount,whole.sourceCount],[c,3,3])
  assert.deepEqual(whole.refs.map(r=>r.key),['c','b','a'])
  assert.equal(groupKnowledge(env,[whole.refs]).unchanged,1)
  assert.equal(ungroupKnowledge(env,[refs]).ungrouped,1)
  assert.equal(query().cards.length,3)
  assert.equal(groupKnowledge(env,[refs]).grouped,1)
  assert.equal(query({},cloud).cards.length,2)
  assert.equal(query({maxCandidates:1}).stats.candidates,1)
  assert.equal(query({maxCandidates:1}).cards[0].memberCount,undefined)
  assert.equal(searchKnowledge(env,'取件',{mode:'semantic'}).cards[0].text,c)
  const tight=searchKnowledge(env,'取件',{mode:'semantic',maxCandidates:1})
  assert.equal(tight.stats.candidates,1)
  assert.deepEqual(tight.cards.map(r=>r.text),[a])
  const snapshot=JSON.stringify(db.prepare('SELECT * FROM knowledge_aliases').all())
  assert.ok(!snapshot.includes('领取') && !snapshot.includes('前台'))
  // A revoked member must not lend its words, citation or source count to the rest.
  db.prepare('UPDATE memory_queue SET purposes=0 WHERE id=?').run(first)
  assert.equal(groupKnowledge(env,[refs]).status,'STALE')
  assert.equal(query().cards.length,1)
  assert.equal(query().cards[0].sourceCount,2)
  assert.equal(query().cards[0].memberCount,2)
  assert.deepEqual(query().cards[0].refs.map(r=>r.id),['c','b'])
  assert.deepEqual(searchKnowledge(env,'取件',{mode:'semantic'}).cards,[])
  assert.deepEqual(searchKnowledge(env,'取件',{mode:'semantic',maxCandidates:1}).cards,[])
  db.prepare('UPDATE memory_queue SET purposes=0 WHERE id=?').run(last)
  assert.deepEqual(query().cards.map(r=>r.text),[b])
  assert.equal(syncKnowledge(env,{refresh:true}).removed,2)
  assert.equal(db.prepare('SELECT count(*) AS n FROM knowledge_aliases').get().n,0)
  db.prepare('UPDATE memory_queue SET purposes=? WHERE id=?').run(LOCAL,first)
  assert.equal(syncKnowledge(env,{refresh:true}).indexed,1)
  assert.equal(query().cards.length,2)
  assert.equal(groupKnowledge(env,[refs.slice(0,2)]).grouped,1)
  const changed='领取编号不能用于交付。'
  write(changed,op('b',changed,1))
  assert.equal(groupKnowledge(env,[refs.slice(0,2)]).status,'STALE')
  assert.deepEqual(query().cards.map(r=>r.text),[a])
  assert.equal(syncKnowledge(env).indexed,1)
  assert.deepEqual(new Set(query().cards.map(r=>r.text)),new Set([a,changed]))
  assert.equal(groupKnowledge(env,[refs.slice(0,2)]).status,'STALE')
  publishActivity(identity.databaseFile,scope,'root',true,600000,false)
  assert.equal(groupKnowledge(env,[]).status,'BUSY')
  publishActivity(identity.databaseFile,scope,'root',true,600000,true)
  assert.equal(groupKnowledge(env,[]).status,'MEMORY_PENDING')
  assert.equal(query().status,'MEMORY_PENDING')
})

test('live classification still disallows other keys, contexts, exceptions, validity ranges and counts one raw source once',t=>{
  const {env,write}=live(t,{MEMORY_CONTEXT:'上午'})
  const text='图书馆可凭卡进入。'
  const classified=(id,fields={})=>({...fact(id,text),tags:['knowledge:group:通行'],
    data:{subject:'图书馆',key:id,value:text},...fields})
  write(text,[classified('x'),classified('y')])
  const others=[{tags:[]},{context:'上午'},{tags:['knowledge:group:通行','knowledge:exception']},
    {validUntil:'3000-01-01'},{tags:['knowledge:group:其他']}]
  for (const [i,fields] of others.entries()) write(text,classified('z'+i,fields))
  assert.equal(syncKnowledge(env).indexed,7)
  const x={id:'x',version:1}, y={id:'y',version:1}
  for (const i of others.keys())
    assert.equal(groupKnowledge(env,[[x,{id:'z'+i,version:1}]]).status,'INVALID_ARGUMENT')
  assert.equal(groupKnowledge(env,[[x,y]]).grouped,1)
  const rows=searchKnowledge(env,'图书馆',{mode:'semantic',maxCards:12}).cards
  const group=rows.find(r=>r.memberCount===2)
  assert.equal(group.sourceCount,1)
  assert.equal(group.refs.length,1)
  assert.equal(rows.length,6)
})

function establish({db,env,identity,write},id,claim,outcome='done') {
  const procedure={type:'long.put',id,expectedVersion:0,kind:'procedure',title:'预约',
    tags:[id],data:{conditions:[],steps:['核对号码'],parameters:[]}}
  write('预约先核对号码。',procedure)
  assert.equal(syncKnowledge(env).indexed,0)
  const search=new MemorySearch(db,identity)
  const {handle}=search.search({text:id},identity).results[0]
  let seq=0
  function report(status) {
    const runId=id+'-'+(++seq)
    search.read({handle,runId},identity)
    assert.equal(search.reportOutcome(db,{handle,runId,status},identity).status,'OK')
  }
  function settle(decision) {
    replayOnce(db,identity,{mode:'sleep'})
    const [{cueId}]=listWakeCues(env)
    const {runs}=prospectiveRead(db,identity,cueId)
    const belief={claim,applicability:'下午',verdict:'consistent',supports:[runs.at(-1).reportId],refutes:[],
      ...(decision==='wait' && {question:'下一次核对号码是否还能预约？'})}
    assert.equal(settleWakeCue(env,cueId,decision,belief,'root').beliefSaved,true)
    return belief
  }
  report('failed')
  report('ok')
  const belief=settle(outcome)
  assert.equal(syncKnowledge(env).indexed,1)
  return {belief,report,settle}
}

test('a new judgment on the very same procedure version cannot inherit the previous approval',t=>{
  const f=live(t)
  const first=establish(f,'deskone','核对号码后可以正常预约。','wait')
  establish(f,'desktwo','号码核对通过时可完成预约。')
  const read=()=>searchKnowledge(f.env,'预约',{mode:'semantic'}).cards
  const refs=read().map(r=>r.refs[0])
  assert.equal(refs.length,2)
  assert.equal(groupKnowledge(f.env,[refs.map(ref)]).status,'STALE')
  assert.equal(groupKnowledge(f.env,[refs]).grouped,1)
  assert.equal(read()[0].memberCount,2)
  first.report('ok')
  first.settle('done')
  assert.deepEqual(read().map(c=>c.refs[0].id),['desktwo'])
  assert.equal(syncKnowledge(f.env).indexed,1)
  assert.equal(groupKnowledge(f.env,[refs]).status,'STALE')
  assert.equal(read().length,2)
  assert.ok(read().every(c=>c.refs[0].version===1 && !c.memberCount))
})

test('new unbound belief on an indexed version is searchable as a judgment with no writes or new wake',t=>{
  const f=live(t)
  const {db,env}=f
  const {belief}=establish(f,'booking','核对号码后可以正常预约。')
  const counts=()=>db.prepare(`SELECT (SELECT count(*) FROM memory_usage) AS uses,
    (SELECT count(*) FROM procedure_outcomes) AS reports,(SELECT count(*) FROM memory_beliefs) AS beliefs,
    (SELECT count(*) FROM memory_queue) AS events,(SELECT count(*) FROM memory_replay) AS replay`).get()
  const before=counts()
  const [card]=searchKnowledge(env,'预约',{mode:'compact'}).cards
  assert.equal(card.kind,'belief')
  assert.equal(card.text,belief.claim)
  assert.equal(card.condition,belief.applicability)
  assert.equal(card.refs[0].beliefId,1)
  assert.deepEqual(counts(),before)
  assert.deepEqual(listWakeCues(env),[])
  const off={...env,PA_BELIEFS:'0'}
  assert.equal(syncKnowledge(off).indexed,0)
  assert.deepEqual(searchKnowledge(off,'预约').cards,[])
  db.exec("UPDATE session_roles SET no_capture=1 WHERE conversationId='root'")
  assert.deepEqual(searchKnowledge(env,'预约').cards,[])
})
