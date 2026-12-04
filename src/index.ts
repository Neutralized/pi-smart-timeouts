/**
 * pi-smart-timeouts: Pi's bash tool with Claude Code style long-command handling.
 *
 * A command that outlives its timeout keeps running as a background job instead of being killed.
 * When a job exits, a message enters the conversation and starts a turn if Pi is idle. A command
 * with a long timeout leaves the foreground early and sends a progress message every interval.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createSmartBashTool } from "./bash-tool.ts";
import {
	BUILTIN_PROGRESS_AFTER_S,
	BUILTIN_PROGRESS_S,
	ENV_DEFAULT_TIMEOUT,
	ENV_MAX_TIMEOUT,
	ENV_PROGRESS,
	ENV_PROGRESS_AFTER,
	FLAG_DEFAULT_TIMEOUT,
	FLAG_MAX_TIMEOUT,
	FLAG_PROGRESS,
	FLAG_PROGRESS_AFTER,
	resolveConfig,
	type SmartTimeoutsConfig,
	sameSettings,
} from "./config.ts";
import {
	createJobKillTool,
	createJobOutputTool,
	createJobStatusTool,
	exitMessage,
	progressMessage,
} from "./job-tools.ts";
import { type Job, JobManager } from "./jobs.ts";
import { fileSize } from "./text.ts";

export const CUSTOM_TYPE = "pi-smart-timeouts";
const STATUS_KEY = "pi-smart-timeouts";
const SHUTDOWN_GRACE_MS = 500;
const COMPACTION_POLL_MS = 250;

interface NoticeKeyFields {
	jobId: string;
	/** Missing in sessions written by 0.1.x, which only sent exit messages. */
	kind?: "exit" | "progress";
	seq?: number;
}

interface Notice {
	customType: string;
	content: string;
	display: boolean;
	details: NoticeKeyFields & {
		command: string;
		exitCode?: number | undefined;
		signal?: string | null | undefined;
		durationMs: number;
		outputPath: string;
	};
}

/** Progress state of one job that left the foreground early. */
interface ProgressState {
	timer?: NodeJS.Timeout;
	/** Interval index of the last due tick; the early return is 1. */
	step: number;
	/** Seq of the last progress message handed to deliver(). */
	seq: number;
	/** Output size at the last progress message the model saw (start: at the bash result). */
	baseline: number;
	/** Whether a progress message of the job reached message_end. */
	seen: boolean;
	/** Output size of each progress message handed out and not yet seen, by seq. */
	sizes: Map<number, number>;
}

/** Internal counts for tests. */
export interface SmartTimeoutsProbe {
	/** Scheduled progress timers. */
	progressTimers(): number;
	/** Details of the notices held during a compaction. */
	held(): NoticeKeyFields[];
}

export function noticeKey(details: NoticeKeyFields): string {
	return details.kind === "progress" ? `${details.jobId}:progress:${details.seq}` : `${details.jobId}:exit`;
}

function customDetails(message: unknown): NoticeKeyFields | undefined {
	const m = message as { role?: string; customType?: string; details?: NoticeKeyFields };
	return m.role === "custom" && m.customType === CUSTOM_TYPE && m.details?.jobId ? m.details : undefined;
}

/** Rounds floating-point noise such as 3 * 0.1 for display. */
function roundSeconds(seconds: number): number {
	return Math.round(seconds * 1000) / 1000;
}

export interface SmartTimeoutsOptions {
	/** Directory for job output files. Default: the OS temp directory. */
	outputDir?: string;
	/** Environment to read the settings from. Default: process.env. */
	env?: Record<string, string | undefined>;
	/** Test hook: receives accessors for internal state. */
	probe?: (probe: SmartTimeoutsProbe) => void;
}

export function createSmartTimeouts(options: SmartTimeoutsOptions = {}) {
	return function smartTimeouts(pi: ExtensionAPI): void {
		pi.registerFlag(FLAG_DEFAULT_TIMEOUT, {
			description: `Seconds before a bash command becomes a background job (default 120, env ${ENV_DEFAULT_TIMEOUT})`,
			type: "string",
		});
		pi.registerFlag(FLAG_MAX_TIMEOUT, {
			description: `Maximum bash timeout in seconds (default 600, env ${ENV_MAX_TIMEOUT})`,
			type: "string",
		});
		pi.registerFlag(FLAG_PROGRESS, {
			description: `Seconds between progress messages for long bash commands; 0 or off disables them (default ${BUILTIN_PROGRESS_S}, env ${ENV_PROGRESS})`,
			type: "string",
		});
		pi.registerFlag(FLAG_PROGRESS_AFTER, {
			description: `Bash timeouts above this many seconds get progress messages (default ${BUILTIN_PROGRESS_AFTER_S}, env ${ENV_PROGRESS_AFTER})`,
			type: "string",
		});

		const env = options.env ?? process.env;
		let config: SmartTimeoutsConfig = resolveConfig(env);
		let mode: string | undefined;
		let manager: JobManager | undefined;
		let disposed = false;
		let uiContext: ExtensionContext | undefined;
		/** Notices sent but not yet seen in a message_end event, by noticeKey; `steered` = sent while busy. */
		const undelivered = new Map<string, { notice: Notice; steered: boolean }>();
		/** Notices held back while a compaction runs, which must not overlap a new run. */
		const held: Notice[] = [];
		let compacting = false;
		let pollTimer: NodeJS.Timeout | undefined;
		const progress = new Map<string, ProgressState>();

		const isIdle = () => {
			try {
				return uiContext ? uiContext.isIdle() : true;
			} catch {
				return true;
			}
		};

		const updateStatus = () => {
			if (!uiContext?.hasUI) return;
			const running = manager?.runningCount() ?? 0;
			try {
				uiContext.ui.setStatus(
					STATUS_KEY,
					running > 0 ? `${running} background job${running === 1 ? "" : "s"}` : undefined,
				);
			} catch {
				// stale context
			}
		};

		const onJobExit = (job: Job) => {
			if (disposed) return;
			const notice: Notice = {
				customType: CUSTOM_TYPE,
				content: exitMessage(job),
				display: true,
				details: {
					jobId: job.id,
					kind: "exit",
					command: job.command,
					exitCode: job.exitCode,
					signal: job.signal,
					durationMs: (job.endedAt ?? Date.now()) - job.startedAt,
					outputPath: job.outputPath,
				},
			};
			deliver(notice);
		};

		const send = (notice: Notice) => {
			const key = noticeKey(notice.details);
			undelivered.set(key, { notice, steered: !isIdle() });
			try {
				pi.sendMessage(notice, { triggerTurn: true, deliverAs: "steer" });
			} catch {
				undelivered.delete(key);
			}
		};

		const isRunning = (jobId: string) => {
			const job = manager?.get(jobId);
			return job !== undefined && job.state === "running" && !job.killRequested;
		};

		const flushHeld = () => {
			if (pollTimer) clearInterval(pollTimer);
			pollTimer = undefined;
			if (disposed) return;
			for (const notice of held.splice(0)) {
				if (notice.details.kind === "progress" && !isRunning(notice.details.jobId)) continue;
				send(notice);
			}
		};

		const heldProgressIndex = (jobId: string) =>
			held.findIndex((n) => n.details.kind === "progress" && n.details.jobId === jobId);

		const deliver = (notice: Notice) => {
			if (!compacting) {
				send(notice);
				return;
			}
			if (notice.details.kind === "progress") {
				const index = heldProgressIndex(notice.details.jobId);
				if (index !== -1) held.splice(index, 1);
			}
			held.push(notice);
			// Compaction ends with session_compact or session_compact_failed; isIdle() is the fallback.
			pollTimer ??= setInterval(() => {
				if (!compacting || isIdle()) {
					compacting = false;
					flushHeld();
				}
			}, COMPACTION_POLL_MS);
			pollTimer.unref?.();
		};

		const stopProgress = (jobId: string) => {
			const state = progress.get(jobId);
			if (state?.timer) clearTimeout(state.timer);
			progress.delete(jobId);
		};

		const scheduleTick = (job: Job, state: ProgressState) => {
			const progressS = job.progressS ?? 0;
			const timeoutS = job.timeoutS ?? 0;
			const step = state.step + 1;
			const due = roundSeconds(step * progressS);
			const final = due >= timeoutS;
			const ageS = final ? timeoutS : due;
			const delay = Math.max(0, job.startedAtMono + ageS * 1000 - performance.now());
			state.timer = setTimeout(() => tick(job, state, step, ageS, final), delay);
			state.timer.unref?.();
		};

		const tick = (job: Job, state: ProgressState, step: number, ageS: number, final: boolean) => {
			state.timer = undefined;
			state.step = step;
			if (disposed || progress.get(job.id) !== state || job.state !== "running" || job.killRequested) {
				stopProgress(job.id);
				return;
			}
			// The final message goes out even while the previous one waits for delivery.
			const waiting = state.seq > 0 && undelivered.has(noticeKey({ jobId: job.id, kind: "progress", seq: state.seq }));
			if (final || !waiting) sendProgress(job, state, ageS, final);
			if (final) stopProgress(job.id);
			else scheduleTick(job, state);
		};

		const sendProgress = (job: Job, state: ProgressState, ageS: number, final: boolean) => {
			// A message that replaces a held one keeps its seq.
			const replacing = compacting && heldProgressIndex(job.id) !== -1;
			const seq = replacing ? state.seq : state.seq + 1;
			const size = fileSize(job.outputPath);
			state.seq = seq;
			state.sizes.set(seq, size);
			const point = { sinceProgress: state.seen, ageS, final, newBytes: size - state.baseline };
			deliver({
				customType: CUSTOM_TYPE,
				content: progressMessage(job, point),
				display: true,
				details: {
					jobId: job.id,
					kind: "progress",
					seq,
					command: job.command,
					durationMs: Date.now() - job.startedAt,
					outputPath: job.outputPath,
				},
			});
		};

		const onJobStart = (job: Job) => {
			if (disposed || job.origin !== "progress" || job.progressS === undefined || job.timeoutS === undefined) return;
			const state: ProgressState = {
				step: 1,
				seq: 0,
				baseline: fileSize(job.outputPath),
				seen: false,
				sizes: new Map(),
			};
			progress.set(job.id, state);
			scheduleTick(job, state);
		};

		const onJobEnd = (job: Job) => stopProgress(job.id);

		/** The model saw a progress message: later messages count output from it. */
		const progressSeen = (details: NoticeKeyFields) => {
			const state = progress.get(details.jobId);
			const size = details.seq === undefined ? undefined : state?.sizes.get(details.seq);
			if (!state || size === undefined) return;
			state.baseline = size;
			state.seen = true;
			for (const seq of [...state.sizes.keys()]) if (seq <= (details.seq ?? 0)) state.sizes.delete(seq);
		};

		options.probe?.({
			progressTimers: () => [...progress.values()].filter((state) => state.timer).length,
			held: () => held.map((notice) => ({ ...notice.details })),
		});

		const getManager = () => {
			if (disposed) throw new Error("The session is shutting down");
			manager ??= new JobManager({
				onJobExit,
				onJobStart,
				onJobEnd,
				onChange: updateStatus,
				outputDir: options.outputDir,
			});
			return manager;
		};

		const registerBash = () => {
			pi.registerTool(
				createSmartBashTool({ pi, cwd: process.cwd(), getConfig: () => config, getManager, getMode: () => mode }),
			);
		};

		registerBash();
		const jobDeps = { findManager: () => manager };
		pi.registerTool(createJobOutputTool(jobDeps));
		pi.registerTool(createJobStatusTool(jobDeps));
		pi.registerTool(createJobKillTool(jobDeps));

		pi.on("session_start", async (_event, ctx) => {
			uiContext = ctx;
			const flag = (name: string) => pi.getFlag(name) as string | boolean | undefined;
			const next = resolveConfig(env, {
				defaultTimeout: flag(FLAG_DEFAULT_TIMEOUT),
				maxTimeout: flag(FLAG_MAX_TIMEOUT),
				progress: flag(FLAG_PROGRESS),
				progressAfter: flag(FLAG_PROGRESS_AFTER),
			});
			const nextMode: string | undefined = ctx.mode;
			const changed = !sameSettings(next, config) || nextMode !== mode;
			config = next;
			mode = nextMode;
			if (changed) registerBash();
			for (const warning of next.warnings) {
				if (ctx.hasUI) ctx.ui.notify(`pi-smart-timeouts: ${warning}`, "warning");
				else process.stderr.write(`pi-smart-timeouts: ${warning}\n`);
			}
		});

		pi.on("message_end", async (event) => {
			const details = customDetails(event.message);
			if (!details) return;
			undelivered.delete(noticeKey(details));
			if (details.kind === "progress") progressSeen(details);
		});

		// A progress message still undelivered at a settle was lost (cleared queue, failed send);
		// dropping it lets the job's next tick through. Escape in the TUI clears queued messages:
		// park steered, undelivered exit notices for the next prompt; the context handler drops the
		// copy if the queue kept the original.
		pi.on("agent_settled", async (event) => {
			if (disposed) return;
			for (const [key, entry] of [...undelivered]) {
				if (entry.notice.details.kind === "progress") {
					undelivered.delete(key);
					continue;
				}
				if (!event.aborted || !entry.steered) continue;
				undelivered.delete(key);
				try {
					pi.sendMessage(entry.notice, { deliverAs: "nextTurn" });
				} catch {
					// session gone
				}
			}
		});

		// Each notice reaches the model once. Only exact duplicates go: removing a message the model
		// already saw would change the prompt prefix and defeat the server's prefix cache.
		pi.on("context", async (event) => {
			const seen = new Set<string>();
			let dropped = false;
			const messages = event.messages.filter((m) => {
				const details = customDetails(m);
				if (!details) return true;
				const key = noticeKey(details);
				if (seen.has(key)) {
					dropped = true;
					return false;
				}
				seen.add(key);
				return true;
			});
			return dropped ? { messages } : undefined;
		});

		pi.on("session_before_compact", async () => {
			compacting = true;
		});
		pi.on("session_compact", async () => {
			compacting = false;
			flushHeld();
		});
		pi.on("session_compact_failed", async () => {
			compacting = false;
			flushHeld();
		});

		pi.on("session_shutdown", async () => {
			if (disposed) return;
			disposed = true;
			for (const jobId of [...progress.keys()]) stopProgress(jobId);
			undelivered.clear();
			held.length = 0;
			if (pollTimer) clearInterval(pollTimer);
			pollTimer = undefined;
			const current = manager;
			await current?.shutdown(SHUTDOWN_GRACE_MS);
			if (uiContext?.hasUI) {
				try {
					uiContext.ui.setStatus(STATUS_KEY, undefined);
				} catch {
					// stale context
				}
			}
			uiContext = undefined;
		});
	};
}

export default createSmartTimeouts();
