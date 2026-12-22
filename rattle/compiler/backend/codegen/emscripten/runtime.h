// The verdict uses the Linux x86-64 data layout. Keep eight-byte pointer
// slots, narrowing only addresses that refer to this Wasm instance.
#ifdef RATTLE_LIBRARY
#include <stdint.h>
#include <stddef.h>
#define memcpy __builtin_memcpy
#define memmove __builtin_memmove
#define memset __builtin_memset
static _Noreturn void rattle_abort(int kind) { __builtin_trap(); }
#else
#include <emscripten.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

#define F32(x) __builtin_bit_cast(float, (uint32_t)(x))
#define BITS32(x) __builtin_bit_cast(uint32_t, (float)(x))
#define F64(x) __builtin_bit_cast(double, (uint64_t)(x))
#define BITS(x) __builtin_bit_cast(uint64_t, (double)(x))
#define PTR(x) ((uint64_t)(uintptr_t)(x))
#define P(x) ((uint8_t *)(uintptr_t)(x))
#define GET(T, p, offset) ({ T tmp; memcpy(&tmp, P(p)+(offset), sizeof(T)); tmp; })
#define PUT(T, p, offset, x) do { T tmp = (x); memcpy(P(p)+(offset), &tmp, sizeof(T)); } while (0)

#ifndef RATTLE_LIBRARY
static uint64_t map_pages(uint64_t bytes) {
    if (bytes == 0 || bytes > SIZE_MAX) return 0;
    void *p = NULL;
    if (posix_memalign(&p, 4096, bytes)) return 0;
    return PTR(memset(p, 0, bytes));
}

static int unmap_pages(uint64_t ptr, uint64_t bytes) {
    free(P(ptr));
    return 0;
}

static uint64_t remap_pages(uint64_t ptr, uint64_t before, uint64_t after) {
    uint64_t fresh = map_pages(after);
    if (fresh) {
        memcpy(P(fresh), P(ptr), before < after ? before : after);
        free(P(ptr));
    }
    return fresh;
}

// There is no second thread that could release a contended lock.
static int wait_single_thread(uint64_t ptr, uint32_t expected, ...) {
    if (GET(uint32_t, ptr, 0) == expected) __builtin_trap();
    return 0;
}

#ifdef RATTLE_STANDALONE
#include "standalone.h"
#else
static _Noreturn void rattle_abort(int kind) { __builtin_trap(); }

static int64_t result(int n) {
    if (n >= 0) return n;
    switch (errno) {
        case ENOENT: return -2;
        case EINTR: return -4;
        case EBADF: return -9;
        case EAGAIN: return -11;
        case ENOMEM: return -12;
        case EACCES: return -13;
        case EEXIST: return -17;
        case EISDIR: return -21;
        case EINVAL: return -22;
        case ENOSPC: return -28;
        case EPIPE: return -32;
        case ECONNRESET: return -104;
        default: return -5;
    }
}

// Optional, per-instance tracing at the libc boundary. Never copy user data.
EM_JS(void, observe, (const char *call, int fd, int rc, const char *path, const char *to), {
    if (Module['record']) Module['record'](UTF8ToString(call), fd, rc,
        path ? UTF8ToString(path) : "", to ? UTF8ToString(to) : "");
});

static int64_t observed(const char *call, int fd, int rc) {
    int64_t status = result(rc);
    observe(call, fd, status, NULL, NULL);
    return status;
}

// The host mounts one working directory per object. Only leaf names are allowed.
static int leaf(int dir, uint64_t ptr, uint64_t len) {
    const char *s = (const char *)P(ptr);
    return dir == -100 && len >= 2 && len <= 256 && !s[len-1] &&
           strnlen(s, len) == len-1 && !strpbrk(s, "/\\") && strcmp(s, ".") && strcmp(s, "..");
}

static int64_t sys_openat(int dir, uint64_t path, int flags, int mode, uint64_t len) {
    if (!leaf(dir, path, len)) return -13;
    if (flags & ~(O_ACCMODE|O_CREAT|O_EXCL|O_TRUNC|O_APPEND|O_CLOEXEC|O_NOCTTY)) return -22;
    int64_t fd = result(open((char *)P(path), flags, mode));
    observe("open", -1, fd, (char *)P(path), NULL);
    return fd;
}

static int64_t sys_renameat2(int src, uint64_t a, int dst, uint64_t b, int flags,
                             uint64_t alen, uint64_t blen) {
    if (flags) return -22;
    if (!leaf(src, a, alen) || !leaf(dst, b, blen)) return -13;
    int64_t rc = result(rename((char *)P(a), (char *)P(b)));
    observe("rename", -1, rc, (char *)P(a), (char *)P(b));
    return rc;
}

static int64_t sys_close(int fd) { return observed("close", fd, close(fd)); }
static int64_t sys_fsync(int fd) { return observed("fsync", fd, fsync(fd)); }
static int64_t sys_write(int fd, uint64_t p, size_t n) { return observed("write", fd, write(fd, P(p), n)); }
static int64_t sys_report(uint64_t p, size_t n) { return sys_write(2, p, n); }

static int64_t sys_socket(int domain, int type, int proto) {
    if (domain != AF_INET || (type & ~SOCK_CLOEXEC) != SOCK_STREAM) return -97;
    return observed("socket", -1, socket(domain, SOCK_STREAM, proto));
}

static int64_t sys_setsockopt_reuseaddr(int fd, int level, int opt, uint64_t p, int len) {
    return result(setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, P(p), len));
}

static int64_t sys_bind(int fd, uint64_t addr, int len) {
    return observed("bind", fd, bind(fd, (struct sockaddr *)P(addr), len));
}

static int64_t sys_listen(int fd, int backlog) { return observed("listen", fd, listen(fd, backlog)); }

static int64_t sys_ioctl_fionbio(int fd, int op, uint64_t p) {
    if (op != 0x5421 || !p) return -22;
    int enabled = GET(int, p, 0);
    return result(ioctl(fd, FIONBIO, &enabled));
}

static int64_t sys_epoll_create1(int flags) {
    return observed("epoll_create1", -1, epoll_create1(flags));
}

// The x86-64 verdict uses packed 12-byte events. Emscripten's libc may
// align the opaque data field differently, so marshal it in both directions.
static int64_t sys_epoll_ctl_add(int queue, int op, int fd, uint64_t p) {
    if (op != EPOLL_CTL_ADD || !p) return -22;
    struct epoll_event event = { .events = GET(uint32_t, p, 0) };
    event.data.u64 = GET(uint64_t, p, 4);
    return observed("epoll_ctl", fd, epoll_ctl(queue, op, fd, &event));
}

static int64_t sys_epoll_wait(int queue, uint64_t p, int max, int timeout) {
    if (max <= 0) return -22;
    struct epoll_event events[16];
    observe("epoll_wait", queue, 0, NULL, NULL);
    int n = epoll_wait(queue, events, max < 16 ? max : 16, timeout);
    for (int i = 0; i < n; i++) {
        PUT(uint32_t, p, 12*i, events[i].events);
        PUT(uint64_t, p, 12*i+4, events[i].data.u64);
    }
    return observed("ready", queue, n);
}

// The Emscripten driver parks this stack via JSPI until a descriptor is ready.
// A stalled peer cannot keep a session alive indefinitely.
static int64_t ready(int fd, uint32_t events) {
    int queue = epoll_create1(0);
    if (queue < 0) return result(-1);
    struct epoll_event event = { .events = events };
    int n = epoll_ctl(queue, EPOLL_CTL_ADD, fd, &event);
    if (!n) {
        observe("epoll_wait", fd, 0, NULL, NULL);
        n = epoll_wait(queue, &event, 1, 15000);
        observe("ready", fd, n, NULL, NULL);
    }
    int64_t status = n > 0 ? 0 : n == 0 ? -110 : result(-1);
    close(queue);
    return status;
}

static int64_t sys_accept4(int fd, uint64_t addr, uint64_t len, int flags) {
    int client = accept(fd, (struct sockaddr *)P(addr), (socklen_t *)P(len));
    if (client < 0 && errno == EAGAIN) {
        int64_t status = ready(fd, EPOLLIN);
        if (status) return status;
        client = accept(fd, (struct sockaddr *)P(addr), (socklen_t *)P(len));
    }
    observe("accept", fd, client, NULL, NULL);
    if (client < 0) return result(client);
    struct linger flush = { 1, 1 };
    setsockopt(client, SOL_SOCKET, SO_LINGER, &flush, sizeof flush);
    return client;
}

static int64_t sys_read(int fd, uint64_t p, size_t n) {
    for (;;) {
        int count = read(fd, P(p), n);
        if (count >= 0 || errno != EAGAIN || (fcntl(fd, F_GETFL) & O_NONBLOCK)) return observed("read", fd, count);
        int64_t status = ready(fd, EPOLLIN);
        if (status) return status;
    }
}

// No yield between creation and rename. Wait for the DO storage commit before
// a reply escapes the object, and yield to other sessions on busy connections.
EM_ASYNC_JS(void, before_send, (), { await Module['beforeSend'](); });

static int64_t sys_sendto(int fd, uint64_t p, size_t n, int flags, uint64_t addr, int len) {
    if (addr || len) return -22;
    before_send();
    for (;;) {
        int count = send(fd, P(p), n, 0);
        if (count >= 0 || errno != EAGAIN || (fcntl(fd, F_GETFL) & O_NONBLOCK)) return observed("send", fd, count);
        int64_t status = ready(fd, EPOLLOUT);
        if (status) return status;
    }
}
#endif

// Linux open(path, flags, mode) is openat(AT_FDCWD, ...). The guest passes
// directory descriptors in a zero-extended 32-bit slot, including -100.
static int64_t sys_open(uint64_t path, uint64_t flags, uint64_t mode, uint64_t len) {
    const uint32_t cwd = (uint32_t)-100;
    return sys_openat(cwd, path, flags, mode, len);
}
#endif

// A lossless Rattle f64-to-integer cast excludes negative zero and values
// beyond the consecutive integers. Check the interval before any C cast.
static double exact_integer(double value, double min, double limit) {
    if (!(value >= min && value < limit) || __builtin_fabs(value) > 0x1p53 ||
        __builtin_trunc(value) != value || (value == 0 && __builtin_signbit(value))) {
        __builtin_trap();
    }
    return value;
}
