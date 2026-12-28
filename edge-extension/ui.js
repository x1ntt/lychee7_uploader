import {get,put,list,tx,range,size,pattern,api,roots,identify,pauseKey,SessionError} from "./common.js"
const $=id=>document.getElementById(id)
const notice=text=>$("notice").title=$("notice").textContent=text
const pageSize=30
const wake=()=>chrome.runtime.sendMessage("wake")
let ready=false
let cfg=null,page=0,busy=false
// Old jobs have no user ID. Leave them unassigned, even on the same server.
await tx(["meta"],m=>{
  m.get("config").onsuccess=e=>{
    const old=e.target.result
    if(!old) return
    m.put(old.threads??5,"threads")
    m.delete("config")
  }
})
$("threads").value=await get("meta","threads")??5
$("settings").onclick=()=>$("config").hidden=!$("config").hidden
$("open").onclick=async()=>{
  const [tab]=await chrome.tabs.query({active:true,currentWindow:true})
  await chrome.tabs.create({url:chrome.runtime.getURL("index.html"),openerTabId:tab.id})
}

const album=$("album"),choices=$("choices")
let albums=[],selected,highlight=-1
function closeChoices(){
  choices.hidden=true
  album.setAttribute("aria-expanded","false")
  album.removeAttribute("aria-activedescendant")
  album.value=selected?.label||""
}
function choose(item){
  selected=item
  if(item) localStorage.setItem("album:"+cfg.account,item.id)
  closeChoices()
}
function focusChoice(index,scroll=true){
  choices.children[highlight]?.classList.remove("highlight")
  highlight=index
  const row=choices.children[index]
  if(!row) return
  row.classList.add("highlight")
  album.setAttribute("aria-activedescendant",row.id)
  if(scroll) row.scrollIntoView({block:"nearest"})
}
function search(query){
  const chars=[...query.toLowerCase().replace(/\s/g,"")]
  const matches=albums.filter(item=>{
    let pos=-1
    return chars.every(c=>(pos=item.search.indexOf(c,pos+1))>=0)
  })
  choices.replaceChildren(...matches.map((item,i)=>{
    const row=document.createElement("div")
    row.role="option"
    row.id="choice-"+i
    row.textContent=item.label
    row.title=item.id
    row.setAttribute("aria-selected",item===selected)
    row.onmousemove=()=>focusChoice(i,false)
    row.onclick=()=>{choose(item);album.blur()}
    return row
  }))
  choices.hidden=false
  choices.scrollTop=0
  album.setAttribute("aria-expanded","true")
  album.removeAttribute("aria-activedescendant")
  highlight=-1
  if(!matches.length) choices.textContent="没有匹配的相册"
  else if(chars.length) focusChoice(0)
}
choices.onmousedown=e=>e.preventDefault()
album.onfocus=()=>{album.select();search("")}
album.oninput=()=>search(album.value)
album.onblur=closeChoices
album.onkeydown=e=>{
  if(e.isComposing) return
  const n=choices.children.length
  if(e.key==="Escape") album.blur()
  else if(e.key==="Enter") choices.children[highlight]?.click()
  else if(n && ["ArrowDown","ArrowUp"].includes(e.key)){
    e.preventDefault()
    focusChoice(e.key==="ArrowDown"?(highlight+1)%n:(highlight<=0?n:highlight)-1)
  }
}
async function readSite(){
  const source=await chrome.tabs.getCurrent()
  const tabId=source?source.openerTabId:(await chrome.tabs.query({active:true,currentWindow:true}))[0]?.id
  if(tabId==null) return null
  let page
  try{
    const [frame]=await chrome.scripting.executeScript({target:{tabId},func:()=>{
      if(!/^Lychee/i.test(document.querySelector('meta[name="generator"]')?.content||"")) return null
      const base=new URL(document.querySelector("base")?.href||location.origin)
      if(base.origin!==location.origin || !/^https?:$/.test(base.protocol)) return null
      const url=location.origin+base.pathname.replace(/\/+$/,"")
      const prefix="XSRF-TOKEN="
      const cookie=document.cookie.split(";").map(c=>c.trim()).find(c=>c.startsWith(prefix))
      return {url,csrf:cookie?decodeURIComponent(cookie.slice(prefix.length)):"",href:location.href}
    }})
    page=frame.result
  }catch{}
  return page
}

let requestedOrigin,connecting=false
const picker=$("accounts")
const labelFor=s=>s.username+" · "+s.url.replace(/^https?:\/\//,"")
let sessions=[]
function showAccounts(){
  picker.replaceChildren(...sessions.map(s=>new Option(labelFor(s),s.url)))
  if(!cfg) picker.prepend(new Option("请选择账号",""))
  picker.value=cfg?.url||""
  picker.hidden=sessions.length<(cfg?2:1)
  $("account").hidden=!picker.hidden
  picker.title=$("account").title=$("account").textContent=cfg?labelFor(cfg):"未连接"
}
async function display(next,data,href){
  if(cfg?.account!==next.account){page=0;current="queued"}
  cfg=next
  showAccounts()
  albums=[{id:"",label:"/ 根目录 · 单张放入未分类",search:"/ 根目录 未分类"},
    ...data.map(a=>({id:a.id,label:"/"+a.title+" · "+a.id.slice(-5),search:(a.title+" "+a.id).toLowerCase()}))]
  let id=localStorage.getItem("album:"+cfg.account)||""
  if(href){
    const url=new URL(href)
    const path=url.hash.startsWith("#/")?url.hash.slice(2):url.pathname.slice(new URL(cfg.url+"/").pathname.length)
    const match=/^(?:gallery|flow|map|search|frame)\/([^/?#]+)/.exec(path)
    if(match) id=decodeURIComponent(match[1])
  }
  choose(albums.find(a=>a.id===id))
  const reason=await get("meta","reason:"+cfg.account)
  notice(!selected?"相册不可用，请刷新或重新选择":reason||"")
  render()
}
picker.onchange=()=>connect("select",picker.value)
async function connect(mode="refresh",url){
  if(connecting||busy) return
  connecting=true
  picker.disabled=true
  ready=false
  album.disabled=true
  $("grant").hidden=true
  let site
  try{
    const stored=await chrome.storage.session.get(null)
    sessions=Object.entries(stored).filter(([k,v])=>k.startsWith("site:")&&v?.account).map(([,v])=>v)
    const source=mode==="auto"||mode==="sync"
    if(source) site=await readSite()
    if(!site && mode==="sync") throw Error("请在已登录的 Lychee 页面点击同步")
    const previous=sessions.find(s=>s.account===localStorage.lastAccount)||sessions[0]
    const cached=site?stored["site:"+site.url]:mode==="auto"?previous:stored["site:"+(url||cfg?.url)]
    const href=site?.href
    if(!site) site=cached
    if(!site) throw Error("请在已登录的 Lychee 页面打开扩展")
    requestedOrigin=pattern(site.url)
    // activeTab access ends when the source tab closes. Require a lasting grant for uploads.
    const {origins}=await chrome.permissions.getAll()
    if(!origins.includes(requestedOrigin) && !origins.includes(new URL(site.url).protocol+"//*/*")){
      $("grant").hidden=false
      throw Error("请授权此站点，以便关闭弹窗后继续上传")
    }
    const cache=cached&&await get("meta","albums:"+cached.account)
    if(cache && (mode==="auto"||mode==="select")){
      await display(cached,cache,href)
      if(!href){
        localStorage.lastAccount=cached.account
        ready=true
        return
      }
    }
    const next={url:site.url,csrf:site.csrf}
    if(!href) next.account=cached.account
    Object.assign(next,await identify(next))
    let data=mode==="auto" && cached?.account===next.account && selected?cache:null
    if(!data){
      await roots(next)
      data=(await api(next,"Album::getTargetListAlbums")).map(({id,title})=>({id,title}))
      await identify(next)
      await put("meta","albums:"+next.account,data)
    }
    await chrome.storage.session.set({["site:"+next.url]:next})
    sessions=sessions.filter(s=>s.url!==next.url).concat(next)
    localStorage.lastAccount=next.account
    await display(next,data,href)
    ready=true
    await wake()
  }catch(e){
    if(e instanceof SessionError && site){
      sessions=sessions.filter(s=>s.url!==site.url)
      await chrome.storage.session.remove("site:"+site.url)
      if(cfg?.url===site.url){cfg=null;albums=[];choose(null)}
    }
    ready=!!cfg && (!site||site.url!==cfg.url)
    notice(e.message)
  }finally{
    showAccounts()
    picker.disabled=false
    album.disabled=!ready
    connecting=false
    render()
  }
}
$("grant").onclick=async()=>{
  try{
    if(await chrome.permissions.request({origins:[requestedOrigin]})) await connect("sync")
    else notice("未授予站点访问权限")
  }catch(e){notice(e.message)}
}
$("sync").onclick=()=>connect("sync")
$("refresh").onclick=()=>connect()
$("config").onsubmit=async e=>{
  e.preventDefault()
  const threads=$("threads").valueAsNumber
  if(!Number.isSafeInteger(threads)||threads<1) return notice("并发数请输入有效的正整数")
  await put("meta","threads",threads)
  $("config").hidden=true
  notice("并发设置已保存")
}
async function walk(entry,dirs,out){
  if(entry.isFile){
    const file=await new Promise((ok,fail)=>entry.file(ok,fail))
    out.push({file,dirs})
  }else{
    const path=[...dirs,entry.name],reader=entry.createReader()
    let empty=true
    while(true){
      const batch=await new Promise((ok,fail)=>reader.readEntries(ok,fail))
      if(!batch.length) break
      empty=false
      for(const child of batch) await walk(child,path,out)
    }
    if(empty) out.push({dirs:path})
  }
}
async function stage(entries,files){
  if(busy||!cfg||connecting) return notice(busy?"正在缓存，请稍候":"请在 Lychee 页面打开扩展")
  if(!ready || !selected) return notice("请先选择目标相册")
  busy=true
  picker.disabled=true
  const target=selected.id||null
  const label=target?selected.label:"/"
  const jobs=[]
  try{
    notice("正在读取文件，请保持此界面打开…")
    const inputs=files.map(file=>({file,dirs:file.webkitRelativePath.split("/").slice(0,-1)}))
    for(const entry of entries) await walk(entry,[],inputs)
    if(!inputs.length) throw Error("未读取到文件")
    await navigator.locks.request("staging",async()=>{
      await identify(cfg)
      // Remove uncommitted chunks left by a closed picker.
      const orphan=await get("meta","staging")
      if(orphan) await tx(["chunks"],s=>{for(const id of orphan)s.delete(range(id))})
      const ids=inputs.map(()=>crypto.randomUUID())
      await put("meta","staging",ids)
      for(const [i,{file,dirs}] of inputs.entries()){
        const id=ids[i]
        notice("正在缓存 "+(i+1)+" / "+inputs.length+"，请勿关闭")
        if(file) for(let offset=0;offset<file.size;offset+=size){
          const bytes=await file.slice(offset,offset+size).arrayBuffer()
          await put("chunks",[id,offset/size],bytes)
        }
        jobs.push({id,account:cfg.account,server:cfg.url,target,label,dirs,name:file?.name||"",directory:!file,
          bytes:file?.size||0,sent:0,state:"queued",time:Date.now(),index:i})
      }
      await chrome.alarms.create("recover",{periodInMinutes:1})
      await tx(["jobs","meta"],(s,m)=>{
        jobs.forEach(j=>s.put(j,j.id))
        m.delete("staging")
      })
    })
    await wake()
    page=0
    current=await get("meta",pauseKey(cfg))?"queued":"sending"
    notice("已加入 "+jobs.length+" 项，可以关闭界面 · 请保持 Edge 运行")
  }catch(e){notice("添加失败："+e.message)}
  finally{busy=false;picker.disabled=false;render()}
}
for(const [btn,id] of [["files","pick"],["dirs","tree"]]){
  $(btn).onclick=()=>$(id).click()
  $(id).onchange=()=>{stage([],Array.from($(id).files));$(id).value=""}
}
window.ondragover=e=>{e.preventDefault();$("drop").classList.add("over")}
window.ondragleave=()=>$("drop").classList.remove("over")
window.ondrop=e=>{
  e.preventDefault()
  $("drop").classList.remove("over")
  const entries=Array.from(e.dataTransfer.items,item=>item.webkitGetAsEntry()).filter(Boolean)
  stage(entries,entries.length?[]:Array.from(e.dataTransfer.files))
}
$("pause").onclick=async()=>{
  if(!cfg) return
  const owner=cfg
  const paused=await get("meta",pauseKey(owner))
  if(paused){
    try{await identify(owner)}catch(e){return notice(e.message)}
    await put("meta","reason:"+owner.account,"")
    notice("")
  }
  await put("meta",pauseKey(owner),!paused)
  await wake();render()
}
$("retry").onclick=async()=>{
  const owner=cfg?.account
  if(!owner) return
  await tx(["jobs"],s=>{
    s.openCursor().onsuccess=e=>{
      const c=e.target.result
      if(!c)return
      if(c.value.account===owner && c.value.state==="failed") c.update({...c.value,state:"queued",sent:0,error:""})
      c.continue()
    }
  })
  await wake();render()
}
async function removeJobs(owner,entries){
  await tx(["jobs","chunks"],(jobs,chunks)=>{
    for(const {id,state} of entries){
      jobs.get(id).onsuccess=e=>{
        const job=e.target.result
        if(cfg!==owner || job?.account!==owner.account || job.state!==state) return
        jobs.delete(id)
        chunks.delete(range(id))
      }
    }
  })
  render()
  await wake()
}
const actions={queued:"取消等待",sending:"取消上传",failed:"清除失败",skipped:"清除跳过",done:"清除完成"}
$("clear").onclick=async()=>{
  const owner=cfg,state=current
  if(!owner||state==="sending") return
  const entries=(await list()).filter(j=>j.account===owner.account && j.state===state)
  if(owner!==cfg||current!==state||!entries.length) return
  if(["queued","failed"].includes(state) && !confirm(`清除当前账号全部 ${entries.length} 个${names[state]}任务及其本地缓存？之后需重新添加文件。`)) return
  await removeJobs(owner,entries)
}
$("prev").onclick=()=>{page--;$("items").scrollTop=0;render()}
$("next").onclick=()=>{page++;$("items").scrollTop=0;render()}
const names={queued:"等待",sending:"上传中",failed:"失败",skipped:"同名跳过的",done:"已完成"}
let current="queued"
const tabs=Object.entries(names).map(([key,label])=>{
  const button=document.createElement("button")
  button.role="tab"
  button.id="tab-"+key
  button.setAttribute("aria-controls","items")
  button.onclick=()=>{
    current=key
    page=0
    $("items").scrollTop=0
    render()
  }
  $("tabs").append(button)
  return {button,key,label}
})
async function render(){
  const owner=cfg
  const jobs=owner?(await list()).filter(j=>j.account===owner.account):[],n=jobs.length
  const paused=owner && await get("meta",pauseKey(owner))
  if(owner!==cfg) return
  $("pause").disabled=!owner
  $("files").disabled=$("dirs").disabled=!ready
  $("pause").textContent=paused?"继续":"暂停"
  $("count").textContent=n+" 项"
  const counts=Object.fromEntries(Object.keys(names).map(k=>[k,0]))
  for(const j of jobs) counts[j.state]++
  $("retry").disabled=!counts.failed
  $("clear").textContent=actions[current]
  $("clear").disabled=current==="sending"||!counts[current]
  $("clear").title=current==="sending"?"不支持中断正在上传的任务":"仅清除当前账号此状态的所有分页"
  for(const {button,key,label} of tabs){
    button.textContent=label+" "+counts[key]
    button.setAttribute("aria-selected",key===current)
  }
  $("items").setAttribute("aria-labelledby","tab-"+current)
  $("bar").max=n||1
  $("bar").value=counts.done+counts.skipped+counts.failed
  const pages=Math.ceil(counts[current]/pageSize)
  page=Math.max(0,Math.min(page,pages-1))
  $("page").textContent=(page+1)+" / "+pages
  document.querySelector("footer").hidden=pages<=1
  const filtered=jobs.filter(j=>j.state===current).sort((a,b)=>b.time-a.time||a.index-b.index)
  const visible=filtered.slice(page*pageSize,(page+1)*pageSize)
  if(current==="sending"){
    renderUploads(visible)
    return
  }
  const rows=visible.map(j=>{
    const row=document.createElement("div"),path=document.createElement("span"),status=document.createElement("em")
    row.className="item"
    path.className="path"
    path.textContent=[...j.dirs,j.name].join("/")
    path.title=path.textContent+" · "+j.server+" · "+j.label
    status.className=j.state
    status.textContent=names[j.state]+(j.error?" · "+j.error:"")
    status.title=status.textContent
    row.append(path,status)
    if(["failed","queued"].includes(j.state)){
      const remove=document.createElement("button")
      remove.textContent="×";remove.title="移除任务"
      remove.onclick=()=>removeJobs(owner,[j])
      row.append(remove)
    }
    return row
  })
  $("items").replaceChildren(...rows)
}
function easeUpload(row,target,hasSize){
  if(row.progressTarget===target) return
  const start=row.displayedProgress??target
  row.progressTarget=target
  cancelAnimationFrame(row.progressFrame)
  const duration=matchMedia("(prefers-reduced-motion: reduce)").matches?300:900
  const began=performance.now()
  function draw(now){
    if(!row.isConnected) return
    const t=Math.min(1,Math.max(0,(now-began)/duration))
    const value=t===1?target:start+(target-start)*t*t*(3-2*t)
    row.displayedProgress=value
    row.style.setProperty("--progress",value)
    const label=names.sending+(hasSize?" "+Math.floor(value*100)+"%":"")
    if(row.lastElementChild.textContent!==label) row.lastElementChild.textContent=label
    if(t<1) row.progressFrame=requestAnimationFrame(draw)
  }
  draw(start===target?began+duration:began)
}
function renderUploads(jobs){
  // Keep surviving rows mounted so their transitions continue when other jobs finish.
  const items=$("items")
  const ids=new Set(jobs.map(j=>j.id))
  for(const row of [...items.children]){
    if(!ids.has(row.dataset.job)) row.remove()
  }
  jobs.forEach((j,i)=>{
    let row=items.children[i]
    if(row?.dataset.job!==j.id){
      row=document.createElement("div")
      row.className="item upload"
      row.dataset.job=j.id
      const path=document.createElement("span"),status=document.createElement("em")
      path.className="path"
      path.textContent=[...j.dirs,j.name].join("/")
      path.title=path.textContent+" · "+j.server+" · "+j.label
      status.className="sending"
      row.append(path,status)
      items.insertBefore(row,items.children[i]||null)
    }
    const ratio=j.bytes?Math.min(1,Math.max(0,j.sent/j.bytes)):0
    row.classList.toggle("starting",ratio===0)
    easeUpload(row,ratio,j.bytes>0)
  })
}
render()
connect("auto")
setInterval(render,1500)
