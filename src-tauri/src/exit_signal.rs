//! A local exit request works even when the character or its menus cannot receive clicks.
use std::os::windows::ffi::OsStrExt;
use windows_sys::Win32::{Foundation::{CloseHandle,GetLastError,ERROR_FILE_NOT_FOUND,WAIT_OBJECT_0},System::Threading::*};

fn name() -> Result<Vec<u16>,String> {
    let path=std::env::current_exe().and_then(|path|path.canonicalize()).map_err(|error|error.to_string())?;
    let identity=format!("{}|{}|{}",path.to_string_lossy().to_lowercase(),
        std::env::var("USERDOMAIN").unwrap_or_default(),std::env::var("USERNAME").unwrap_or_default());
    let hash=identity.bytes().fold(0xcbf29ce484222325u64,|hash,byte|(hash^u64::from(byte)).wrapping_mul(0x100000001b3));
    Ok(std::ffi::OsStr::new(&format!("Local\\KeyTakagi.Exit.{hash:016x}")).encode_wide().chain(Some(0)).collect())
}

pub fn start(app:tauri::AppHandle)->Result<(),String> {
    let name=name()?;
    unsafe {
        let event=CreateEventW(std::ptr::null(),1,0,name.as_ptr());
        if event.is_null(){return Err(format!("无法创建退出入口：{}",GetLastError()));}
        ResetEvent(event);
        let raw=event as usize;
        std::thread::spawn(move||{
            let event=raw as windows_sys::Win32::Foundation::HANDLE;
            let result=WaitForSingleObject(event,INFINITE);
            CloseHandle(event);
            if result==WAIT_OBJECT_0 {app.exit(0);}
        });
    }
    Ok(())
}

/// Signal only this user's running copies of this exact executable; no window input is required.
pub fn request_quit()->Result<(),String> {
    let name=name()?;
    unsafe {
        let event=OpenEventW(EVENT_MODIFY_STATE,0,name.as_ptr());
        if event.is_null(){
            let error=GetLastError();
            return if error==ERROR_FILE_NOT_FOUND {Ok(())}else{Err(format!("无法发送退出请求：{error}"))};
        }
        let result=SetEvent(event);
        let error=if result==0 {Some(GetLastError())}else{None};
        CloseHandle(event);
        if let Some(error)=error {return Err(format!("无法发送退出请求：{error}"));}
    }
    Ok(())
}
