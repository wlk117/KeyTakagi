mod config;
#[cfg(target_os="windows")]
mod input_hook;
#[cfg(target_os="linux")]
#[path="input_linux.rs"] mod input_hook;
#[cfg(target_os="windows")]
mod exit_signal;
#[cfg(target_os="linux")]
#[path="exit_linux.rs"] mod exit_signal;
pub use exit_signal::request_quit;
use config::Settings;
use std::sync::{Mutex,atomic::{AtomicBool,Ordering}};
use tauri::{Emitter,Manager,State,PhysicalPosition,LogicalSize,WebviewUrl,WebviewWindowBuilder};
struct AppState { settings: Mutex<Settings>, paused: AtomicBool }
struct DesktopMenu(tauri::menu::Menu<tauri::Wry>);

#[tauri::command]
fn get_settings(state: State<AppState>) -> Settings { state.settings.lock().unwrap().clone() }
#[tauri::command]
fn get_platform_info() -> serde_json::Value {
    #[cfg(target_os="linux")]
    return serde_json::json!({"linux":true,"globalInput":input_hook::supports_global(),
        "message":if input_hook::supports_global(){"X11：默认匿名敲键。可在下方选择具体按键；Linux 无法自动识别密码框。"}else{"Wayland：仅窗口内按键和互动；全局键鼠监听、透明区域穿透和自动定位不受支持。完整功能请登录 X11 会话。"}});
    #[cfg(target_os="windows")]
    serde_json::json!({"linux":false,"globalInput":true,"message":""})
}
fn apply_window(app: &tauri::AppHandle, settings: &Settings) {
    if let Some(window)=app.get_webview_window("main") {
        let (width,height)=match settings.keyboard_layout.as_str(){"98"=>(480.,450.),"108"=>(540.,456.),_=>(420.,440.)};
        let _=window.set_size(LogicalSize::new(width*settings.scale,height*settings.scale));
        let _=window.set_always_on_top(settings.always_on_top);
    }
}
#[tauri::command]
fn update_settings(app: tauri::AppHandle,state: State<AppState>,patch: serde_json::Value) -> Result<(),String> {
    let mut guard=state.settings.lock().map_err(|e|e.to_string())?;
    let mut json=serde_json::to_value(&*guard).map_err(|e|e.to_string())?;
    let object=patch.as_object().ok_or("设置格式错误")?;
    for (key,value) in object { if json.get(key).is_some(){json[key]=value.clone();} }
    let mut next: Settings=serde_json::from_value(json).map_err(|e|e.to_string())?;next.normalize();
    if next.autostart!=guard.autostart {config::set_autostart(next.autostart)?;}
    config::save(&next)?;*guard=next.clone();drop(guard);
    #[cfg(target_os="linux")]
    input_hook::set_detailed(next.linux_detailed_input);
    apply_window(&app,&next);let _=app.emit("takagi-settings",next);Ok(())
}
#[tauri::command]
fn reset_position(app: tauri::AppHandle) {
    if let Some(window)=app.get_webview_window("main") {
        if let (Ok(Some(monitor)),Ok(_measured_size))=(window.primary_monitor(),window.outer_size()) {
            let pos=monitor.position();let area=monitor.size();
            #[cfg(target_os="windows")]
            let size=_measured_size;
            // GTK applies the requested size asynchronously during setup. The first
            // outer_size can still be 0/1, which places the pet below the screen.
            #[cfg(target_os="linux")]
            let size={
                let settings=get_settings(app.state());
                let (w,h)=match settings.keyboard_layout.as_str(){"98"=>(480.,450.),"108"=>(540.,456.),_=>(420.,440.)};
                let factor=monitor.scale_factor()*settings.scale;
                tauri::PhysicalSize::new((w*factor).round() as u32,(h*factor).round() as u32)
            };
            #[cfg(target_os="linux")]
            let size=tauri::PhysicalSize::new(size.width.min(area.width.saturating_sub(24)),size.height.min(area.height.saturating_sub(55)));
            let _=window.set_position(PhysicalPosition::new(pos.x+area.width as i32-size.width as i32-24,pos.y+area.height as i32-size.height as i32-55));
        }
    }
}
#[tauri::command]
fn toggle_pause(app: tauri::AppHandle,state: State<AppState>) {
    let paused=!state.paused.fetch_xor(true,Ordering::Relaxed);
    input_hook::set_paused(paused);let _=app.emit("takagi-paused",paused);
}
#[tauri::command]
fn quit(app: tauri::AppHandle) { app.exit(0); }
#[tauri::command]
async fn open_menu(app: tauri::AppHandle) -> Result<(),String> {
    // WebView2 window creation must run off the synchronous IPC/event callback thread.
    if let Some(menu)=app.get_webview_window("menu") {let _=menu.show();let _=menu.set_focus();return Ok(());}
    let builder=WebviewWindowBuilder::new(&app,"menu",WebviewUrl::App("menu.html".into()))
        .title("高木猫猫设置").inner_size(350.,680.).resizable(false).always_on_top(true);
    // WebView2 windows sharing a profile must use identical browser arguments.
    #[cfg(target_os="windows")]
    let builder=if let Some(args)=app.config().app.windows.iter().find(|window|window.label=="main")
        .and_then(|window|window.additional_browser_args.as_deref()) {
        builder.additional_browser_args(args)
    } else {builder};
    builder.build().map(|_|()).map_err(|e|e.to_string())
}
fn schedule_settings(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {if let Err(error)=open_menu(app).await {eprintln!("打开设置失败：{error}");}});
}
#[tauri::command]
async fn show_context_menu(app: tauri::AppHandle, window: tauri::WebviewWindow) -> Result<(),String> {
    window.popup_menu(&app.state::<DesktopMenu>().0).map_err(|e|e.to_string())
}
pub fn run() {
    tauri::Builder::default().manage(AppState{settings:Mutex::new(config::load()),paused:AtomicBool::new(false)})
        .invoke_handler(tauri::generate_handler![get_settings,get_platform_info,update_settings,reset_position,toggle_pause,open_menu,show_context_menu,quit])
        .setup(|app|{
            let handle=app.handle().clone();
            exit_signal::start(handle.clone()).map_err(std::io::Error::other)?;
            let settings=get_settings(app.state());apply_window(&handle,&settings);
            #[cfg(target_os="linux")]
            input_hook::set_detailed(settings.linux_detailed_input);
            if settings.autostart { let _=config::set_autostart(true); }
            if let Some(window)=app.get_webview_window("main") {
                if let (Some(x),Some(y))=(settings.x,settings.y) {let _=window.set_position(PhysicalPosition::new(x,y));}else{reset_position(handle.clone());}
            }
            use tauri::menu::{Menu,MenuItem};use tauri::tray::{TrayIconBuilder,MouseButton,MouseButtonState,TrayIconEvent};
            let menu=Menu::with_items(app,&[
                &MenuItem::with_id(app,"settings","设置",true,None::<&str>)?,
                &MenuItem::with_id(app,"pause","暂停 / 继续",true,None::<&str>)?,
                &MenuItem::with_id(app,"reset","显示 / 重置位置",true,None::<&str>)?,
                &MenuItem::with_id(app,"quit","退出高木猫猫",true,None::<&str>)?,
            ])?;
            app.manage(DesktopMenu(menu.clone()));
            let tray_result=TrayIconBuilder::new().icon(app.default_window_icon().unwrap().clone()).tooltip("高木猫猫")
                .menu(&menu).show_menu_on_left_click(false)
                .on_tray_icon_event(|tray,event|if matches!(event,TrayIconEvent::Click{button:MouseButton::Left,button_state:MouseButtonState::Up,..}) {schedule_settings(tray.app_handle().clone());})
                .on_menu_event(|app,event|match event.id.as_ref(){
                    "settings"=>schedule_settings(app.clone()),"pause"=>toggle_pause(app.clone(),app.state()),
                    "reset"=>{if let Some(window)=app.get_webview_window("main"){let _=window.show();}reset_position(app.clone());},
                    "quit"=>app.exit(0),_=>{}
                }).build(app);
            if let Err(error)=tray_result {eprintln!("托盘不可用，仍可右键角色或使用 --quit：{error}");schedule_settings(handle.clone());}
            if std::env::args().any(|arg|arg=="--settings") { schedule_settings(handle.clone()); }
            #[cfg(target_os="linux")]
            if !input_hook::supports_global(){schedule_settings(handle.clone());}
            input_hook::start(handle.clone());
            std::thread::spawn(move||loop{
                std::thread::sleep(std::time::Duration::from_millis(40));
                #[cfg(target_os="linux")]
                if !input_hook::supports_global(){continue;}
                if let Some(window)=handle.get_webview_window("main") {
                    if let (Ok(cursor),Ok(position),Ok(scale))=(window.cursor_position(),window.inner_position(),window.scale_factor()) {
                        let _=handle.emit_to("main","takagi-cursor",serde_json::json!({"x":(cursor.x-position.x as f64)/scale,"y":(cursor.y-position.y as f64)/scale}));
                    }
                }
            });Ok(())
        })
        .on_window_event(|window,event|if window.label()=="main" {
            if let tauri::WindowEvent::Moved(position)=event {
                let app=window.app_handle();let state=app.state::<AppState>();
                if let Ok(mut settings)=state.settings.lock(){settings.x=Some(position.x);settings.y=Some(position.y);let _=config::save(&settings);};
            }
        })
        .run(tauri::generate_context!()).expect("高木猫猫启动失败");
}
