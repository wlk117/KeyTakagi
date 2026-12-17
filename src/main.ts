import './pet.css';
import {invoke} from '@tauri-apps/api/core';
import {listen} from '@tauri-apps/api/event';
import {getCurrentWindow} from '@tauri-apps/api/window';
import {KuroCatEngine} from './catEngine';
import {catAudio} from './audio';
import {DEFAULT_TAIL_KEY_IDS} from './tailKeyTypes';
import type {Settings, InputEvent,PlatformInfo} from './settings';
import base from './takagi-sailor-smile.png';
import hiss from './takagi-sailor-hiss.png';
import happy from './takagi-sailor-happy.png';

const canvas=document.querySelector<HTMLCanvasElement>('#pet-canvas')!;
const engine=new KuroCatEngine(canvas);
engine.setPlazaSprite2D({takagiHands:true,showKuroKeyboard:true,breathAmp:.012,
  layers:{base:{assetId:'takagi',url:base},hiss:{assetId:'takagi-hiss',url:hiss},happy:{assetId:'takagi-happy',url:happy}}});
engine.setMouseVisible(true);
const native=Boolean((window as unknown as {__TAURI_INTERNALS__?: unknown}).__TAURI_INTERNALS__);
let paused=false,dragging=false,ignoreCursor=false;
let pointer: {x:number;y:number;dragged:boolean}|null=null;
let pointerOnPet=false;

function applySettings(next: Settings): void {
  engine.showKeyBubbles=next.showKeyBubbles;
  engine.setKeyboardConfig(next.keyboardLayout,next.keyboardOrientation,next.whiteKeyboard);
  engine.setTailKeyConfig(next.tailKeyMode,next.tailKeyIds);
  engine.setFpsCap(next.fpsCap);
  catAudio.setEnabled(next.soundEnabled);
  catAudio.setTypingSoundEnabled(next.typingSoundEnabled);
  catAudio.setIdlePurrEnabled(next.idlePurrEnabled);
  catAudio.setMasterVolume(next.soundVolume);
  canvas.style.opacity=String(next.opacity);
}
function handleInput(event: InputEvent): void {
  if(event.kind==='mouseUp'&&event.button==='left'){dragging=false;engine.setDragging(false);}
  if(paused)return;
  switch(event.kind){
    case 'keyDown':engine.onKeyDown(event.vk,event.repeat);if(!event.repeat)catAudio.playKeyDown(event.vk);break;
    case 'keyUp':engine.onKeyUp(event.vk);catAudio.playKeyUp(event.vk);break;
    case 'mouseMove':engine.onGlobalMouseMove(event.nx,event.ny);break;
    case 'mouseDown':if(!pointerOnPet){engine.onMouseDown(event.button);catAudio.playMouseDown(event.button);}break;
    case 'mouseUp':engine.onMouseUp(event.button);catAudio.playMouseUp(event.button);break;
    case 'mouseWheel':engine.onMouseWheel(event.delta);break;
    case 'privacyTyping':engine.onPrivacyTyping();break;
  }
}
canvas.addEventListener('contextmenu',event=>{event.preventDefault();if(native)void invoke('show_context_menu');});
canvas.addEventListener('pointerdown',event=>{
  if(event.button!==0)return;
  pointer={x:event.clientX,y:event.clientY,dragged:false};canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener('pointermove',event=>{
  if(!pointer||dragging||!native)return;
  if(Math.hypot(event.clientX-pointer.x,event.clientY-pointer.y)>6){pointer.dragged=true;dragging=true;engine.setDragging(true);void getCurrentWindow().startDragging();}
});
canvas.addEventListener('pointerup',event=>{
  if(pointer&&!pointer.dragged&&!paused){
    const key=engine.hitTestKeyAtClientPoint(event.clientX,event.clientY);
    if(key){const vk=key.vkCodes[0];engine.onKeyDown(vk,false,true);setTimeout(()=>engine.onKeyUp(vk),90);}
    else engine.applyRemoteTap('head');
  }
  pointer=null;dragging=false;engine.setDragging(false);
});
canvas.addEventListener('lostpointercapture',()=>{pointer=null;});
window.addEventListener('resize',()=>engine.resize());
if(native){
  const platform=await invoke<PlatformInfo>('get_platform_info');
  if(platform.linux&&!platform.globalInput){
    // Wayland has no portable permission-free global hook. Keep local interactions usable.
    window.addEventListener('keydown',e=>handleInput({kind:'keyDown',vk:e.keyCode,repeat:e.repeat}));
    window.addEventListener('keyup',e=>handleInput({kind:'keyUp',vk:e.keyCode}));
    canvas.addEventListener('pointermove',e=>engine.onWindowCursor(e.offsetX/canvas.clientWidth,e.offsetY/canvas.clientHeight,true));
    canvas.addEventListener('pointerenter',()=>{pointerOnPet=true;});
    canvas.addEventListener('pointerleave',()=>{pointerOnPet=false;});
  }
  await listen<string>('takagi-input-error',event=>{console.error(event.payload);void invoke('open_menu');});
  applySettings(await invoke<Settings>('get_settings'));
  await listen<Settings>('takagi-settings',event=>applySettings(event.payload));
  await listen<InputEvent>('kuro-input',event=>handleInput(event.payload));
  await listen<boolean>('kuro-privacy',event=>engine.setPrivacyMode(event.payload));
  await listen<boolean>('takagi-paused',event=>{
    paused=event.payload;
    for(let vk=0;vk<512;vk++)engine.onKeyUp(vk);
    if(paused){engine.stop();catAudio.setPurrIntensity(0);}else engine.start();
  });
  await listen<{x:number;y:number}>('takagi-cursor',event=>{
    const {x,y}=event.payload,rect=canvas.getBoundingClientRect();
    const inside=x>=0&&y>=0&&x<rect.width&&y<rect.height;
    let opaque=false;
    if(inside)opaque=canvas.getContext('2d')!.getImageData(Math.floor(x*canvas.width/rect.width),Math.floor(y*canvas.height/rect.height),1,1).data[3]>15;
    pointerOnPet=opaque;
    const zone=inside?engine.hitTestCatZoneAtClientPoint(x,y):null;
    engine.onWindowCursor(x/rect.width,y/rect.height,opaque&&zone!==null);
    const ignore=!opaque&&!dragging&&!pointer;
    if(ignore!==ignoreCursor){ignoreCursor=ignore;void getCurrentWindow().setIgnoreCursorEvents(ignore).catch(()=>{ignoreCursor=false;});}
  });
}else{
  applySettings({scale:1,opacity:1,alwaysOnTop:true,autostart:false,showKeyBubbles:true,
    soundEnabled:true,typingSoundEnabled:false,idlePurrEnabled:false,soundVolume:1,
    keyboardLayout:'65',keyboardOrientation:'cat',whiteKeyboard:false,tailKeyMode:'smart',tailKeyIds:[...DEFAULT_TAIL_KEY_IDS],fpsCap:60,x:null,y:null});
  window.addEventListener('keydown',e=>handleInput({kind:'keyDown',vk:e.keyCode,repeat:e.repeat}));
  window.addEventListener('keyup',e=>handleInput({kind:'keyUp',vk:e.keyCode}));
  canvas.addEventListener('pointermove',e=>engine.onWindowCursor(e.offsetX/canvas.clientWidth,e.offsetY/canvas.clientHeight,true));
}
engine.start();
