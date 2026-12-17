import {invoke} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import {getCurrentWindow} from '@tauri-apps/api/window';
import type {Settings,PlatformInfo} from './settings';
const status=document.querySelector('#status')!;
function show(settings: Settings){
  for(const [name,value] of Object.entries(settings)){
    const el=document.getElementById(name) as HTMLInputElement|HTMLSelectElement|null;
    if(!el)continue;
    if(el instanceof HTMLInputElement&&el.type==='checkbox')el.checked=Boolean(value);else el.value=String(value);
  }
}
let saving=Promise.resolve();
document.querySelectorAll<HTMLInputElement|HTMLSelectElement>('input,select').forEach(el=>el.addEventListener('change',()=>{
  const value=el instanceof HTMLInputElement&&el.type==='checkbox'?el.checked:el instanceof HTMLInputElement?Number(el.value):el.id==='fpsCap'?Number(el.value):el.value;
  saving=saving.then(async()=>{try{await invoke('update_settings',{patch:{[el.id]:value}});status.textContent='已保存';}catch(error){status.textContent=String(error);}});
}));
document.querySelector('#reset')!.addEventListener('click',()=>void invoke('reset_position'));
document.querySelector('#pause')!.addEventListener('click',()=>void invoke('toggle_pause'));
document.querySelector('#quit')!.addEventListener('click',()=>{void invoke('quit').catch(error=>{status.textContent=String(error);});});
document.querySelector('#close')!.addEventListener('click',()=>void getCurrentWindow().close());
try {
  const platform=await invoke<PlatformInfo>('get_platform_info');
  const note=document.querySelector<HTMLElement>('#platform-note')!;
  note.textContent=platform.message;note.hidden=!platform.linux;
  document.querySelector<HTMLElement>('#linux-input-option')!.hidden=!(platform.linux&&platform.globalInput);
  show(await invoke<Settings>('get_settings'));
  await listen<Settings>('takagi-settings',event=>show(event.payload));
} catch(error) { status.textContent=String(error); }
