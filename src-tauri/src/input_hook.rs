//! Windows input stays local. Hook callbacks only enqueue; the worker emits animation events.
use serde::Serialize;
use std::sync::{OnceLock,mpsc,atomic::{AtomicBool,AtomicU32,Ordering}};
use tauri::Emitter;
use windows_sys::Win32::UI::WindowsAndMessaging::*;
static TX: OnceLock<mpsc::SyncSender<RawInput>>=OnceLock::new();
static PAUSED: AtomicBool=AtomicBool::new(false);
static PRIVACY: AtomicBool=AtomicBool::new(false);
static LAST_MOVE: AtomicU32=AtomicU32::new(0);
enum RawInput {Key(u32,bool),Button(&'static str,bool),Wheel(i16),Move(i32,i32)}
#[derive(Clone,Serialize)]
#[serde(tag="kind",rename_all="camelCase")]
enum Input {
    KeyDown{vk:u32,repeat:bool},KeyUp{vk:u32},MouseDown{button:&'static str},MouseUp{button:&'static str},
    MouseWheel{delta:i16},MouseMove{nx:f64,ny:f64},PrivacyTyping,
}
pub fn set_paused(value:bool){PAUSED.store(value,Ordering::Relaxed);}
fn key_event(held:&mut [bool;512],vk:u32,down:bool,privacy:bool)->Option<Input>{
    let index=(vk as usize).min(511);let repeat=held[index];held[index]=down;
    if privacy {if down&&!repeat{Some(Input::PrivacyTyping)}else{None}}
    else if down{Some(Input::KeyDown{vk,repeat})}else{Some(Input::KeyUp{vk})}
}
unsafe extern "system" fn keyboard(code:i32,wparam:usize,lparam:isize)->isize {
    if code>=0 {
        let key=&*(lparam as *const KBDLLHOOKSTRUCT);
        let vk=if key.vkCode==13&&key.flags&1!=0 {0x10d}else{key.vkCode};
        let down=matches!(wparam as u32,WM_KEYDOWN|WM_SYSKEYDOWN);
        if matches!(wparam as u32,WM_KEYDOWN|WM_SYSKEYDOWN|WM_KEYUP|WM_SYSKEYUP){if let Some(tx)=TX.get(){let _=tx.try_send(RawInput::Key(vk,down));}}
    }
    CallNextHookEx(std::ptr::null_mut(),code,wparam,lparam)
}
unsafe extern "system" fn mouse(code:i32,wparam:usize,lparam:isize)->isize {
    if code>=0 {if let Some(tx)=TX.get(){
        let data=&*(lparam as *const MSLLHOOKSTRUCT);
        let message=match wparam as u32 {
            WM_MOUSEMOVE=>{let previous=LAST_MOVE.load(Ordering::Relaxed);if data.time.wrapping_sub(previous)<24 {None}else{LAST_MOVE.store(data.time,Ordering::Relaxed);Some(RawInput::Move(data.pt.x,data.pt.y))}},
            WM_LBUTTONDOWN=>Some(RawInput::Button("left",true)),WM_LBUTTONUP=>Some(RawInput::Button("left",false)),
            WM_RBUTTONDOWN=>Some(RawInput::Button("right",true)),WM_RBUTTONUP=>Some(RawInput::Button("right",false)),
            WM_MBUTTONDOWN=>Some(RawInput::Button("middle",true)),WM_MBUTTONUP=>Some(RawInput::Button("middle",false)),
            WM_MOUSEWHEEL=>Some(RawInput::Wheel((data.mouseData>>16) as i16)),_=>None,
        };if let Some(event)=message{let _=tx.try_send(event);}
    }}
    CallNextHookEx(std::ptr::null_mut(),code,wparam,lparam)
}
pub fn start(app:tauri::AppHandle){
    let privacy_app=app.clone();
    let(tx,rx)=mpsc::sync_channel(4096);let _=TX.set(tx);
    let worker=app.clone();
    std::thread::spawn(move||{
        let mut held=[false;512];
        for raw in rx {
            if PAUSED.load(Ordering::Relaxed){held.fill(false);continue;}
            let event=match raw {
                RawInput::Key(vk,down)=>key_event(&mut held,vk,down,PRIVACY.load(Ordering::Relaxed)),
                RawInput::Button(button,true)=>Some(Input::MouseDown{button}),RawInput::Button(button,false)=>Some(Input::MouseUp{button}),
                RawInput::Wheel(delta)=>Some(Input::MouseWheel{delta}),
                RawInput::Move(x,y)=>unsafe{
                    let left=GetSystemMetrics(SM_XVIRTUALSCREEN);let top=GetSystemMetrics(SM_YVIRTUALSCREEN);
                    let width=GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);let height=GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
                    Some(Input::MouseMove{nx:(x-left) as f64/width as f64,ny:(y-top) as f64/height as f64})
                },
            };if let Some(event)=event{let _=worker.emit_to("main","kuro-input",event);}
        }
    });
    std::thread::spawn(move||unsafe{
        let module=windows_sys::Win32::System::LibraryLoader::GetModuleHandleW(std::ptr::null());
        let keyboard_hook=SetWindowsHookExW(WH_KEYBOARD_LL,Some(keyboard),module,0);
        let mouse_hook=SetWindowsHookExW(WH_MOUSE_LL,Some(mouse),module,0);
        if keyboard_hook.is_null()||mouse_hook.is_null(){let _=app.emit("takagi-input-error","无法安装全局键鼠监听");}
        let mut message=std::mem::zeroed();
        while GetMessageW(&mut message,std::ptr::null_mut(),0,0)>0{TranslateMessage(&message);DispatchMessageW(&message);}
        UnhookWindowsHookEx(keyboard_hook);UnhookWindowsHookEx(mouse_hook);
    });
    start_privacy_watcher(privacy_app);
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn held_keys_repeat_and_release_then_start_fresh(){
        let mut held=[false;512];
        assert!(matches!(key_event(&mut held,65,true,false),Some(Input::KeyDown{vk:65,repeat:false})));
        assert!(matches!(key_event(&mut held,65,true,false),Some(Input::KeyDown{vk:65,repeat:true})));
        assert!(matches!(key_event(&mut held,65,false,false),Some(Input::KeyUp{vk:65})));
        assert!(matches!(key_event(&mut held,65,true,false),Some(Input::KeyDown{vk:65,repeat:false})));
    }
    #[test]
    fn password_input_only_emits_an_anonymous_pulse(){
        let mut held=[false;512];
        let event=key_event(&mut held,80,true,true).unwrap();
        assert_eq!(serde_json::to_value(event).unwrap(),serde_json::json!({"kind":"privacyTyping"}));
        assert!(key_event(&mut held,80,true,true).is_none());
        assert!(key_event(&mut held,80,false,true).is_none());
    }
}

// An independent UIA worker keeps password virtual-key codes out of the WebView.
fn start_privacy_watcher(app:tauri::AppHandle){
    std::thread::spawn(move||unsafe{
        use windows::Win32::{System::Com::*,UI::Accessibility::*};
        let _=CoInitializeEx(None,COINIT_MULTITHREADED);
        let automation:Option<IUIAutomation>=CoCreateInstance(&CUIAutomation,None,CLSCTX_INPROC_SERVER).ok();
        let mut active=false;let mut clear_ticks=0;
        loop{
            std::thread::sleep(std::time::Duration::from_millis(140));
            let password=automation.as_ref().and_then(|uia|uia.GetFocusedElement().ok()).and_then(|element|element.CurrentIsPassword().ok()).map(|value|value.as_bool()).unwrap_or(false);
            if password{clear_ticks=0;}else{clear_ticks+=1;}
            let next=password||(active&&clear_ticks<2);
            if next!=active{active=next;PRIVACY.store(next,Ordering::Relaxed);let _=app.emit("kuro-privacy",next);}
        }
    });
}
