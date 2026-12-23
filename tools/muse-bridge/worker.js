chrome.runtime.onMessage.addListener(({text}, sender, reply)=>{
  if(sender.origin!=='https://agent.dounus.id.vn' || sender.frameId!==0 ||
     typeof text!=='string' || text.length>120000) return;
  chrome.tabs.query({url:'https://muse.ai/*'}).then(tabs=>{
    if(tabs.length!==1) throw Error();
    return chrome.tabs.sendMessage(tabs[0].id,{text},{frameId:0});
  }).then(reply,()=>reply(null));
  return true;
});