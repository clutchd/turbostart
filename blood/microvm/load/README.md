# Local CPU load for wake benchmarks

Build in this directory with Blood 0.0.19 on Linux. Run one foreground process per logical CPU, with up to four processes for the local wake lab.

```sh
blood test --release
blood build contention.main --release -o cpu-load
taskset -c 2 ./cpu-load 30 60
```

This example requests 60% duty on CPU 2 for 30 seconds. Use a CPU allowed by the current affinity mask. Each process requires one pinned CPU, a whole number of seconds from 1 to 120 and a duty percentage from 1 to 100. It spawns no children and changes no scheduling policy.

The loop spins during the requested fraction of each 10 ms interval and sleeps for the rest. Missed intervals expire to avoid bursts. The OS can give the process less CPU under load. Calculate actual duty from the final stderr line as `100 × cpu_us / wall_us`.

Compare runs with the same background workers pinned to the same CPUs. Place the VMM and read workers on overlapping CPUs for one run and a separate set of equally capable CPUs for the next. Count only trials whose complete wake overlaps the load interval. Record all misses and include time spent waiting for a free wake slot.
