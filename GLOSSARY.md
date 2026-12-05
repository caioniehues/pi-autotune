# pi-autotune

pi-autotune improves the harness around a frozen model in pi. It replays a user's task, studies the runs, and proposes one change to the user's pi.

## Language

### Models and runs

**Job**:
One invocation of `/learn`, from the first **run** to the question "Apply these changes to your pi?".
_Avoid_: learn run, session (for a job)

**Run**:
One pi session of the **worker** on one task under one **overlay**: the reference run, a probe, the check run or a verify run.
_Avoid_: rollout (for the run itself; a rollout is its transcript), execution

**Worker**:
The model being improved. It runs tasks under the user's pi plus an **overlay**.
_Avoid_: subject, agent model

**Improver**:
The model that studies the runs and writes **overlays** and **library entries**.
_Avoid_: editor model, teacher

**Improver session**:
One pi session on the **improver**. **Editors** and the **reflector** are improver sessions.
_Avoid_: editor session (for the reflector)

### Improver sessions

**Editor**:
An **improver session** that edits an **overlay**: the invariant editor, the domain editor, the **composer** and the **consolidator**.
_Avoid_: proposer (for the composer or the consolidator)

**Composer**:
The **editor** that keeps, revises or drops candidate edits for one task, citing moments in the runs.

**Consolidator**:
The **editor** that merges the **library** into the one **overlay** the user is asked to install.

**Reflector**:
The **improver session** that writes a task's **library entry** and revises the entries the task reused. It does not edit an **overlay**.
_Avoid_: editor

### Harness

**Overlay**:
The part of the user's pi that pi-autotune owns: a marked block in `APPEND_SYSTEM.md`, skills, skill scripts and extensions.
_Avoid_: patch, harness diff

**Library**:
The persistent set of **library entries** that every later improvement reads.
_Avoid_: memory, knowledge base

**Library entry**:
The **overlay** adopted for one task, with the lessons and run evidence behind it.
_Avoid_: experience (for the whole entry)
