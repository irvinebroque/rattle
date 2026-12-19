// JSPI saves the Wasm call frames. Each job also owns a C stack in linear
// memory and a zero-initialized copy of the program's thread-local storage.
#ifndef RATTLE_STANDALONE
#error Rattle threads require the standalone JSPI host
#endif

#define THREAD_IMPORT(name) __attribute__((import_module("threads"), import_name(name)))
THREAD_IMPORT("spawn") void enqueue(uint64_t entry, uint64_t arg, uintptr_t base, uintptr_t top);
THREAD_IMPORT("yield") void yield_thread(void);
THREAD_IMPORT("wait") void park(uintptr_t word, uint64_t timeout);
THREAD_IMPORT("wake") void unpark(uintptr_t word, uint32_t count);
#undef THREAD_IMPORT

static struct thread_locals initial;
static struct thread_locals *volatile current = &initial;
#define TLS(name) (current->name)

static uint32_t budget = 1024;
static void TICK(void) {
    if (--budget == 0) {
        budget = 1024;
        yield_thread();
    }
}

static uint8_t rattle_spawn(uint64_t entry, uint64_t arg, uint64_t stack) {
    const size_t locals = (sizeof(struct thread_locals) + 15) & ~(size_t)15;
    if (stack < 524288) stack = 524288;
    if (stack > SIZE_MAX - locals - 15) return 0;
    size_t bytes = locals + ((stack + 15) & ~15ULL);
    void *base = NULL;
    if (posix_memalign(&base, _Alignof(struct thread_locals) > 16 ? _Alignof(struct thread_locals) : 16, bytes)) return 0;
    memset(base, 0, locals);
    enqueue(entry, arg, (uintptr_t)base, (uintptr_t)base + bytes);
    return 1;
}

static int rattle_wait(uint64_t word, uint32_t expected, uint64_t timeout) {
    if (GET(uint32_t, word, 0) == expected && timeout) park((uintptr_t)word, timeout);
    return 0;
}

static int rattle_wake(uint64_t word, uint32_t count) {
    unpark((uintptr_t)word, count);
    return 0;
}

__attribute__((export_name("rattle_select")))
void select_thread(struct thread_locals *base) {
    current = base ? base : &initial;
}

__attribute__((export_name("rattle_entry")))
void run_thread(uint64_t entry, uint64_t argument) {
    ((uint8_t (*)(uint64_t))(uintptr_t)entry)(argument);
}

__attribute__((export_name("rattle_release")))
void release_thread(void *base) {
    free(base);
}
