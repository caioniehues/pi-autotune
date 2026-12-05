# Effect v4 for all effectful code

pi-autotune does long-running, cancellable and concurrent work, and it runs child processes and a local proxy. We write all of its effectful code in Effect v4 to get interruption (`/learn stop`), scoped cleanup, typed errors and Schema decoding. Pure functions stay plain TypeScript. We accept the first runtime dependency (about 86 MB unpacked, installed into each user's pi) and that every contributor must know Effect.

## Considered Options

- **Plain TypeScript with `AbortSignal`**: the original code. Cancellation and cleanup had to be threaded by hand through every call (`checkAbort()`, `finally` blocks, signal parameters).
- **Effect in some modules only**: rejected because it gives two styles in one repo and promise bridges at every seam.
