// Existing hosts supply the Linux-flavoured system calls as Wasm imports.
// The Rattle convention passes every argument and result in a 64-bit slot.
__attribute__((import_module("rattle"), import_name("abort"), noreturn))
void rattle_abort(int kind);
#define U uint64_t
#define SYSCALL(name, ...) \
    __attribute__((import_module("sys"),import_name(#name))) \
    int64_t sys_##name(__VA_ARGS__)
SYSCALL(read, U,U,U);
SYSCALL(write, U,U,U);
SYSCALL(readv, U,U,U);
SYSCALL(writev, U,U,U);
SYSCALL(report, U,U);
SYSCALL(close, U);
SYSCALL(openat, U,U,U,U,U);
SYSCALL(renameat2, U,U,U,U,U,U,U);
SYSCALL(unlinkat, U,U,U,U);
SYSCALL(fsync, U);
SYSCALL(ftruncate, U,U);
SYSCALL(fstat, U,U);
SYSCALL(clock_gettime, U,U);
SYSCALL(nanosleep, U,U);
SYSCALL(socket, U,U,U);
SYSCALL(setsockopt_reuseaddr, U,U,U,U,U);
SYSCALL(bind, U,U,U);
SYSCALL(listen, U,U);
SYSCALL(accept4, U,U,U,U);
SYSCALL(connect, U,U,U);
SYSCALL(sendto, U,U,U,U,U,U);
#undef U
#undef SYSCALL

int rattle_main(void);
__attribute__((export_name("_start")))
int start(void) { return rattle_main(); }
