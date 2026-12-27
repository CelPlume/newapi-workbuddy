import {mkdirSync, readFileSync, writeFileSync, renameSync, existsSync} from 'node:fs'
import {resolve, join} from 'node:path'
import {randomBytes} from 'node:crypto'
import {homedir} from 'node:os'
import {createCheckinManager} from './checkin.mjs'

export const id='workbuddy'
export const state=resolve(process.env.STATE_DIR || join(homedir(),'.local','state','newapi-workbuddy'))
const file=join(state,'account.json')
const keyFile=join(state,'channel.key')
const entry=new URL('index.mjs',import.meta.resolve('@magpie-community/opencode-workbuddy-auth'))

export async function plugin(client={}) {
  const { WorkBuddyAuthPlugin: create }=await import(entry)
  const hooks=await create({client})
  if (hooks.auth.provider!==id || hooks.provider.id!==id) throw Error('Wrong provider')
  const cfg={}
  await hooks.config(cfg)
  return {hooks, spec:{...cfg.provider[id],id}}
}

export function store(account) {
  if (account?.type!=='oauth' || !account.access || account.source==='desktop') throw Error('Bad account')
  mkdirSync(state,{recursive:true,mode:0o700})
  const tmp=file+'.'+randomBytes(6).toString('hex')
  writeFileSync(tmp,JSON.stringify({provider:id,account}),{mode:0o600,flag:'wx',flush:true})
  renameSync(tmp,file)
}

export function channelKey(create=false) {
  if (create) {
    mkdirSync(state,{recursive:true,mode:0o700})
    if (!existsSync(keyFile)) writeFileSync(keyFile,randomBytes(32).toString('hex'),{flag:'wx',mode:0o600})
  }
  return readFileSync(keyFile,'utf8').trim()
}

export function formatQuota(usage) {
  if (usage?.balance==='unlimited') return {unlimited:true}
  const windows=[]
  for (const w of usage?.windows ?? []) {
    const abs=Number.isFinite(w.amount) && w.amount>=0 && Number.isFinite(w.limit) && w.limit>0
    if (!abs && !(Number.isFinite(w.used) && w.used>=0 && w.used<=100)) continue
    const resetAt=Math.floor(Date.parse(w.resetsAt)/1000)
    windows.push({name:String(w.name || 'Quota').slice(0,64),
      used:abs?w.amount:w.used,limit:abs?w.limit:100,unit:abs?String(w.unit||'units').slice(0,32):'%',
      ...(resetAt>0?{resetAt}:{})})
    if (windows.length===32) break
  }
  return {windows}
}

export function chatModels(models) {
  return Object.entries(models).filter(([key,m])=>key && key.length<=191 && !/[\s,]/.test(key)
    && m && typeof m==='object' && m.status!=='disabled'
    && (!m.modalities?.output || m.modalities.output.includes('text'))
    && m.capabilities?.output?.text!==false
    && !/anthropic|speech|audio/.test(m.api?.npm ?? m.provider?.npm ?? ''))
    .map(([key,m])=>({id:key,object:'model',name:String(m.name || key),owned_by:id}))
}

export async function provider(){
  const saved=JSON.parse(readFileSync(file,'utf8'))
  if (saved.provider!==id || !saved.account?.access || saved.account.type!=='oauth' || saved.account.source==='desktop') throw Error('Login required')
  let auth=saved.account
  const getAuth=async()=>auth
  const update=next=>{store(next);auth=next}
  const {hooks,spec}=await plugin({auth:{async set({path,body}){
    if(path.id!==id) throw Error('Unexpected provider')
    update({...auth,...body})
  }}})

  // Serialize token renewal and catalog fetches while allowing concurrent chat streams.
  let renewal=null, listing=null, catalog=[], deadline=0
  async function fresh(){
    const due=auth.expires>0 && auth.expires-Date.now()<(hooks.auth.refreshLead??60000)
    const refreshDue=id.startsWith('trae-') && auth.refreshExpiresAt>0 && !auth.refreshEndSettled &&
      auth.refreshExpiresAt-Date.now()<(auth.refreshLead||60000)
    if (!(due||refreshDue) || !hooks.auth.refresh) return
    if (!renewal) {
      renewal=Promise.resolve().then(async()=>{
        const stillDue=auth.expires>0 && auth.expires-Date.now()<(hooks.auth.refreshLead??60000)
        const stillRefreshDue=id.startsWith('trae-') && auth.refreshExpiresAt>0 && !auth.refreshEndSettled &&
          auth.refreshExpiresAt-Date.now()<(auth.refreshLead||60000)
        if (!(stillDue||stillRefreshDue)) return
        const next=await hooks.auth.refresh(auth)
        if(next && Object.keys(next).length) update({...auth,...next})
      }).finally(()=>{renewal=null})
    }
    return renewal
  }

  const checkinMgr=createCheckinManager({id,stateDir:state})
  async function performCheckin(){
    if (typeof hooks.auth.checkin!=='function') {
      return {outcome:'inactive',message:'daily check-in is not available for this region'}
    }
    await fresh()
    return hooks.auth.checkin(getAuth)
  }

  return {
    async models(){
      await fresh()
      if (Date.now()>=deadline) {
        if (!listing) {
          listing=Promise.resolve().then(async()=>{
            const map=await hooks.provider.models(spec,{auth})
            catalog=chatModels(map || {})
            deadline=Date.now()+(catalog.length?180000:0)
            return catalog
          }).finally(()=>{listing=null})
        }
        return listing
      }
      return catalog
    },
    async quota(){
      await fresh()
      return formatQuota(await hooks.auth.usage(getAuth,spec))
    },
    async checkin(){
      return performCheckin()
    },
    async checkinNow(){
      return checkinMgr.runOne('default',performCheckin,{force:true,ignoreGate:true})
    },
    checkinStatus(){
      return checkinMgr.status('default')
    },
    startAutoCheckin(){
      return checkinMgr.start(()=>[{key:'default',fn:performCheckin}])
    },
    async chat(body,signal){
      await fresh()
      const loader=await hooks.auth.loader(getAuth,spec)
      const url=new URL((loader.baseURL || spec.api)+'/chat/completions')
      if(url.protocol!=='https:' || url.username || url.password) throw Error('Invalid provider endpoint')
      // Only pass chat fields. Provider options and credentials are local.
      const allowed=['model','messages','tools','tool_choice','parallel_tool_calls','response_format',
        'temperature','top_p','stop','max_tokens','max_completion_tokens','frequency_penalty','presence_penalty',
        'reasoning_effort','thinking','enable_thinking','seed','logprobs','top_logprobs','logit_bias']
      const request=Object.fromEntries(allowed.filter(k=>Object.hasOwn(body,k)).map(k=>[k,body[k]]))
      return loader.fetch(url.href,{method:'POST',signal,headers:{'content-type':'application/json',accept:'text/event-stream'},
        body:JSON.stringify({...request,stream:true,stream_options:{include_usage:true}})})
    }
  }
}
