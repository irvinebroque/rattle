#![no_std]

use core::panic::PanicInfo;

#[panic_handler]
fn panic(_: &PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

static mut BYTES: [u8; 65536] = [0; 65536];

#[no_mangle]
pub fn input() -> *mut u8 {
    core::ptr::addr_of_mut!(BYTES).cast()
}

#[no_mangle]
pub fn checksum(length: usize) -> u32 {
    assert!(length <= 65536);
    let bytes = unsafe { core::slice::from_raw_parts(input(), length) };
    let (mut low, mut high) = (1u32, 0u32);
    for &byte in bytes {
        low = (low + byte as u32) % 65521;
        high = (high + low) % 65521;
    }
    high * 65536 + low
}
