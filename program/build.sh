#!/usr/bin/env bash
# Rust, SBPFv3 (the only version mainnet accepts for new programs), core rebuilt without panic messages. Writes ../engine.so
set -e; cd "$(dirname "$0")"
RUSTC_BOOTSTRAP=1 RUSTFLAGS="-Zlocation-detail=none" cargo +solana build --release --target sbpfv3-solana-solana -Zbuild-std=core,alloc,compiler_builtins -Zbuild-std-features=panic_immediate_abort --target-dir "${TARGET:-target}"
cp "${TARGET:-target}"/sbpfv3-solana-solana/release/*.so ../engine.so; ls -l ../engine.so
