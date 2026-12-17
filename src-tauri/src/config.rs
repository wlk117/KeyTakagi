use serde::{Deserialize, Serialize};
use std::{fs, path::PathBuf};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    pub x: Option<i32>, pub y: Option<i32>, pub scale: f64, pub opacity: f64,
    pub always_on_top: bool, pub autostart: bool, pub show_key_bubbles: bool,
    pub sound_enabled: bool, pub typing_sound_enabled: bool, pub idle_purr_enabled: bool,
    pub sound_volume: f64, pub keyboard_layout: String, pub keyboard_orientation: String,
    pub white_keyboard: bool, pub tail_key_mode: String, pub tail_key_ids: Vec<String>, pub fps_cap: u32,
    pub linux_detailed_input: bool,
}
impl Default for Settings {
    fn default() -> Self {
        Self { x: None, y: None, scale: 1.0, opacity: 1.0, always_on_top: true,
            autostart: false, show_key_bubbles: true, sound_enabled: true,
            typing_sound_enabled: false, idle_purr_enabled: false, sound_volume: 1.0,
            keyboard_layout: "65".into(), keyboard_orientation: "cat".into(),
            white_keyboard: false, tail_key_mode: "smart".into(), linux_detailed_input:false,
            tail_key_ids: vec!["enter".into(),"space".into(),"bs".into(),"esc".into()], fps_cap: 60 }
    }
}
impl Settings {
    pub fn normalize(&mut self) {
        self.scale = if self.scale.is_finite() { self.scale.clamp(0.3,1.5) } else { 1.0 };
        self.opacity = self.opacity.clamp(0.2,1.0); self.sound_volume = self.sound_volume.clamp(0.0,1.0);
        if !["65","98","108"].contains(&self.keyboard_layout.as_str()) { self.keyboard_layout = "65".into(); }
        if !["cat","viewer"].contains(&self.keyboard_orientation.as_str()) { self.keyboard_orientation = "cat".into(); }
        if !["smart","custom","edge","off"].contains(&self.tail_key_mode.as_str()) { self.tail_key_mode = "smart".into(); }
        if ![0,30,60].contains(&self.fps_cap) { self.fps_cap = 60; }
    }
}
fn path() -> PathBuf {
    #[cfg(target_os="windows")]
    {
    PathBuf::from(std::env::var_os("APPDATA").unwrap_or_default()).join("kuro-cat-pet").join("takagi-settings.json")
    }
    #[cfg(target_os="linux")]
    { linux_config_dir().join("kuro-cat-pet/takagi-settings.json") }
}
#[cfg(target_os="linux")]
fn linux_config_dir()->PathBuf {
    std::env::var_os("XDG_CONFIG_HOME").map(PathBuf::from).filter(|p|p.is_absolute())
        .unwrap_or_else(||PathBuf::from(std::env::var_os("HOME").expect("HOME is required")).join(".config"))
}
pub fn load() -> Settings {
    let file=path();
    let raw=fs::read_to_string(&file).or_else(|_| fs::read_to_string(file.with_file_name("settings.json")));
    let mut value: Settings=raw.ok().and_then(|s|serde_json::from_str(&s).ok()).unwrap_or_default();
    value.normalize();value
}
pub fn save(settings: &Settings) -> Result<(),String> {
    let file=path();fs::create_dir_all(file.parent().unwrap()).map_err(|e|e.to_string())?;
    fs::write(file,serde_json::to_vec_pretty(settings).map_err(|e|e.to_string())?).map_err(|e|e.to_string())
}
#[cfg(target_os="windows")]
pub fn set_autostart(enabled: bool) -> Result<(),String> {
    use windows_sys::Win32::System::Registry::*;
    let wide=|s: &str|s.encode_utf16().chain(Some(0)).collect::<Vec<u16>>();
    let sub=wide("Software\\Microsoft\\Windows\\CurrentVersion\\Run");let name=wide("KuroCat");
    unsafe {
        let mut key=std::ptr::null_mut();
        let result=RegCreateKeyExW(HKEY_CURRENT_USER,sub.as_ptr(),0,std::ptr::null(),0,KEY_SET_VALUE,std::ptr::null(),&mut key,std::ptr::null_mut());
        if result!=0 { return Err(format!("无法设置开机启动：{result}")); }
        let result=if enabled {
            let exe=std::env::current_exe().map_err(|e|e.to_string())?;
            let value=wide(&format!("\"{}\"",exe.display()));
            RegSetValueExW(key,name.as_ptr(),0,REG_SZ,value.as_ptr() as *const u8,(value.len()*2) as u32)
        } else { RegDeleteValueW(key,name.as_ptr()) };
        RegCloseKey(key);
        if result==0||(!enabled&&result==2){Ok(())}else{Err(format!("无法设置开机启动：{result}"))}
    }
}

#[cfg(target_os="linux")]
fn desktop_exec(path:&str)->Result<String,String>{
    if path.contains(['\n','\r']){return Err("启动路径不能包含换行".into());}
    let mut escaped=String::new();
    for ch in path.chars(){match ch{'%'=>escaped.push_str("%%"),'\\'=>escaped.push_str("\\\\\\\\"),'"'|'$'|'`'=>{escaped.push_str("\\\\");escaped.push(ch)},_=>escaped.push(ch)}}
    Ok(format!("\"{escaped}\""))
}
#[cfg(target_os="linux")]
pub fn set_autostart(enabled:bool)->Result<(),String>{
    let file=linux_config_dir().join("autostart/keytakagi.desktop");
    if !enabled {return match fs::remove_file(file){Ok(())=>Ok(()),Err(e) if e.kind()==std::io::ErrorKind::NotFound=>Ok(()),Err(e)=>Err(e.to_string())};}
    let exe=std::env::var_os("APPIMAGE").map(PathBuf::from).filter(|p|p.is_absolute())
        .unwrap_or(std::env::current_exe().map_err(|e|e.to_string())?);
    let exec=desktop_exec(exe.to_str().ok_or("启动路径必须为 UTF-8")?)?;
    fs::create_dir_all(file.parent().unwrap()).map_err(|e|e.to_string())?;
    fs::write(file,format!("[Desktop Entry]\nType=Application\nName=高木猫猫\nExec={exec}\nTerminal=false\nX-GNOME-Autostart-enabled=true\n")).map_err(|e|e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn existing_settings_keep_the_window_and_tail_preferences(){
        let mut settings:Settings=serde_json::from_str(r#"{"scale":0.87,"x":100,"y":200,"keyboardLayout":"98","tailKeyMode":"custom","tailKeyIds":["enter","space"],"catBreed":"black","mcpEnabled":true}"#).unwrap();
        settings.normalize();assert_eq!(settings.scale,0.87);assert_eq!(settings.x,Some(100));
        assert_eq!(settings.keyboard_layout,"98");assert_eq!(settings.tail_key_ids,vec!["enter","space"]);
    }
    #[test]
    fn unsupported_visual_modes_fall_back_to_the_supported_keyboard(){
        let mut settings=Settings::default();settings.keyboard_layout="macbook".into();settings.scale=10.;settings.fps_cap=144;
        settings.normalize();assert_eq!(settings.keyboard_layout,"65");assert_eq!(settings.scale,1.5);assert_eq!(settings.fps_cap,60);
    }
    #[cfg(target_os="linux")]
    #[test]
    fn linux_privacy_defaults_and_desktop_quoting(){
        assert!(!Settings::default().linux_detailed_input);
        assert_eq!(desktop_exec("/home/user/My Pets/KuroCat").unwrap(),"\"/home/user/My Pets/KuroCat\"");
        assert!(desktop_exec("/tmp/bad\nExec=other").is_err());
        assert!(desktop_exec("/tmp/a%f").unwrap().contains("%%f"));
    }
}
