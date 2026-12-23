window.addEventListener('message',async e=>{
  if(e.source!==window || e.origin!==location.origin || e.data?.type!=='studio.muse.ask') return;
  const {id,text}=e.data;
  let result;
  try {result=await chrome.runtime.sendMessage({id,text})}catch{}
  window.postMessage({type:'studio.muse.reply',id,text:result},location.origin);
});