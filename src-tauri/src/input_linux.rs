//! X11 input is sampled locally on a dedicated display connection; no root, grabs,
//! /dev/input access, recorded text, or network traffic. Wayland is deliberately excluded.
use std::{sync::atomic::{AtomicBool,Ordering},time::{Duration,Instant}};
use tauri::Emitter;
use x11_dl::xlib;

static PAUSED:AtomicBool=AtomicBool::new(false);
static DETAILED:AtomicBool=AtomicBool::new(false);
pub fn set_paused(value:bool){PAUSED.store(value,Ordering::Relaxed);}
pub fn set_detailed(value:bool){DETAILED.store(value,Ordering::Relaxed);}
pub fn supports_global()->bool {
    std::env::var_os("DISPLAY").is_some() &&
        !std::env::var("XDG_SESSION_TYPE").is_ok_and(|v|v.eq_ignore_ascii_case("wayland")) &&
        std::env::var_os("WAYLAND_DISPLAY").is_none()
}

/// Unshifted X keysyms -> the existing animation's Windows virtual-key vocabulary.
fn virtual_key(sym:u64)->Option<u32>{
    Some(match sym {
        0x61..=0x7a=>sym as u32-32,0x41..=0x5a|0x30..=0x39=>sym as u32,
        0xffbe..=0xffc9=>0x70+(sym-0xffbe) as u32,
        0xffb0..=0xffb9=>0x60+(sym-0xffb0) as u32,
        0xff08=>8,0xff09|0xfe20=>9,0xff0d=>13,0xff8d=>0x10d,0xff1b=>27,0x20=>32,
        0xff50=>0x24,0xff51=>0x25,0xff52=>0x26,0xff53=>0x27,0xff54=>0x28,
        0xff55=>0x21,0xff56=>0x22,0xff57=>0x23,0xff63=>0x2d,0xffff=>0x2e,
        0xffe1=>0xa0,0xffe2=>0xa1,0xffe3=>0xa2,0xffe4=>0xa3,0xffe5=>0x14,
        0xffe9=>0xa4,0xffea|0xfe03=>0xa5,0xffeb=>0x5b,0xffec=>0x5c,0xff67=>0x5d,
        0xff7f=>0x90,0xff14=>0x91,0xff13=>0x13,0xff61|0xff15=>0x2c,
        0xffaa=>0x6a,0xffab=>0x6b,0xffad=>0x6d,0xffae|0xff9f=>0x6e,0xffaf=>0x6f,
        // NumLock-off keypad symbols must still animate the number pad.
        0xff95=>0x67,0xff96=>0x64,0xff97=>0x68,0xff98=>0x66,0xff99=>0x62,
        0xff9a=>0x69,0xff9b=>0x63,0xff9c=>0x61,0xff9d=>0x65,0xff9e=>0x60,
        0x3b|0x3a=>0xba,0x3d|0x2b=>0xbb,0x2c|0x3c=>0xbc,0x2d|0x5f=>0xbd,
        0x2e|0x3e=>0xbe,0x2f|0x3f=>0xbf,0x60|0x7e=>0xc0,
        0x5b|0x7b=>0xdb,0x5c|0x7c=>0xdc,0x5d|0x7d=>0xdd,0x27|0x22=>0xde,
        _=>return None,
    })
}
fn key_message(vk:u32,down:bool,repeat:bool,detailed:bool)->Option<serde_json::Value>{
    if !detailed {return if down{Some(serde_json::json!({"kind":"privacyTyping"}))}else{None};}
    Some(if down{serde_json::json!({"kind":"keyDown","vk":vk,"repeat":repeat})}
        else{serde_json::json!({"kind":"keyUp","vk":vk})})
}
pub fn start(app:tauri::AppHandle){
    if !supports_global(){return;}
    std::thread::spawn(move||{
        if let Err(error)=run(&app){eprintln!("X11 输入不可用：{error}");let _=app.emit("takagi-input-error",error);}
    });
}
fn run(app:&tauri::AppHandle)->Result<(),String>{
    let x=xlib::Xlib::open().map_err(|e|e.to_string())?;
    // This connection and every Xlib call below belong exclusively to this worker.
    let display=unsafe{(x.XOpenDisplay)(std::ptr::null())};
    if display.is_null(){return Err("无法连接 X11 显示服务器；请使用当前用户的图形会话启动".into());}
    let root=unsafe{(x.XDefaultRootWindow)(display)};
    let screen=unsafe{(x.XDefaultScreen)(display)};
    let mut previous=[0i8;32];
    let mut next_repeat=[Instant::now();256];
    let mut last_buttons=0u32;
    let mut last_position=None;
    let mut last_move=Instant::now();
    let mut detailed=DETAILED.load(Ordering::Relaxed);
    let emit=|value|{let _=app.emit_to("main","kuro-input",value);};
    loop {
        let now=Instant::now();
        let mut keys=[0i8;32];
        unsafe{(x.XQueryKeymap)(display,keys.as_mut_ptr());}
        let next_detailed=DETAILED.load(Ordering::Relaxed);
        let paused=PAUSED.load(Ordering::Relaxed);
        if paused || next_detailed!=detailed {
            // Clear previously visible keys when pausing or changing privacy mode.
            for code in 8..256 {if previous[code/8] as u8 & (1<<(code%8))!=0 {
                let sym=unsafe{(x.XkbKeycodeToKeysym)(display,code as u8,0,0)};
                if let Some(vk)=virtual_key(sym){if let Some(msg)=key_message(vk,false,false,detailed){emit(msg);}}
            }}
            previous=keys;detailed=next_detailed;
        } else {
            for code in 8..256 {
                let bit=1<<(code%8);
                let down=keys[code/8] as u8&bit!=0;
                let was_down=previous[code/8] as u8&bit!=0;
                let repeat=down&&was_down&&now>=next_repeat[code];
                if down!=was_down || repeat {
                    let sym=unsafe{(x.XkbKeycodeToKeysym)(display,code as u8,0,0)};
                    if let Some(vk)=virtual_key(sym){if let Some(msg)=key_message(vk,down,repeat,detailed){emit(msg);}}
                    next_repeat[code]=now+Duration::from_millis(if repeat{40}else{420});
                }
            }
            previous=keys;
        }
        let(mut root_return,mut child,mut rx,mut ry,mut wx,mut wy,mut buttons)=(0,0,0,0,0,0,0);
        let pointer_ok=unsafe{(x.XQueryPointer)(display,root,&mut root_return,&mut child,&mut rx,&mut ry,&mut wx,&mut wy,&mut buttons)}!=0;
        if pointer_ok && !paused {
            if last_position!=Some((rx,ry)) && last_move.elapsed()>=Duration::from_millis(24){
                let width=unsafe{(x.XDisplayWidth)(display,screen)}.max(1);
                let height=unsafe{(x.XDisplayHeight)(display,screen)}.max(1);
                emit(serde_json::json!({"kind":"mouseMove","nx":(rx as f64/width as f64).clamp(0.,1.),"ny":(ry as f64/height as f64).clamp(0.,1.)}));
                last_position=Some((rx,ry));last_move=now;
            }
            for(mask,button) in [(xlib::Button1Mask,"left"),(xlib::Button2Mask,"middle"),(xlib::Button3Mask,"right")]{
                if (buttons^last_buttons)&mask!=0 {emit(serde_json::json!({"kind":if buttons&mask!=0{"mouseDown"}else{"mouseUp"},"button":button}));}
            }
            for(mask,delta) in [(xlib::Button4Mask,120),(xlib::Button5Mask,-120)]{
                if buttons&mask!=0 && last_buttons&mask==0 {emit(serde_json::json!({"kind":"mouseWheel","delta":delta}));}
            }
        }
        last_buttons=buttons;
        std::thread::sleep(Duration::from_millis(8));
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn keypad_modifiers_and_letters_match_existing_animation(){
        for(sym,vk) in [(0x61,65),(0x31,49),(0xff8d,0x10d),(0xffe4,0xa3),(0xffc9,0x7b),(0xff95,0x67),(0xffb0,0x60)]{assert_eq!(virtual_key(sym),Some(vk));}
        assert_eq!(virtual_key(0x1008ff12),None);
    }
    #[test] fn default_input_never_exposes_a_key_code(){
        assert_eq!(key_message(80,true,false,false),Some(serde_json::json!({"kind":"privacyTyping"})));
        assert!(key_message(80,false,false,false).is_none());
        assert_eq!(key_message(65,true,true,true).unwrap(),serde_json::json!({"kind":"keyDown","vk":65,"repeat":true}));
    }
    #[test] #[ignore="requires an X11 test display and xdotool"]
    fn x11_global_keymap_sees_input_without_focusing_the_pet(){
        let x=xlib::Xlib::open().unwrap();
        let display=unsafe{(x.XOpenDisplay)(std::ptr::null())};assert!(!display.is_null());
        let code=unsafe{(x.XKeysymToKeycode)(display,0x61)} as usize;
        assert_ne!(code,0);
        assert!(std::process::Command::new("xdotool").args(["keydown","a"]).status().unwrap().success());
        let mut keys=[0i8;32];unsafe{(x.XQueryKeymap)(display,keys.as_mut_ptr());}
        let down=keys[code/8] as u8&(1<<(code%8))!=0;
        let release=std::process::Command::new("xdotool").args(["keyup","a"]).status().unwrap();
        unsafe{(x.XCloseDisplay)(display);}
        assert!(down);assert!(release.success());
    }
}
