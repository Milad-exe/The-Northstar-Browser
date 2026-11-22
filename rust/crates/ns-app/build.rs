//! Gives northstar.exe the app icon as a Windows resource: Explorer, the
//! installer's shortcuts and Windows' default-apps list show `northstar.exe,0`.

include!("../ns-setup/winres.rs");

fn main() {
    println!("cargo:rerun-if-changed=../ns-setup/winres.rs");
    let icon = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../icons/icon.ico");
    println!("cargo:rerun-if-changed={}", icon.display());
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") || std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") {
        return;
    }
    let out = Path::new(&std::env::var("OUT_DIR").unwrap()).join("northstar.res");
    let ico = std::fs::read(&icon).expect("icons/icon.ico");
    write_res(&ico, None, &out).expect("write northstar.res");
    println!("cargo:rustc-link-arg-bins={}", out.display());
}
