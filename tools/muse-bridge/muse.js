// Only send the current request and return the matching bounded answer.
let active=false;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function run(text){
  const tag=text.match(/Start with BEGIN_([a-f0-9]{8}) /)?.[1];
  if(!tag || active || !location.pathname.startsWith('/thread/')) return null;
  active=true;
  try{
    const url=location.href;
    const inputs=[...document.querySelectorAll('textarea')].filter(x=>x.getClientRects().length && !x.disabled);
    if(inputs.length!==1 || inputs[0].value) return null;
    const input=inputs[0];
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,text);
    input.dispatchEvent(new Event('input',{bubbles:true}));
    await sleep(450);
    if(input.value!==text || location.href!==url) return null;
    const buttons=[...document.querySelectorAll('button')].filter(b=>{
      const label=(b.ariaLabel||b.title||b.innerText||'').trim();
      return !b.disabled && b.getClientRects().length && /^(send|gửi)( (message|tin nhắn))?$/i.test(label);
    });
    if(buttons.length===1) buttons[0].click();
    else input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true,cancelable:true}));
    const until=Date.now()+150000;
    const pattern=new RegExp('(?:^|\\n)\\s*BEGIN_'+tag+'\\s*\\n([\\s\\S]{1,24000}?)\\n\\s*END_'+tag+'(?:\\s|$)');
    while(Date.now()<until && location.href===url){
      await sleep(700);
      const result=document.body.innerText.match(pattern);
      if(result) return result[1].trim();
    }
    return null;
  }finally{active=false}
}
chrome.runtime.onMessage.addListener(({text},sender,reply)=>{
  if(sender.id!==chrome.runtime.id || typeof text!=='string')return;
  run(text).then(reply,()=>reply(null));
  return true;
});