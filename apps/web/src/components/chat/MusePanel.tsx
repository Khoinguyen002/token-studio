import {useEffect,useState} from "react";
import {createPortal} from "react-dom";
import {api} from "../../lib/api";

type Job=NonNullable<Awaited<ReturnType<typeof api.museBridge>>["job"]>;
export function MusePanel({sessionId}:{sessionId:string}) {
  const [job,setJob]=useState<Job>();
  const [error,fail]=useState(false);
  useEffect(()=>{
    let closed=false, active=false, pending="";
    async function receive(e:MessageEvent){
      if(closed || !pending || e.origin!==location.origin || e.source!==window ||
        e.data?.type!=="studio.muse.v2.reply" || e.data.id!==pending) return;
      const id=pending;
      pending="";
      try {await api.museBridge(sessionId,{action:"reply",id,value:e.data.text??null})}
      catch {fail(true)}
    }
    async function poll(){
      if(active || closed || pending) return;
      active=true;
      try{
        const {job}=await api.museBridge(sessionId,{action:"next"});
        if(closed || !job) return;
        if(job.kind!=="ask"){setJob(job);return}
        pending=job.id;
        window.postMessage({type:"studio.muse.v2.ask",id:pending,text:job.text},location.origin);
      } catch {if(!closed) fail(true)}
      finally {active=false}
    }
    window.addEventListener("message",receive);
    const timer=setInterval(poll,1000);
    return ()=>{closed=true;clearInterval(timer);window.removeEventListener("message",receive)};
  },[sessionId]);
  async function decide(value:boolean){
    if(!job)return;
    try{await api.museBridge(sessionId,{action:"reply",id:job.id,value});setJob(undefined)}
    catch{fail(true)}
  }
  if(error) return <span role="alert">Lỗi cầu nối Muse. Dừng lượt và tải lại.</span>;
  if(!job)return null;
  return createPortal(<div className="fixed inset-0 z-[999] grid place-items-center bg-black/70 p-4">
    <section role="dialog" aria-modal="true" className="bg-zinc-900 text-white w-full max-w-xl rounded-xl p-4">
      <b>{job.kind==="read"?"Chia sẻ với tài khoản Muse":"Ghi thay đổi vào project"} · {job.path}</b>
      <div className="max-h-[55vh] overflow-auto my-4 text-xs">
        {job.before && <><b>Bản gốc</b><pre className="whitespace-pre-wrap break-all">{job.before}</pre><b>Đề xuất</b></>}
        <pre className="whitespace-pre-wrap break-all">{job.text}</pre>
      </div>
      <button className="rounded bg-zinc-700 p-2" onClick={()=>decide(false)}>Từ chối</button>
      <button className="ml-3 rounded bg-sky-700 p-2" onClick={()=>decide(true)}>{job.kind==="read"?"Gửi nội dung này":"Duyệt ghi file"}</button>
    </section>
  </div>,document.body);
}
