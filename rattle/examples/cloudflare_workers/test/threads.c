// Exercise the standalone ABI directly so the test can force a specific
// interleaving, including cases a checked Rattle program would rule out.
#include "runtime.h"
struct thread_locals { _Alignas(16) uint64_t number; };
#include "threads.h"

static volatile uint32_t arrived, word, left, total;

static uint8_t waiter(uint64_t arg) {
    if (TLS(number)) rattle_abort(1);
    TLS(number) = arg;
    volatile uint64_t local[2] = {arg, arg * 2};
    ++arrived;
    rattle_wait(PTR(&word), 0, UINT64_MAX);
    if (local[1] != arg * 2 || TLS(number) != arg) rattle_abort(2);
    ++left;
    total += arg;
    return 0;
}

int rattle_main(void) {
    TLS(number) = 100;
    if (!rattle_spawn(PTR(waiter), 5, 0) || !rattle_spawn(PTR(waiter), 9, 0)) return 1;
    while (arrived != 2) TICK();

    uint8_t block;
    if (sys_read(0, PTR(&block), 1) == 1) rattle_wait(PTR(&word), 0, UINT64_MAX);

    rattle_wake(PTR(&word), 1);
    while (!left) TICK();
    if (left != 1) return 2;
    rattle_wake(PTR(&word), UINT32_MAX);
    while (left < 2) TICK();
    // Changed words return immediately. The next wait needs a timer.
    rattle_wait(PTR(&word), 1, UINT64_MAX);
    rattle_wait(PTR(&word), 0, 1000000);
    if (total != 14 || TLS(number) != 100) return 3;
    return 0;
}
