const db = new Promise((resolve,reject)=>{
  const req=indexedDB.open("lychee",1)
  req.onupgradeneeded=()=>{
    for(const name of ["jobs","chunks","meta"]) req.result.createObjectStore(name)
  }
  req.onsuccess=()=>resolve(req.result)
  req.onerror=()=>reject(req.error)
})
export async function tx(stores,fn,mode="readwrite"){
  const t=(await db).transaction(stores,mode)
  return new Promise((resolve,reject)=>{
    t.onabort=()=>reject(t.error || Error("写入中断"))
    const result=fn(...stores.map(s=>t.objectStore(s)))
    t.oncomplete=()=>resolve(result?.result)
  })
}
export const get=(store,key)=>tx([store],s=>s.get(key),"readonly")
export const put=(store,key,value)=>tx([store],s=>s.put(value,key))
export const list=()=>tx(["jobs"],s=>s.getAll(),"readonly")
export const range=id=>IDBKeyRange.bound([id,0],[id,Infinity])
export const size=2*1024*1024
export function pattern(url){
  const {protocol,hostname}=new URL(url)
  return protocol+"//"+hostname+"/*"
}
export const accountKey=(url,userId)=>JSON.stringify([url,userId])
export const pauseKey=cfg=>"paused:"+cfg.account
export class SessionError extends Error {}
export async function identify(cfg){
  const user=await api(cfg,"Auth::user")
  if(!Number.isSafeInteger(user.id)) throw new SessionError("请登录 Lychee 后重新打开扩展")
  const account=accountKey(cfg.url,user.id)
  if(cfg.account && cfg.account!==account) throw new SessionError("账号已切换，请刷新相册")
  return {account,username:user.username}
}
export async function api(cfg,path,options={}){
  const {form,json,query}=options
  const url=cfg.url+"/api/v2/"+path+(query?"?"+new URLSearchParams(query):"")
  if(!cfg.csrf) throw new SessionError("请重新打开 Lychee 页面")
  // Recheck the owner before each mutation. Keep the same CSRF token for the batch.
  if(form||json) await identify(cfg)
  const headers={Accept:"application/json","X-Requested-With":"XMLHttpRequest","X-XSRF-TOKEN":cfg.csrf}
  if(!form) headers["Content-Type"]="application/json"
  const r=await fetch(url,{method:form||json?"POST":"GET",headers,redirect:"error",
    credentials:"include",cache:"no-store",signal:AbortSignal.timeout(27000),
    body:form||JSON.stringify(json)})
  if([401,419].includes(r.status)) throw new SessionError("登录已过期，请刷新 Lychee 页面后重试")
  const raw=await r.text()
  let data
  try{data=JSON.parse(raw)}catch{data=raw}
  if(!r.ok) throw Error(path+" HTTP "+r.status+" "+(data?.message||""))
  if(path==="Album" && typeof data==="string" && /^[\w-]{24}$/.test(data)) return data
  if(!data || typeof data!=="object") throw Error(path+" 返回异常，请检查服务器地址")
  return data
}
export async function roots(cfg){
  const d=await api(cfg,"Albums")
  if(!d.rights?.can_upload) throw Error("当前 Lychee 账号没有上传权限")
  return [...new Map([...d.albums,...d.shared_albums,...(d.pinned_albums||[])].map(a=>[a.id,a])).values()]
}
export async function pages(cfg,id,photos=false){
  const out=[]
  for(let page=1;;page++){
    const d=await api(cfg,photos?"Album::photos":"Album::albums",{query:{album_id:id,page}})
    out.push(...(photos?d.photos:d.data))
    if(page>=d.last_page) return out
  }
}
