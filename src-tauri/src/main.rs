#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
fn main() {
    if std::env::args().any(|arg|arg=="--quit") {
        if let Err(error)=kuro_cat_pet_lib::request_quit() {eprintln!("{error}");std::process::exit(1);}
        return;
    }
    kuro_cat_pet_lib::run();
}
