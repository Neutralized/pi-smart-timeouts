# Changelog

## [0.2.0] - 2026-12-04

### Added

- Early return with progress messages: in the TUI and RPC mode, a foreground `bash` command whose timeout is above 180 s returns after 60 s if it is still running and continues as a background job. Until its timeout, a progress message every 60 s (new output size and the last 5 lines) wakes the model; one last message arrives at the timeout, and the exit message follows as before.
- `--smart-timeouts-progress` / `PI_SMART_TIMEOUTS_PROGRESS_S` (interval, default 60, `0` or `off` disables) and `--smart-timeouts-progress-after` / `PI_SMART_TIMEOUTS_PROGRESS_AFTER_S` (threshold, default 180).
- The `bash` description names the progress behaviour when it applies.

### Changed

- Exit messages carry `details.kind: "exit"`; progress messages `kind: "progress"` and `seq`. Delivery tracking and the context deduplication use one key per message instead of one per job, so progress messages and the exit message of a job are kept side by side.
- Escape no longer stops a command after its early return; use `job_kill`.

## [0.1.1] - 2026-12-04

### Added

- Prompt guideline on `bash`: leave the timeout at its default or set it to the expected run time, so a long command reports back early instead of blocking up to the 600 s cap.

## [0.1.0] - 2026-11-24

### Added

- `bash` override built on Pi's own bash tool definition: every command gets a default timeout (120 s) and timeouts are capped (600 s).
- A command still running at its timeout continues as a background job instead of being killed. The call returns the output so far, the job id, the output file and a note that a message arrives when the job exits.
- `run_in_background` parameter on `bash` to start a command as a job at once.
- Exit message with the job id, command, exit code, run time and the last 20 lines of output. It starts a turn when Pi is idle and is steered into the running turn otherwise.
- `job_output`, `job_status` and `job_kill` tools.
- Prompt guidelines on `bash`: background servers and watchers, end the turn to wait for a job, kill a job as soon as its result is no longer needed.
- Running jobs are killed when the session ends.
- Configuration through `--smart-timeouts-default` / `--smart-timeouts-max` and `PI_SMART_TIMEOUTS_DEFAULT_S` / `PI_SMART_TIMEOUTS_MAX_S`.
