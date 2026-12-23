import {useEffect, useRef, useState} from "react";
import {api} from "../../lib/api";
import {allowedFile, packet, parseReply, screen} from "./museGuard";

type Snapshot = {path:string; hash:string; content:string};
const field = "block w-full p-2 bg-black/30 border border-white/15 rounded-lg text-sm";
const btn = "px-3 py-2 rounded-lg bg-sky-800 hover:bg-sky-700 disabled:opacity-40";

export function MusePanel({sessionId, close}:{sessionId:string; close:()=>void}) {
  const [path, setPath] = useState("");
  const [question, ask] = useState("");
  const [draft, preview] = useState<{text:string; file?:Snapshot}>();
  const [reply, show] = useState<ReturnType<typeof parseReply>>();
  const [error, warn] = useState("");
  const [busy, wait] = useState(false);
  const [deadline] = useState(()=>Date.now()+900000);
  const pending = useRef("");
  const live = useRef(true);
  useEffect(()=>{
    live.current=true;
    const timer=setTimeout(close, Math.max(0,deadline-Date.now()));
    const receive=(event:MessageEvent)=>{
      if(event.source!==window || event.origin!==location.origin || !pending.current ||
        event.data?.type!=="studio.muse.reply" || event.data.id!==pending.current || Date.now()>=deadline) return;
      pending.current="";
      wait(false);
      try { show(parseReply(event.data.text)); }
      catch { warn("Không nhận được phản hồi hợp lệ hoặc có dữ liệu nhạy cảm. Kiểm tra extension và tab Muse."); }
    };
    window.addEventListener("message",receive);
    return ()=>{live.current=false; clearTimeout(timer); window.removeEventListener("message",receive)};
  },[deadline,close]);

  async function prepare(){
    if(Date.now()>=deadline) return close();
    wait(true); warn(""); show(undefined);
    try {
      if(path && !allowedFile(path)) throw Error();
      screen(question);
      const file=path ? await api.readFile(sessionId,path) : undefined;
      if(file && (!file.hash || file.size>24000)) throw Error();
      preview({text:packet(question,file?.content??null),file:file && {path,hash:file.hash,content:file.content}});
    } catch { warn("Đã chặn. Kiểm tra đường dẫn, dung lượng (24 KB), quyền đọc và chuỗi nhạy cảm."); }
    finally {wait(false)}
  }
  function send(){
    if(!draft || busy || Date.now()>=deadline) return;
    if(deadline-Date.now()<125000){ warn("Còn dưới 125 giây. Hãy mở phiên mới."); return; }
    const id=crypto.randomUUID();
    pending.current=id; wait(true); warn(""); show(undefined);
    window.postMessage({type:"studio.muse.ask",id,text:draft.text},location.origin);
    setTimeout(()=>{
      if(live.current && pending.current===id){
        pending.current=""; wait(false); warn("Hết thời gian chờ. Kiểm tra tab Muse trước khi gửi lại.");
      }
    },125000);
  }
  async function apply(){
    if(!draft?.file || !reply?.edit || busy || Date.now()>=deadline) return;
    wait(true);
    try {
      await api.saveFile(sessionId,{path:draft.file.path,expectedHash:draft.file.hash,content:screen(reply.edit)});
      preview(undefined); show(undefined); warn("Đã lưu. Mở lại file để xem thay đổi.");
    } catch {warn("Không lưu được. Đọc lại file và kiểm tra quyền ghi.")}
    finally {wait(false)}
  }
  return <section className="flex-1 min-h-0 overflow-y-auto p-4 space-y-3 text-sm text-zinc-200">
    <div className="flex justify-between"><b>Muse · 15 phút</b><button onClick={close}>Kết thúc</button></div>
    <p className="text-amber-200">Acc share có thể lưu nội dung. Chỉ gửi dữ liệu công khai. Không chuyển lịch sử. Đóng để huỷ quyền áp dụng.</p>
    {!draft ? <>
      <input className={field} disabled={busy} placeholder="File tương đối, ví dụ src/demo.ts (tuỳ chọn)" value={path} onChange={e=>setPath(e.target.value)}/>
      <textarea className={field} disabled={busy} rows={5} placeholder="Câu hỏi hoặc yêu cầu sửa file" value={question} onChange={e=>ask(e.target.value)}/>
      <button className={btn} disabled={busy || !question.trim()} onClick={prepare}>Xem trước</button>
    </> : <>
      <p>Toàn bộ dữ liệu sẽ gửi</p><pre className="whitespace-pre-wrap break-all text-xs">{draft.text}</pre>
      <p>Mở đúng một tab muse.ai với chat mới và cài Muse Bridge trên Chrome.</p>
      <div className="flex gap-2 flex-wrap">
        <button className={btn} disabled={busy} onClick={send}>Chuyển sang tab Muse</button>
        <button className={btn} disabled={busy} onClick={()=>{show(undefined);preview(undefined);warn("")}}>Quay lại</button>
        <button className={btn} disabled={busy} onClick={()=>{warn("Mô phỏng cục bộ, chưa gửi Muse.");show(parseReply("Đã kiểm tra luồng xem trước."))}}>Test offline</button>
      </div>
      {reply?.answer && <pre className="whitespace-pre-wrap break-all">{reply.answer}</pre>}
      {reply?.edit && draft.file && <>
        <b>Gốc · {draft.file.path}</b><pre className="whitespace-pre-wrap break-all">{draft.file.content}</pre>
        <b>Đề xuất thay toàn bộ file</b><pre className="whitespace-pre-wrap break-all">{reply.edit}</pre>
        <button disabled={busy} className={btn} onClick={apply}>Duyệt và ghi {draft.file.path}</button>
      </>}
    </>}
    {busy && <p>{pending.current ? "Mở tab Muse → Điền prompt → gửi → bôi đen phản hồi → Trả vùng chọn (120 giây)." : "Đang xử lý…"}</p>}
    {error && <p role="status">{error}</p>}
  </section>
}
