import {createServer} from 'node:http'
import {timingSafeEqual,randomUUID} from 'node:crypto'
import {Readable} from 'node:stream'
import {pipeline} from 'node:stream/promises'
import {pathToFileURL} from 'node:url'
import {provider,channelKey} from './provider.mjs'

function fail(status,code){ throw Object.assign(new Error(code),{status,code,local:true}) }
function send(res,status,data){
  res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store'})
  res.end(JSON.stringify(data))
}

async function readBody(req){
  let size=0
  const chunks=[]
  for await(const chunk of req.iterator({destroyOnReturn:false})){
    size+=chunk.length
    if(size>4194304) fail(413,'request_too_large')
    chunks.push(chunk)
  }
  let body
  try{ body=JSON.parse(Buffer.concat(chunks).toString()) }catch{fail(400,'invalid_json')}
  if(typeof body?.model!=='string'||!Array.isArray(body.messages)||!body.messages.length||
     (body.n!==undefined&&body.n!==1)||(body.stream!==undefined&&typeof body.stream!=='boolean'))
    fail(400,'invalid_chat_request')
  return body
}

// All providers can stream. Assemble a single OpenAI choice for synchronous clients.
export async function collect(stream,model){
  const message={role:'assistant',content:''}
  const calls=new Map()
  let usage,finish,done=false,size=0,buf=''
  function event(block){
    const data=block.split(/\r?\n/).filter(s=>s.startsWith('data:')).map(s=>s.slice(5).trimStart()).join('\n')
    if(!data) return
    if(data.trim()==='[DONE]'){done=true;return}
    const frame=JSON.parse(data)
    if(frame.error) fail(502,'upstream_stream_error')
    if(frame.usage) usage=frame.usage
    const choice=frame.choices?.[0]
    if(!choice) return
    const d=choice.delta || {}
    for(const k of ['content','reasoning_content','reasoning','refusal']){
      if(typeof d[k]==='string') message[k]=(message[k]||'')+d[k]
    }
    for(const part of d.tool_calls||[]){
      const index=part.index??0
      if(!Number.isSafeInteger(index)||index<0||index>=128) fail(502,'invalid_tool_call')
      const call=calls.get(index)||{type:'function',function:{name:'',arguments:''}}
      if(part.id) call.id=part.id
      call.function.name+=part.function?.name||''
      call.function.arguments+=part.function?.arguments||''
      calls.set(index,call)
    }
    if(choice.finish_reason) finish=choice.finish_reason
  }
  for await(const chunk of stream.pipeThrough(new TextDecoderStream())){
    size+=chunk.length
    if(size>16777216) fail(502,'response_too_large')
    buf+=chunk
    const blocks=buf.split(/\r?\n\r?\n/)
    buf=blocks.pop()
    for(const block of blocks) event(block)
    if(done) break
  }
  if(buf.trim()&&!done) event(buf)
  if(!finish) fail(502,'incomplete_stream')
  if(calls.size){
    message.tool_calls=[...calls].sort(([a],[b])=>a-b).map(([,call])=>call)
    if(!message.content) message.content=null
  }
  return {id:'chatcmpl-'+randomUUID(),created:Math.floor(Date.now()/1000),object:'chat.completion',model,
    choices:[{index:0,message,finish_reason:finish}],usage}
}

export function bridge(api,key,timeoutOrOpts=300000){
  if(!/^[a-f0-9]{64}$/.test(key)) throw Error('Invalid channel key')
  const opts=typeof timeoutOrOpts==='number'?{timeout:timeoutOrOpts}:(timeoutOrOpts||{})
  const timeout=Number.isFinite(opts.timeout)&&opts.timeout>0?opts.timeout:300000
  const maxConcurrent=Number.isFinite(opts.maxConcurrent)&&opts.maxConcurrent>=1
    ?Math.floor(opts.maxConcurrent)
    :Math.max(1,Number(process.env.MAX_CONCURRENT||4)||4)
  const expected=Buffer.from('Bearer '+key)
  let inFlight=0
  return createServer({requestTimeout:30000,headersTimeout:15000},async(req,res)=>{
    const controller=new AbortController()
    const {signal}=controller
    let acquired=false
    const timer=setTimeout(()=>controller.abort(),timeout)
    res.on('close',()=>{if(!res.writableEnded) controller.abort()})
    try{
      const route=req.method+' '+req.url.split('?')[0]
      if(route==='GET /health') return send(res,200,{ok:true})
      const auth=Buffer.from(req.headers.authorization||'')
      if(auth.length!==expected.length||!timingSafeEqual(auth,expected)) fail(401,'unauthorized')
      if(!['GET /quota','GET /checkin','POST /checkin','GET /v1/models','POST /v1/chat/completions'].includes(route))
        fail(404,'unknown_endpoint')
      if(route==='GET /checkin'){
        if(typeof api.checkinStatus!=='function') fail(404,'checkin_unavailable')
        return send(res,200,await api.checkinStatus())
      }
      if(route==='POST /checkin'){
        if(typeof api.checkinNow!=='function') fail(404,'checkin_unavailable')
        const result=await api.checkinNow()
        return send(res,200,result)
      }
      if(route==='GET /quota') return send(res,200,await api.quota())
      const body=req.method==='POST'?await readBody(req):null
      const data=await api.models()
      signal.throwIfAborted()
      if(!body) return send(res,200,{object:'list',data})
      if(!data.some(m=>m.id===body.model)) fail(404,'model_not_found')
      if(inFlight>=maxConcurrent){res.setHeader('retry-after','2');fail(429,'channel_busy')}
      inFlight++
      acquired=true
      const upstream=await api.chat(body,signal)
      if(!upstream.ok){
        const retry=upstream.headers.get('retry-after')
        if(/^\d{1,6}$/.test(retry)) res.setHeader('retry-after',retry)
        await upstream.body?.cancel()
        fail(upstream.status>=400?upstream.status:502,'provider_rejected_request')
      }
      if(!upstream.headers.get('content-type')?.includes('text/event-stream')){
        await upstream.body?.cancel()
        fail(502,'expected_event_stream')
      }
      if(!body.stream) return send(res,200,await collect(upstream.body,body.model))
      res.writeHead(200,{'content-type':'text/event-stream; charset=utf-8','cache-control':'no-store','x-accel-buffering':'no'})
      await pipeline(Readable.fromWeb(upstream.body),res,{signal})
    }catch(e){
      if(res.headersSent||res.destroyed) return res.destroy()
      const [status,code]=signal.aborted?[504,'timeout']:e?.local?[e.status,e.code]:[502,'provider_unavailable']
      send(res,status,{error:{message:code,type:'bridge_error',code}})
    }finally{clearTimeout(timer);if(acquired) inFlight--}
  })
}

if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  process.umask(0o077)
  try{
    const api=await provider()
    const stopCheckin=api.startAutoCheckin?.()
    const server=bridge(api,channelKey())
    server.listen(Number(process.env.PORT||8787),process.env.HOST||'127.0.0.1')
    const shutdown=()=>{
      stopCheckin?.()
      server.close(()=>process.exit(0))
      setTimeout(()=>process.exit(0),5000).unref?.()
    }
    process.once('SIGTERM',shutdown)
    process.once('SIGINT',shutdown)
  }catch{
    console.error('Cannot load WorkBuddy. Check installation and run npm run login first.')
    process.exitCode=1
  }
}
