//! Gives northstar-setup.exe the app icon and its manifest (see
//! setup.manifest) as Windows resources.

include!("winres.rs");

fn main() {
    println!("cargo:rerun-if-changed=winres.rs");
    println!("cargo:rerun-if-changed=setup.manifest");
    let icon = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../icons/icon.ico");
    println!("cargo:rerun-if-changed={}", icon.display());
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") || std::env::var("CARGO_CFG_TARGET_ENV").as_deref() != Ok("msvc") {
        return;
    }
    let out = Path::new(&std::env::var("OUT_DIR").unwrap()).join("setup.res");
    let ico = std::fs::read(&icon).expect("icons/icon.ico");
    write_res(&ico, Some(include_str!("setup.manifest")), &out).expect("write setup.res");
    println!("cargo:rustc-link-arg-bins={}", out.display());
}
