# Changelog

## [Unreleased]

- `/learn stop` stops at once: it kills the job's running pi processes, including
  children that escaped their process group. Quitting pi stops a running job the same way.
- Built on Effect v4 (`effect`, `@effect/platform-node`): the first runtime dependencies.
- Applying a change that would replace your own files (for example an extension with the
  same name) is refused before anything is written, and the message names the files.
  Before, the apply stopped halfway. Editors now also get this check, so such a change is
  not proposed.
- After `/tree`, `/learn` learns from the conversation on the active branch only. Edits made
  on a branch you left are still undone when the folder's starting state is rebuilt,
  because they changed the files.
- The check for grader material now reads every file in a model's workspace. Before, it
  skipped files of 5 MB or more.
- `/learn undo` also removes the empty folders that the apply created (for example
  `skills/`). Empty folders that you had before the apply stay. A backup made by 0.1.0
  does not record which folders the apply created, so for those undo removes every empty
  folder on the paths the apply touched.
- With `--verify`, the number of runs that `/learn` shows when it starts is now a true
  maximum. Before, it left out the library test when the library was empty at the start,
  although the job's own tasks can add the entries that the test needs.
- A `models.json` or `settings.json` in your pi config that is not valid now stops `/learn`
  when it starts, and the message names the file. Before, the job failed later with a bare
  JSON error.
- `/learn undo`, `/learn stop`, `/learn help` and `/learn model` run with one Enter. Before,
  the first Enter only accepted the completion menu.

## [0.1.0] - 2026-11-19

First release.

- `/learn`: learns from the session you're in, in the background, and asks before
  applying. The folder's starting state is saved when each session starts, or rebuilt
  for older sessions, so the work can be replayed from where it began. Live progress:
  current step, a checklist of steps, elapsed time.
- `/learn <task-folder>...` learns from task folders instead. `--verify <dir>` measures
  the proposal on held-out task folders (alternating arms, permutation tests) before
  you decide.
- `/learn undo` restores the backup taken before the last apply. `/learn stop` cancels
  a running job.
- An evolving experience library, the paper's harnessing-level recursion. Entries are
  reused selectively and re-verified. Every reuse is tracked (cited, provenance, survived
  probes). Reused entries are revised with new evidence, and contradicted or superseded
  ones are retired. Each report shows how the improvement process learned, and
  `--verify` runs the w/o-library ablation on held-out tasks.
- Per-provider request limit, enforced by a local proxy for every pi process the tool
  starts, subagents included. Asked on first use; defaults to 1 for local servers.
- Validator for structure, portability, scripts and generality, plus an evidence gate on
  the consolidated overlay.
