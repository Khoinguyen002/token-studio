// One explicit handoff per request. Never scrape chat history, credentials or cookies.
let active=false;
chrome.runtime.onMessage.addListener(({text},sender,reply)=>{
  if(active || sender.id!==chrome.runtime.id || typeof text!=='string') return;
  active=true;
  const bar=document.createElement('div');
  bar.style.cssText='position:fixed;right:12px;top:8px;z-index:2147483647;padding:12px;background:#142337;color:white;border-radius:14px;box-shadow:0 4px 18px #0004;font:14px system-ui';
  const status=document.createElement('div');
  status.textContent='K Studio • Dán vào chat mới, gửi rồi bôi đen câu trả lời';
  bar.append(status);
  function done(value){clearTimeout(timer);bar.remove();active=false;reply(value)}
  const timer=setTimeout(()=>done(null),120000);
  function button(name,fn){
    const b=document.createElement('button');
    b.textContent=name;
    b.style.cssText='color:white;background:#265678;padding:7px;margin:4px;border-radius:7px;cursor:pointer';
    b.onmousedown=e=>e.preventDefault();
    b.onclick=e=>{if(e.isTrusted)fn()};
    bar.append(b);
  }
  button('Điền prompt',()=>{
    const inputs=[...document.querySelectorAll('textarea,[contenteditable="true"]')].filter(x=>x.getClientRects().length);
    if(inputs.length!==1) {status.textContent='Dùng Sao chép rồi dán vào chat mới';return}
    const box=inputs[0];
    if((box.value??box.innerText).trim()) return;
    box.focus();
    document.execCommand('insertText',false,text);
    status.textContent='Kiểm tra và bấm Gửi trên Muse';
  });
  button('Sao chép',async()=>{await navigator.clipboard.writeText(text);status.textContent='Dán vào chat mới và gửi'});
  button('Trả vùng chọn',()=>{
    const result=window.getSelection()?.toString().trim();
    if(result && result.length<=24000) done(result);
    else status.textContent='Chọn nội dung trả lời tối đa 24000 ký tự';
  });
  button('Huỷ',()=>done(null));
  document.body.append(bar);
  return true;
});