# Coding standards

Reviewers check a diff against these rules. They are judgement calls. The mechanical rules are checked by `npm run typecheck` (an Effect that is never run) and `npm test` (temp folders only through `test/tmp.ts`; `JSON.parse` only in `util.ts`).

## Effects and files

- **File access is an Effect.** An exported function that reads or writes files returns an `Effect`. Its `node:fs` calls run inside `fsTry` from `src/util.ts`, which turns a throw into a typed `FsError`. Pure functions stay plain TypeScript (ADR 0001).
- **`*Sync` helpers do compound file work inside one `fsTry`.** Keep them in their module. Export one only when another module composes it inside its own `fsTry`, as `readTreeSync` is.
- **Outside files are decoded with Schema.** Anything the program did not just write (pi's config, session files, a grader's output, our own files from an older version) goes through `parseJson` and a `Schema`. Use `Schema.StructWithRest` when the file is written back and unknown keys must survive.

## Errors

- **Each expected failure is a `Schema.TaggedError`** with a `message` that a user can act on, and that names the file or input. `FsError` is only for a failed file-system call. A file that reads but does not decode gets its own error (`ConfigInvalid`, `PiConfigInvalid`).
- **A broken invariant is a defect** (`Effect.die`, `Effect.orDie`): a condition that an earlier step already checked, such as an overlay that `conflicts()` passed. Say in a comment which step checked it. A failed cleanup in a finalizer is a defect too, because a finalizer cannot fail.

## Words

- **Use the GLOSSARY.md terms** in names, comments and messages: job, run, worker, improver, improver session, editor, reflector, overlay, library, library entry. Avoid the terms it lists under _Avoid_.
- **Comments describe the code as it is now.** History and reasons for a change go in the commit message.
