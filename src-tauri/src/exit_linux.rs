//! User-private Unix socket for --quit. No TCP listener and no process-name killing.
use std::{fs,io,os::unix::{fs::{DirBuilderExt,FileTypeExt,MetadataExt},net::UnixDatagram},path::PathBuf};

fn socket_path()->Result<PathBuf,String>{
    let uid=unsafe{libc::geteuid()};
    let base=std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|p|p.is_absolute())
        .unwrap_or_else(std::env::temp_dir);
    let dir=base.join(format!("keytakagi-{uid}"));
    match fs::DirBuilder::new().mode(0o700).create(&dir){Ok(())=>{},Err(e) if e.kind()==io::ErrorKind::AlreadyExists=>{},Err(e)=>return Err(e.to_string())}
    let meta=fs::symlink_metadata(&dir).map_err(|e|e.to_string())?;
    if !meta.is_dir() || meta.uid()!=uid || meta.mode()&0o077!=0 {return Err("退出通信目录必须仅当前用户可访问".into());}
    let exe=std::env::current_exe().and_then(|p|p.canonicalize()).map_err(|e|e.to_string())?;
    let identity=format!("{}|{}|{}|{}",exe.display(),uid,std::env::var("DISPLAY").unwrap_or_default(),std::env::var("WAYLAND_DISPLAY").unwrap_or_default());
    let hash=identity.bytes().fold(0xcbf29ce484222325u64,|h,b|(h^u64::from(b)).wrapping_mul(0x100000001b3));
    Ok(dir.join(format!("exit-{hash:016x}.sock")))
}
fn bind(path:&std::path::Path)->Result<UnixDatagram,String>{
    match UnixDatagram::bind(path){
        Ok(socket)=>Ok(socket),
        Err(e) if e.kind()==io::ErrorKind::AddrInUse=>{
            let probe=UnixDatagram::unbound().map_err(|e|e.to_string())?;
            match probe.connect(path){
                Ok(())=>return Err("高木猫猫已在当前会话运行；请使用已有窗口或先执行 --quit".into()),
                Err(e) if e.kind()==io::ErrorKind::ConnectionRefused=>{},
                Err(e)=>return Err(e.to_string()),
            }
            let meta=fs::symlink_metadata(path).map_err(|e|e.to_string())?;
            if !meta.file_type().is_socket() || meta.uid()!=unsafe{libc::geteuid()}{return Err("无效的退出通信文件".into());}
            fs::remove_file(path).map_err(|e|e.to_string())?;
            UnixDatagram::bind(path).map_err(|e|e.to_string())
        },Err(e)=>Err(e.to_string()),
    }
}
pub fn start(app:tauri::AppHandle)->Result<(),String>{
    let path=socket_path()?;
    let socket=bind(&path)?;
    std::thread::spawn(move||{
        let mut data=[0u8;16];
        while let Ok(length)=socket.recv(&mut data){if &data[..length]==b"quit"{let _=fs::remove_file(&path);app.exit(0);break;}}
    });
    Ok(())
}
pub fn request_quit()->Result<(),String>{
    let path=socket_path()?;
    let socket=UnixDatagram::unbound().map_err(|e|e.to_string())?;
    match socket.send_to(b"quit",path){
        Ok(_)=>Ok(()),Err(e) if matches!(e.kind(),io::ErrorKind::NotFound|io::ErrorKind::ConnectionRefused)=>Ok(()),Err(e)=>Err(e.to_string()),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test] fn live_socket_is_not_replaced_but_stale_socket_recovers(){
        let dir=std::env::temp_dir().join(format!("keytakagi-exit-test-{}",std::process::id()));
        fs::create_dir_all(&dir).unwrap();let path=dir.join("test.sock");
        let socket=bind(&path).unwrap();assert!(bind(&path).is_err());drop(socket);
        let recovered=bind(&path).unwrap();drop(recovered);
        fs::remove_file(path).unwrap();fs::remove_dir(dir).unwrap();
    }
}
