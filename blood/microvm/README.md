# Local T3 microVM wake lab

Can a sleeping T3 server release all its VM memory and answer a real request within 100 ms at p95? This standalone lab runs a Blood controller and guest probe with unmodified T3 Code 0.1.16, Firecracker 1.19.0 and Linux 6.18.65. It uses a disposable VM with one vCPU, 1 GiB RAM, a read-only root, a temporary home and no external network interface.

## Run

Use an unprivileged Linux x86_64 account with read/write access to KVM, a local NVMe directory with 4 GiB free, and a 4 KiB page size. The host needs Blood 0.0.19 and its native toolchain, Bash, curl, GNU coreutils and tar, libarchive's bsdtar, binutils, glibc, e2fsprogs and util-linux including setpriv. The controller reads the page map of its own child. Run from the repository root.

```sh
blood/microvm/run.sh all 100 > wake.csv
blood/microvm/run.sh cold 100 fresh > reconnect.csv
```

Each invocation builds a new fixture, verifies pinned downloads and removes the private run directory on exit. Set `WAKE_DIR` to choose a local filesystem instead of the user cache. On Btrfs the runner sets NOCOW on its new scratch directory to avoid compressed checkpoint reads. It never changes global cache settings. For a targeted run, choose `all|warm|cold|lazy`, 1–250 attempts per case, then `both|fresh|saved`. To check the two Blood packages separately, run `blood test --release` in each of `host` and `guest`.

## What counts

1. The guest starts T3 as UID 1000, checks its version and environment ID, and issues a disposable 20-minute session scoped to `orchestration:read`. The controller checks a live response, pauses the VM, writes a full checkpoint and reaps the VMM.
2. Before sleep, the controller rehearses each optimized path once on a disposable restore. It reads only page-presence bits from the VMM's Linux pagemap to build a list of RAM file ranges. Adjacent pages are grouped into hints up to 1 MiB. Preparation time and hinted sizes go to stderr.
3. Every trial starts a **new Firecracker process**. Timing begins immediately before launch. For the optimized path, Blood requests the profiled ranges in parallel with restoring the VM. That I/O is inside the timer. The controller sends a new challenge over the virtual serial port. The guest uses that ID in a real `server.probe` RPC and checks the success result and server timestamp. The controller verifies the challenge, guest and environment before stopping the timer. Any failed check aborts the run.
4. Each series reports nearest-rank percentiles, maximum and count strictly below 100 ms. CSV columns give host time to the resume acknowledgement, guest time for the connection and RPC, and host total in microseconds. The total includes serial transport and joining the prefetch tasks. Stopping the VM and preparing the next trial happen outside the timer.

| Mode | Host file pages before the timer | Explicit read-ahead |
| ---- | -------------------------------- | ------------------- |
| warm | Cache retained after snapshot    | No                  |
| cold | Evicted and checked              | Yes                 |
| lazy | Evicted and checked              | No                  |

Both disk-cold modes require `mincore` to report zero resident pages for the private RAM, VM state, root filesystem, Firecracker and kernel files. Host metadata and device caches remain available. Each fresh probe requests a new T3 ticket and opens a new loopback WebSocket using the saved session. Each saved probe uses the authenticated loopback socket restored inside the guest. Both send a new RPC.

## Concurrent restores

Use the same wrapper to run one to eight separate guests on a Linux host with `/usr/bin/taskset`. The first CPU list gives one logical CPU per VM. The optional second list runs one [Blood load process](load/README.md) per CPU at 95% requested duty, for up to 120 seconds. Use distinct physical cores where available. Reserve about 2 GiB of scratch disk per guest in addition to the base fixture.

```sh
# Four guests, 25 bursts per policy, with four other CPUs busy.
taskset -c 0-7 blood/microvm/run.sh fleet 25 fresh 4,5,6,7 0,1,2,3 > fresh.csv
taskset -c 0-7 blood/microvm/run.sh fleet 25 saved 4,5,6,7 0,1,2,3 > saved.csv
# Two guests without synthetic load.
taskset -c 0-7 blood/microvm/run.sh fleet 10 fresh 4,5 > pair.csv
```

To measure contention with no spare cores, use the same CPU list twice. Compare with `WAKE_LOAD_NICE=15` to lower the priority of the synthetic load only.

```sh
taskset -c 0-3 blood/microvm/run.sh fleet 25 fresh 0,1,2,3 0,1,2,3 > busy.csv
WAKE_LOAD_NICE=15 taskset -c 0-3 blood/microvm/run.sh fleet 25 fresh 0,1,2,3 0,1,2,3 > lower-priority.csv
```

Use only CPU numbers already allowed for the process and match the outer affinity mask to the CPU lists. Each guest has its own file inodes, VM, boot identifier, T3 environment, authentication state and checkpoint. A duplicate boot or environment aborts the run. The controller rotates policy order and measures the same guests in each burst.

- **shared** uses the original profile taken while checkpoint files were cached. It starts Firecracker on any CPU in the controller mask.
- **compact** profiles again with all files evicted to reduce read-ahead. It pins each Firecracker process and its threads to its assigned CPU. Linux can still schedule other processes there. Both this and the shared baseline check for zero resident file pages immediately before the burst.
- **standby** uses compact scheduling and keeps a limited subset of snapshot pages cached. The test rebuilds that state from disk before each burst. The cap is 128 MiB per VM and 512 MiB across the batch. These pages are reclaimable. A miss falls back to disk. All three policies start with no running guest or VMM.

Every guest in a burst uses the same arrival timestamp. `queue_us` measures delay to launch, `resume_us` and `total_us` include queue time. `guest_rpc_us` is measured inside the guest. Take the maximum total for each trial and policy to measure when the entire burst finished. `cached_bytes` records pre-wake snapshot residency and `batch_fill_us` records the batch cache setup time outside the wake timer, repeated on each row in the batch. Use only complete successful runs and shorten the run if the load fixture expires.

These tests compare complete policies. They do not isolate the effects of CPU affinity and the smaller read profile. They cover synchronized local requests to idle T3 servers, with no claim about active agents, cross-host failover or the number of subscribers a production host can handle.

## Boundaries

This tests local snapshot restoration. Initial boot, capture, profiling, external networking, TLS, routing and an actual phone or desktop client are separate costs. The controller stays up. The guest state is reset to the same checkpoint for each measurement.

Use only disposable data. A checkpoint contains live credentials and copies of guest randomness. Replaying one can duplicate events and credentials. The fixture has no provider accounts, persistent user data or external connectivity. Firecracker runs under the invoking user without a production jailer. Do not use the lab to launch customer workloads. A hosted version needs a single active owner per VM, isolated storage and networking, crash recovery, and verification that a real client reconnects after long sleeps.

For a file-based move from Sprites, see the [migration rehearsal and cutover design](migration.md).
