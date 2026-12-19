#include <emscripten.h>
#include <errno.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/socket.h>
#include <sys/uio.h>
#include <time.h>
#include <unistd.h>

#define EXPOSE EMSCRIPTEN_KEEPALIVE int64_t
#define GUEST_CWD 4294967196ULL

EM_JS(void, copy_in, (void *dest, uint64_t src, size_t size), {
    HEAPU8.set(new Uint8Array(Module['guest'].buffer, Number(src), size), dest);
});

EM_JS(void, copy_out, (uint64_t dest, const void *src, size_t size), {
    new Uint8Array(Module['guest'].buffer, Number(dest), size).set(HEAPU8.subarray(src, src + size));
});

static int64_t linux_result(int result) {
    if (result >= 0) return result;
    switch (errno) {
        case EPERM: return -1;
        case ENOENT: return -2;
        case EINTR: return -4;
        case EBADF: return -9;
        case EAGAIN: return -11;
        case ENOMEM: return -12;
        case EACCES: return -13;
        case EEXIST: return -17;
        case ENOTDIR: return -20;
        case EISDIR: return -21;
        case EINVAL: return -22;
        case EMFILE: return -24;
        case EFBIG: return -27;
        case ENOSPC: return -28;
        case EROFS: return -30;
        case EPIPE: return -32;
        case ECONNREFUSED: return -111;
        default: return -5;
    }
}

static int path(char *name, uint64_t dir, uint64_t ptr, uint64_t size) {
    if (dir != GUEST_CWD || size < 2 || size > 4096) return -13;
    copy_in(name, ptr, size);
    if (name[size - 1] || strlen(name) != size - 1) return -22;
    if (name[0] == '/') return -2;
    if (strpbrk(name, "/\\") || !strcmp(name, ".") || !strcmp(name, "..")) return -13;
    return 0;
}

EXPOSE sys_openat(uint64_t dir, uint64_t ptr, uint64_t flags, uint64_t mode, uint64_t size) {
    char name[4096];
    int error = path(name, dir, ptr, size);
    if (error) return error;
    if (flags & ~(uint64_t)(3 | O_CREAT | O_EXCL | O_NOCTTY | O_TRUNC | O_APPEND | O_CLOEXEC)) return -22;
    return linux_result(open(name, flags, (int)mode));
}

EXPOSE sys_renameat2(uint64_t from_dir, uint64_t from, uint64_t to_dir, uint64_t to,
                     uint64_t flags, uint64_t from_size, uint64_t to_size) {
    char source[4096], target[4096];
    if (flags) return -22;
    int error = path(source, from_dir, from, from_size);
    if (!error) error = path(target, to_dir, to, to_size);
    return error ? error : linux_result(rename(source, target));
}

EXPOSE sys_unlinkat(uint64_t dir, uint64_t ptr, uint64_t flags, uint64_t size) {
    char name[4096];
    if (flags) return -22;
    int error = path(name, dir, ptr, size);
    return error ? error : linux_result(unlink(name));
}

EXPOSE sys_clock_gettime(uint64_t clock, uint64_t ptr) {
    if (clock > 1) return -22;
    struct timespec time;
    if (clock_gettime(clock ? CLOCK_MONOTONIC : CLOCK_REALTIME, &time)) return linux_result(-1);
    int64_t fields[] = {time.tv_sec, time.tv_nsec};
    copy_out(ptr, fields, sizeof(fields));
    return 0;
}

EXPOSE sys_fstat(uint64_t fd, uint64_t ptr) {
    struct stat info;
    if (fstat(fd, &info)) return linux_result(-1);
    uint64_t fields[18] = {
        info.st_dev, info.st_ino, info.st_nlink, info.st_mode | ((uint64_t)info.st_uid << 32),
        info.st_gid, info.st_rdev, info.st_size, info.st_blksize, info.st_blocks,
        info.st_atim.tv_sec, info.st_atim.tv_nsec, info.st_mtim.tv_sec, info.st_mtim.tv_nsec,
        info.st_ctim.tv_sec, info.st_ctim.tv_nsec,
    };
    copy_out(ptr, fields, sizeof(fields));
    return 0;
}

EXPOSE sys_ftruncate(uint64_t fd, int64_t size) { return linux_result(ftruncate(fd, size)); }
EXPOSE sys_fsync(uint64_t fd) { return linux_result(fsync(fd)); }
EXPOSE sys_close(uint64_t fd) { return linux_result(close(fd)); }

static unsigned char buffer[65536];

EXPOSE sys_read(uint64_t fd, uint64_t ptr, uint64_t size) {
    int count = read(fd, buffer, size < sizeof(buffer) ? size : sizeof(buffer));
    if (count > 0) copy_out(ptr, buffer, count);
    return linux_result(count);
}

EXPOSE sys_write(uint64_t fd, uint64_t ptr, uint64_t size) {
    size_t count = size < sizeof(buffer) ? size : sizeof(buffer);
    copy_in(buffer, ptr, count);
    return linux_result(write(fd, buffer, count));
}

static int64_t transfer(int fd, uint64_t ptr, uint64_t count, int writing) {
    if (count > 1024) return -22;
    uint64_t guest[1024][2];
    struct iovec vectors[1024];
    copy_in(guest, ptr, count * sizeof(guest[0]));
    size_t used = 0;
    int entries = 0;
    while (entries < count && used < sizeof(buffer)) {
        size_t left = sizeof(buffer) - used;
        size_t size = guest[entries][1] < left ? guest[entries][1] : left;
        vectors[entries] = (struct iovec){ buffer + used, size };
        if (writing && size) copy_in(buffer + used, guest[entries][0], size);
        used += size;
        entries++;
    }
    if (writing) return linux_result(writev(fd, vectors, entries));
    int result = readv(fd, vectors, entries);
    if (result < 0) return linux_result(result);
    size_t left = result;
    for (int index = 0; index < entries && left; index++) {
        size_t size = vectors[index].iov_len < left ? vectors[index].iov_len : left;
        if (size) copy_out(guest[index][0], vectors[index].iov_base, size);
        left -= size;
    }
    return result;
}

EXPOSE sys_readv(uint64_t fd, uint64_t ptr, uint64_t count) { return transfer(fd, ptr, count, 0); }
EXPOSE sys_writev(uint64_t fd, uint64_t ptr, uint64_t count) { return transfer(fd, ptr, count, 1); }

EXPOSE sys_report(uint64_t ptr, uint64_t size) { return size; }

EXPOSE sys_socket(uint64_t domain, uint64_t type, uint64_t protocol) {
    if (domain != 2 || (type & ~(uint64_t)O_CLOEXEC) != 1 || protocol != 0) return -22;
    return linux_result(socket(AF_INET, SOCK_STREAM, 0));
}

EM_JS(int, loopback_port, (), { return Module['loopbackPort'] || 0; });

EM_ASYNC_JS(int, connected, (int fd), {
    const socket = SOCKFS.getSocket(fd).connection;
    if (!socket.connecting) return socket.destroyed ? -111 : 0;
    return await new Promise(resolve => {
        socket.once('connect', () => resolve(0));
        socket.once('error', () => resolve(-111));
    });
});

EXPOSE sys_connect(uint64_t fd, uint64_t ptr, uint64_t size) {
    struct sockaddr_in peer;
    if (size != sizeof(peer)) return -22;
    copy_in(&peer, ptr, size);
    int port = loopback_port();
    if (peer.sin_family != AF_INET || peer.sin_addr.s_addr != htonl(INADDR_LOOPBACK) ||
        peer.sin_port != htons(7) || port < 1 || port > 65535) return -13;
    peer.sin_port = htons(port);
    if (connect(fd, (struct sockaddr *)&peer, sizeof(peer))) return linux_result(-1);
    return connected(fd);
}

EXPOSE sys_sendto(uint64_t fd, uint64_t ptr, uint64_t size, uint64_t flags, uint64_t dest, uint64_t len) {
    if (dest || len || (flags & ~16384ULL)) return -22;
    size_t count = size < sizeof(buffer) ? size : sizeof(buffer);
    copy_in(buffer, ptr, count);
    return linux_result(send(fd, buffer, count, MSG_NOSIGNAL));
}

EXPOSE sys_nanosleep(uint64_t ptr, uint64_t remaining) {
    int64_t time[2];
    copy_in(time, ptr, sizeof(time));
    if (time[0] < 0 || time[0] > 60 || time[1] < 0 || time[1] >= 1000000000) return -22;
    emscripten_sleep(time[0] * 1000 + (time[1] + 999999) / 1000000);
    return 0;
}
