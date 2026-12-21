fn main() {
    tauri_build::build();
    if std::env::var("CARGO_CFG_TARGET_OS").unwrap() != "macos" {
        return;
    }
    let out = std::env::var("OUT_DIR").unwrap();
    let arch = match std::env::var("CARGO_CFG_TARGET_ARCH").unwrap().as_str() {
        "aarch64" => "arm64",
        "x86_64" => "x86_64",
        _ => panic!("Unsupported macOS architecture"),
    };
    println!("cargo:rerun-if-changed=Enclave.swift");
    assert!(std::process::Command::new("xcrun")
        .args([
            "swiftc",
            "-target",
            &format!("{arch}-apple-macos13"),
            "-parse-as-library",
            "-emit-library",
            "-static",
            "Enclave.swift",
            "-o",
            &format!("{out}/libenclave.a")
        ])
        .status()
        .unwrap()
        .success());
    println!("cargo:rustc-link-search=native={out}");
    println!("cargo:rustc-link-search=native=/usr/lib/swift");
    println!("cargo:rustc-link-lib=static=enclave");
    for framework in ["Foundation", "CryptoKit", "Security", "LocalAuthentication"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
}
