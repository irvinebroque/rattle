#![no_std]

use core::panic::PanicInfo;

#[panic_handler]
fn panic(_: &PanicInfo) -> ! {
    core::arch::wasm32::unreachable()
}

extern "C" {
    fn read(fd: i32, buffer: *mut u8, size: usize) -> isize;
    fn write(fd: i32, buffer: *const u8, size: usize) -> isize;
}

static mut BYTES: [u8; 65536] = [0; 65536];

#[no_mangle]
pub extern "C" fn buffer() -> *mut u8 {
    core::ptr::addr_of_mut!(BYTES).cast()
}

#[no_mangle]
pub extern "C" fn receive(size: usize) -> isize {
    unsafe { read(0, buffer(), size.min(65536)) }
}

#[no_mangle]
pub extern "C" fn send(size: usize) -> isize {
    unsafe { write(1, buffer(), size.min(65536)) }
}

#[no_mangle]
pub extern "C" fn adler() -> i32 {
    let (mut low, mut high) = (1u32, 0u32);
    loop {
        let count = receive(65536);
        if count < 0 { return 1; }
        if count == 0 { break; }
        for &byte in unsafe { core::slice::from_raw_parts(buffer(), count as usize) } {
            low = (low + byte as u32) % 65521;
            high = (high + low) % 65521;
        }
    }
    let digest = (high * 65536 + low).to_be_bytes();
    unsafe { core::ptr::copy_nonoverlapping(digest.as_ptr(), buffer(), digest.len()) };
    if send(4) == 4 { 0 } else { 1 }
}
