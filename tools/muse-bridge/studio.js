document.documentElement.dataset.museBridge="0.2";
window.addEventListener('message',async e=>{
  if(e.source!==window || e.origin!==location.origin || e.data?.type!=='studio.muse.v2.ask') return;
  const {id,text}=e.data;
  let result;
  try {result=await chrome.runtime.sendMessage({id,text})}catch{}
  window.postMessage({type:'studio.muse.v2.reply',id,text:result},location.origin);
});