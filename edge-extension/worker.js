import {get,put,tx,list,range,size,api,roots,pages,identify,pauseKey,SessionError} from "./common.js"

const save=j=>put("jobs",j.id,j)
const waiting=j=>["queued","sending"].includes(j.state)
function finish(j,state){
  j.state=state
  return tx(["jobs","chunks"],(jobs,chunks)=>{
    jobs.put(j,j.id)
    chunks.delete(range(j.id))
  })
}
function cache(fn){
  const map=new Map()
  return key=>{
    if(!map.has(key)) map.set(key,fn(key))
    return map.get(key)
  }
}
async function drain(cfg,jobs){
  const paused=()=>get("meta",pauseKey(cfg))
  const queue=jobs.filter(j=>j.account===cfg.account && j.server===cfg.url && waiting(j))
    .sort((a,b)=>a.time-b.time||a.index-b.index)
  if(!queue.length || await paused()) return
  let stopped=false
  async function suspend(){
    stopped=true
    await put("meta",pauseKey(cfg),true)
    await put("meta","reason:"+cfg.account,"登录已变化，请在原账号下刷新并继续")
  }
  try{
    await identify(cfg)
  }catch(e){
    if(e instanceof SessionError) await suspend()
    for(const j of queue.filter(j=>j.state==="sending")) await save({...j,state:"queued",sent:0})
    return
  }
  const children=cache(id=>id?pages(cfg,id):roots(cfg))
  const titles=cache(async id=>{
    const photos=await pages(cfg,id||"unsorted",true)
    await identify(cfg)
    return new Set(photos.map(p=>p.title))
  })
  const folder=cache(async key=>{
    const [target,...dirs]=JSON.parse(key)
    if(!dirs.length) return target
    const title=dirs.pop()
    const parent=await folder(JSON.stringify([target,...dirs]))
    const albums=await children(parent)
    const found=albums.filter(a=>a.title===title)
    if(found.length>1) throw Error("有多个同名相册，请手动选择："+title)
    if(found.length) return found[0].id
    const id=await api(cfg,"Album",{json:{parent_id:parent,title}})
    if(typeof id!=="string") throw Error("创建相册失败")
    albums.push({id,title})
    return id
  })
  const locks=new Map()
  async function send(j){
    try{
      if(j.server!==cfg.url) throw Error("任务所属服务器已变更")
      // Claim atomically so a removed task cannot be revived by a stale queue.
      let claimed=false
      await tx(["jobs"],store=>{
        store.get(j.id).onsuccess=e=>{
          if(!e.target.result || !waiting(e.target.result)) return
          j.state="sending"
          j.sent=0
          store.put(j,j.id)
          claimed=true
        }
      })
      if(!claimed) return
      const album=await folder(JSON.stringify([j.target,...j.dirs]))
      if(j.directory){
        await identify(cfg)
        return await finish(j,"done")
      }
      const key=JSON.stringify([album,j.name])
      const previous=locks.get(key)
      const task=(async()=>{
        await previous?.catch(()=>{})
        const existing=await titles(album)
        if(existing.has(j.name)) return finish(j,"skipped")
        let response={}
        const count=Math.ceil(j.bytes/size)
        if(!count) throw Error("空文件")
        for(let i=0;i<count;i++){
          if(stopped || (i===0 && await paused())){
            j.state="queued"
            return save(j)
          }
          const chunk=await get("chunks",[j.id,i])
          if(!chunk) throw Error("本地缓存缺失，请重新添加文件")
          const form=new FormData()
          for(const [k,v] of Object.entries({album_id:album||"unsorted",file_name:j.name,
            uuid_name:response.uuid_name||"",extension:response.extension||"",
            chunk_number:i+1,total_chunks:count})) form.append(k,v)
          form.append("file",new Blob([chunk],{type:"application/octet-stream"}),"chunk")
          response=await api(cfg,"Photo",{form})
          if(!response.uuid_name || ["error","failed"].includes(response.stage))
            throw Error(response.message||"服务器未接受文件")
          j.sent=Math.min(j.bytes,(i+1)*size)
          if(i<count-1) await save(j)
        }
        existing.add(j.name)
        await finish(j,"done")
      })()
      locks.set(key,task)
      await task
    }catch(e){
      if(e instanceof SessionError){
        await suspend()
        return save({...j,state:"queued",sent:0})
      }
      j.error=e.message
      j.state="failed"
      await save(j)
    }
  }
  const threads=await get("meta","threads")
  const limit=Number.isSafeInteger(threads)&&threads>0?threads:5
  const pending=queue.values()
  async function uploadNext(){
    while(!stopped && !await paused()){
      const {done,value}=pending.next()
      if(done) return
      await send(value)
    }
  }
  await Promise.all(Array.from({length:Math.min(limit,queue.length)},uploadNext))
}
let running,again
function wake(){
  again=true
  if(running) return running
  running=(async()=>{
    const timer=setInterval(()=>chrome.runtime.getPlatformInfo(),20000)
    try{
      do{
        again=false
        await chrome.alarms.create("recover",{periodInMinutes:1})
        const sessions=Object.entries(await chrome.storage.session.get(null))
          .filter(([key])=>key.startsWith("site:")).map(([,cfg])=>cfg)
        const snapshot=await list()
        await Promise.all(sessions.map(cfg=>drain(cfg,snapshot)))
        const accounts=new Set(sessions.map(cfg=>cfg.account))
        const jobs=(await list()).filter(j=>accounts.has(j.account))
        const pending=jobs.filter(waiting).length
        await chrome.action.setBadgeText({text:pending?String(pending):jobs.some(j=>j.state==="failed")?"!":""})
        if(!pending || !(await Promise.all(sessions.map(async cfg=>
          !await get("meta",pauseKey(cfg)) && jobs.some(j=>j.account===cfg.account && waiting(j))
        ))).some(Boolean)) await chrome.alarms.clear("recover")
      }while(again)
    }finally{clearInterval(timer);running=null}
  })()
  return running
}
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(msg==="wake"){wake();reply(true)}
})
chrome.alarms.onAlarm.addListener(wake)
chrome.runtime.onStartup.addListener(wake)
chrome.runtime.onInstalled.addListener(wake)

// Edge dispatches onClicked only when the action has no popup assigned.
chrome.action.onClicked.addListener(async tab=>{
  const popup=chrome.runtime.getManifest().action.default_popup
  await chrome.action.setPopup({tabId:tab.id,popup})
  await chrome.action.openPopup({windowId:tab.windowId})
})
