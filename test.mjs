import test from 'node:test'
import assert from 'node:assert/strict'
import {once} from 'node:events'
import {randomBytes} from 'node:crypto'
import {mkdtempSync,readFileSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {meta,buildBalanceRequest,parseBalance} from './plugin.js'

const dir=mkdtempSync(join(tmpdir(),'newapi-workbuddy-test-'))
for(const k of ['USERPROFILE','HOME','STATE_DIR','APPDATA','LOCALAPPDATA','XDG_CONFIG_HOME','XDG_CACHE_HOME']) process.env[k]=dir
test.after(()=>rmSync(dir,{recursive:true,force:true}))
const {plugin,chatModels,formatQuota,channelKey,store,provider}=await import('./provider.mjs')
const {bridge}=await import('./server.mjs')
const {createCheckinManager,beijingDay,checkinGate}=await import('./checkin.mjs')
const model='auto'
const body={model,messages:[{role:'user',content:'hello'}]}
const key=randomBytes(32).toString('hex')
const headers={authorization:'Bearer '+key}
const json=(obj)=>'data: '+JSON.stringify(obj)+'\r\n\r\n'
const frame=(delta,finish_reason=null)=>json({choices:[{index:0,delta,finish_reason}]})
const end=json({usage:{total_tokens:9}})+'data: [DONE]\r\n\r\n'
const answer=frame({reasoning_content:'think'})+frame({content:'你好'},'stop')+end
function stream(s){
  const bytes=Buffer.from(s)
  return new Response(new ReadableStream({start(c){
    for(let i=0;i<bytes.length;i+=2)c.enqueue(bytes.subarray(i,i+2))
    c.close()
  }}),{headers:{'content-type':'text/event-stream'}})
}

async function fixture(t,chat=async()=>stream(answer),extra={},opts){
  const server=bridge({models:async()=>[{id:model}],chat,quota:async()=>({unlimited:true}),...extra},key,opts)
  server.listen(0,'127.0.0.1')
  await once(server,'listening')
  t.after(()=>{server.close();server.closeAllConnections()})
  const url='http://127.0.0.1:'+server.address().port
  return {get:(path,h=headers)=>fetch(url+path,{headers:h}),
    post:(data=body,path='/v1/chat/completions')=>fetch(url+path,{headers,method:'POST',body:JSON.stringify(data)})}
}

test('pinned provider and regional model list without network',async t=>{
  t.mock.method(globalThis,'fetch',async()=>{throw Error('offline')})
  const {hooks,spec}=await plugin()
  assert.equal(hooks.auth.provider,'workbuddy')
  assert.equal(hooks.auth.methods[0].type,'oauth')
  assert.ok(!hooks.auth.methods[0].prompts?.length)
  for(const name of ['usage','loader','refresh']) assert.equal(typeof hooks.auth[name],'function')
  const models=chatModels(await hooks.provider.models(spec,{}))
  assert.ok(models.some(m=>m.id===model && m.owned_by==='workbuddy'))
  assert.ok(models.every(m=>!m.id.includes('tts')))
  assert.equal(globalThis.fetch.mock.callCount(),0)
})
test('v1 plugin metadata, provider icon and conversion routes',()=>{
  assert.equal(meta.key,'mp_workbuddy')
  assert.equal(meta.icon,'WorkBuddy.Color')
  assert.match(readFileSync(new URL('icon.svg',import.meta.url),'utf8'),/<svg/)
  assert.deepEqual(meta.models,[model])
  assert.equal(meta.relay.length,4)
  assert.equal(meta.relay.filter(x=>x.converter).length,2)
  assert.equal(buildBalanceRequest({apiKey:key}).headers.Authorization,headers.authorization)
})
test('quota units, reset time and unavailable counters',()=>{
  const quota=formatQuota({windows:[{name:'Daily',amount:12,limit:40,unit:'credits',resetsAt:'2025-01-01T00:00:00Z'},
    {used:7},{used:null},{used:101}]})
  assert.deepEqual(quota.windows,[{name:'Daily',used:12,limit:40,unit:'credits',resetAt:1735689600},
    {name:'Quota',used:7,limit:100,unit:'%'}])
  assert.deepEqual(parseBalance({},{status:200,body:JSON.stringify(quota)}),quota)
  assert.ok(parseBalance({},{status:500,body:'{}'}).error)
})
test('state isolation, persistent channel key and checkin methods',async()=>{
  assert.equal(channelKey(true),channelKey())
  assert.throws(()=>store({type:'oauth',source:'desktop',access:'fake'}))
  store({type:'oauth',access:'test-only'})
  const api=await provider()
  assert.equal(typeof api.chat,'function')
  assert.equal(typeof api.checkinNow,'function')
  assert.equal(typeof api.checkinStatus,'function')
})
test('protected catalog, quota, checkin and route restrictions',async t=>{
  const checkinState={enabled:true,day:'2026-12-27',accounts:{default:{outcome:'claimed',credit:100}},history:[]}
  const {get,post}=await fixture(t,undefined,{
    checkinStatus:()=>checkinState,
    checkinNow:async()=>({account:'default',outcome:'claimed',credit:100,asked:true})
  })
  assert.equal((await get('/health',{})).status,200)
  assert.equal((await get('/v1/models',{})).status,401)
  assert.equal((await get('/checkin',{})).status,401)
  assert.equal((await get('/quota',{authorization:'Bearer '+'0'.repeat(64)})).status,401)
  assert.deepEqual(await (await get('/quota')).json(),{unlimited:true})
  assert.deepEqual(await (await get('/v1/models')).json(),{object:'list',data:[{id:model}]})
  assert.deepEqual((await (await get('/checkin')).json()).accounts.default,{outcome:'claimed',credit:100})
  assert.deepEqual(await (await post({},'/checkin')).json(),{account:'default',outcome:'claimed',credit:100,asked:true})
  assert.equal((await get('/admin')).status,404)
  assert.equal((await post({...body,n:2})).status,400)
  assert.equal((await post({...body,model:'unknown'})).status,404)
})
test('fragmented UTF-8 and OpenAI usage in both output modes',async t=>{
  const {post}=await fixture(t)
  const result=await (await post()).json()
  assert.equal(result.choices[0].message.content,'你好')
  assert.equal(result.choices[0].message.reasoning_content,'think')
  assert.equal(result.usage.total_tokens,9)
  assert.equal(await (await post({...body,stream:true})).text(),answer)
})
test('fragmented function arguments',async t=>{
  const s=frame({tool_calls:[{index:0,id:'call_1',function:{name:'lookup',arguments:'{"x":'}}]})+
    frame({tool_calls:[{index:0,function:{arguments:'1}'}}]},'tool_calls')+end
  const {post}=await fixture(t,async()=>stream(s))
  const choice=(await (await post()).json()).choices[0]
  assert.equal(choice.finish_reason,'tool_calls')
  assert.equal(choice.message.tool_calls[0].function.arguments,'{"x":1}')
})
test('upstream status without raw error body, incomplete streams',async t=>{
  let count=0
  const {post}=await fixture(t,async()=>count++?stream(frame({content:'partial'})):
    new Response('private upstream error',{status:429,headers:{'retry-after':'7'}}))
  const response=await post()
  assert.equal(response.status,429)
  assert.equal(response.headers.get('retry-after'),'7')
  assert.doesNotMatch(await response.text(),/private/)
  assert.equal((await post()).status,502)
})
test('bounded concurrency, non-blocking metadata and disconnect propagation',async t=>{
  const s1=Promise.withResolvers()
  const s2=Promise.withResolvers()
  const ended=Promise.withResolvers()
  let active=0,calls=0
  const {post,get}=await fixture(t,async(_,signal)=>{
    const n=++calls
    active++
    if(n===1){
      signal.addEventListener('abort',()=>ended.resolve())
      s1.resolve()
      return new Response(new ReadableStream({start(c){c.enqueue(Buffer.from(': start\n\n'))}}),
        {headers:{'content-type':'text/event-stream'}})
    }
    s2.resolve()
    return stream(answer)
  },{},{maxConcurrent:2})
  const first=post({...body,stream:true})
  await s1.promise
  assert.equal((await get('/v1/models')).status,200)
  const second=await post()
  assert.equal(second.status,200)
  await s2.promise
  await (await first).body.cancel()
  await ended.promise
  assert.equal(active,2)
})
test('concurrency limit rejects overflow with 429',async t=>{
  const started=Promise.withResolvers()
  const release=Promise.withResolvers()
  const {post}=await fixture(t,async()=>{
    started.resolve()
    await release.promise
    return stream(answer)
  },{},{maxConcurrent:1})
  const first=post()
  await started.promise
  assert.equal((await post()).status,429)
  release.resolve()
  assert.equal((await first).status,200)
})
test('daily checkin scheduling, provisional recheck, offline backoff and history',async()=>{
  const ckDir=mkdtempSync(join(tmpdir(),'newapi-workbuddy-ck-'))
  try{
    let clock=Date.parse('2026-12-27T01:00:00Z') // 09:00 Beijing
    let calls=0
    const replies=[
      {outcome:'done',message:'early'},
      {outcome:'claimed',credit:100,streak:3},
      {outcome:'done'}
    ]
    const mgr=createCheckinManager({
      id:'workbuddy',
      stateDir:ckDir,
      intervalMs:1800_000,
      at:'08:00',
      recheck:false,
      now:()=>clock
    })
    assert.equal(beijingDay(clock),'2026-12-27')
    assert.equal(checkinGate(clock,'09:30'),Date.parse('2026-12-27T01:30:00Z'))
    const r1=await mgr.runOne('acct1',async()=>replies[calls++])
    assert.equal(r1.outcome,'done')
    assert.equal(r1.again,true) // pre-noon without claim is provisional
    const r1Cached=await mgr.runOne('acct1',async()=>replies[calls++])
    assert.equal(r1Cached.asked,false)
    clock+=1800_000
    const r2=await mgr.runOne('acct1',async()=>replies[calls++])
    assert.equal(r2.outcome,'claimed')
    assert.equal(r2.credit,100)
    // Force does not double-claim on same Beijing day
    const r2Force=await mgr.runOne('acct1',async()=>replies[calls++],{force:true})
    assert.equal(r2Force.asked,false)
    assert.equal(calls,2)
    // Next Beijing day before 08:00 gate waits and keeps previous record
    clock=Date.parse('2026-12-27T17:00:00Z') // 2026-12-28 01:00 Beijing
    const rWait=await mgr.runOne('acct1',async()=>replies[calls++])
    assert.equal(rWait.asked,false)
    assert.equal(rWait.waitingUntil,Date.parse('2026-12-28T00:00:00Z'))
    // After 08:00 Beijing gate, new day runs and moves prior claim into past
    clock=Date.parse('2026-12-28T00:05:00Z') // 2026-12-28 08:05 Beijing
    const r3=await mgr.runOne('acct1',async()=>replies[calls++])
    assert.equal(r3.asked,true)
    assert.equal(r3.outcome,'done')
    assert.equal(r3.past[0].outcome,'claimed')
    assert.equal(mgr.status('acct1').history.length,3)
    // Offline failure backs off exponentially starting at 1 minute
    const rFail=await mgr.runOne('acct2',async()=>{throw Object.assign(new Error('fetch failed'),{code:'ECONNRESET'})})
    assert.equal(rFail.outcome,'failed')
    assert.equal(rFail.offline,true)
    const rHold=await mgr.runOne('acct2',async()=>({outcome:'claimed'}))
    assert.equal(rHold.asked,false)
    clock+=61_000
    const rRetry=await mgr.runOne('acct2',async()=>({outcome:'claimed',credit:25}))
    assert.equal(rRetry.asked,true)
    assert.equal(rRetry.outcome,'claimed')
  }finally{rmSync(ckDir,{recursive:true,force:true})}
})
