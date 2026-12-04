import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createBashToolDefinition } from "@earendil-works/pi-coding-agent";
import { progressInterval, resolveCallTimeout, resolveConfig } from "../src/config.ts";
import { CUSTOM_TYPE } from "../src/index.ts";
import { commandSummary } from "../src/text.ts";
import { createHarness, exitOf, isAlive, killPid, progressOf, textOf, trackTimers, waitFor } from "./helpers.ts";

// Pi's own full-output files and the job files go to os.tmpdir(); keep them in one run directory.
const runTmp = mkdtempSync(join(tmpdir(), "pi-smart-timeouts-run-"));
process.env.TMPDIR = runTmp;
after(() => {
	const left = readdirSync(runTmp);
	rmSync(runTmp, { recursive: true, force: true });
	assert.deepEqual(left.filter((name) => name.startsWith("pi-job-")), [], "job files outside the harness dirs");
});

const JOB_ID = /background job (bg-[0-9a-f]{6})/;
const STILL_RUNNING = "The job keeps running, and a message arrives when it exits.";
/** Progress messages every 0.5 s for timeouts above 1 s. */
const PROGRESS_ENV = { PI_SMART_TIMEOUTS_PROGRESS_S: "0.5", PI_SMART_TIMEOUTS_PROGRESS_AFTER_S: "1" };
const PROGRESS_CLAUSE =
	"With a timeout above 180 seconds, a command still running after 60 seconds continues as a background job, and a progress message arrives every 60 seconds until its timeout.";

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Shell snippet that waits until the test calls `release(dir)`; commands run in the harness dir. */
const WAIT_FOR_RELEASE = "until [ -e go ]; do sleep 0.05; done";

function release(dir: string): void {
	writeFileSync(join(dir, "go"), "");
}

async function waitForJobEnd(h: Awaited<ReturnType<typeof createHarness>>, id: string): Promise<boolean> {
	const deadline = performance.now() + 5000;
	while (performance.now() < deadline) {
		const status = await h.call("job_status", { job_id: id });
		if (status.details.jobs[0].state !== "running") return true;
		await sleep(50);
	}
	return false;
}

function jobIdOf(result: { content: Array<{ text?: string }> }): string {
	const match = textOf(result as never).match(JOB_ID);
	assert.ok(match, `no job id in: ${textOf(result as never)}`);
	return match[1];
}

describe("default timeout", () => {
	it("turns a long command into a job and returns the output so far", async () => {
		const h = await createHarness({ env: { PI_SMART_TIMEOUTS_DEFAULT_S: "1" } });
		try {
			const started = performance.now();
			const result = await h.bash({ command: "echo start; sleep 2; echo end" });
			const elapsed = performance.now() - started;
			const text = textOf(result);
			assert.ok(elapsed >= 900 && elapsed < 1900, `returned after ${elapsed} ms`);
			assert.match(text, /^start\n/);
			assert.match(text, /Command still running after 1 second\. It continues as background job bg-[0-9a-f]{6}\./);
			assert.match(text, /\nJob output file: .*pi-job-bg-[0-9a-f]{6}-[0-9a-f]{8}\.log\n/);
			assert.ok(text.endsWith(STILL_RUNNING));
			assert.equal(result.isError, undefined);
			const id = jobIdOf(result);
			assert.equal(result.structuredContent.exit_code, -1);
			assert.equal(result.structuredContent.job_id, id);
			assert.equal(result.structuredContent.output, "start\n");

			const sent = await h.waitForMessage(exitOf(id));
			assert.deepEqual(sent.options, { triggerTurn: true, deliverAs: "steer" });
			assert.equal(sent.message.customType, CUSTOM_TYPE);
			assert.equal(sent.message.display, true);
			assert.match(sent.message.content, new RegExp(`^Background job ${id} exited with code 0 after \\d`));
			assert.match(sent.message.content, /\nCommand: echo start; sleep 2; echo end\n/);
			assert.match(sent.message.content, /Last 2 lines:\nstart\nend/);
			assert.equal(readFileSync(result.structuredContent.job_output_path, "utf8"), "start\nend\n");
		} finally {
			await h.close();
		}
	});

	it("returns Pi's normal result for a command that ends in time", async () => {
		const h = await createHarness({ env: { PI_SMART_TIMEOUTS_DEFAULT_S: "5" } });
		try {
			const result = await h.bash({ command: "echo hi" });
			assert.equal(textOf(result), "hi\n");
			assert.equal(result.structuredContent.exit_code, 0);
			assert.equal(result.structuredContent.job_id, undefined);
			assert.equal(h.messages.length, 0);
		} finally {
			await h.close();
		}
	});
});

describe("run_in_background", () => {
	it("starts a job at once and reports the exit with the code and the output tail", async () => {
		const h = await createHarness();
		try {
			const started = performance.now();
			const result = await h.bash({
				command: "sleep 0.3; for i in $(seq 1 50); do echo line$i; done; exit 3",
				run_in_background: true,
			});
			assert.ok(performance.now() - started < 500);
			const text = textOf(result);
			assert.match(text, /^Command started as background job bg-[0-9a-f]{6}\.\nJob output file: /);
			assert.ok(text.endsWith(STILL_RUNNING));
			const id = jobIdOf(result);

			const sent = await h.waitForMessage(exitOf(id));
			const content = sent.message.content;
			assert.match(content, new RegExp(`^Background job ${id} exited with code 3 after `));
			assert.match(content, /Last 20 lines:\nline31\n/);
			assert.match(content, /line50$/);
			assert.doesNotMatch(content, /^line30$/m);
			assert.equal(sent.message.details.exitCode, 3);
		} finally {
			await h.close();
		}
	});

	it("re-queues an undelivered exit message as nextTurn after an aborted run", async () => {
		const h = await createHarness();
		try {
			h.idle = false;
			const first = jobIdOf(await h.bash({ command: "true", run_in_background: true }));
			const sent = await h.waitForMessage(exitOf(first));
			await h.emit("agent_settled", { aborted: true });
			const parked = h.messages.filter((m) => m.message.details.jobId === first);
			assert.equal(parked.length, 2);
			assert.deepEqual(parked[1].options, { deliverAs: "nextTurn" });
			assert.equal(parked[1].message.content, sent.message.content);

			const second = jobIdOf(await h.bash({ command: "true", run_in_background: true }));
			const delivered = await h.waitForMessage(exitOf(second));
			await h.emit("message_end", { message: { role: "custom", ...delivered.message } });
			await h.emit("agent_settled", { aborted: true });
			assert.equal(h.messages.filter((m) => m.message.details.jobId === second).length, 1);

			// A notice that started a run while idle is not re-queued.
			h.idle = true;
			const third = jobIdOf(await h.bash({ command: "true", run_in_background: true }));
			await h.waitForMessage(exitOf(third));
			await h.emit("agent_settled", { aborted: true });
			assert.equal(h.messages.filter((m) => m.message.details.jobId === third).length, 1);
		} finally {
			await h.close();
		}
	});

	it("drops repeated exit messages of one job from the model context", async () => {
		const h = await createHarness();
		try {
			const notice = (jobId: string) => ({ role: "custom", customType: CUSTOM_TYPE, content: jobId, details: { jobId } });
			const user = { role: "user", content: "hi" };
			const result = await h.runHandler("context", { messages: [user, notice("bg-1"), notice("bg-2"), notice("bg-1")] });
			assert.deepEqual(result, { messages: [user, notice("bg-1"), notice("bg-2")] });
			assert.equal(await h.runHandler("context", { messages: [user, notice("bg-1")] }), undefined);
		} finally {
			await h.close();
		}
	});

	it("holds exit messages while a compaction runs", async () => {
		const h = await createHarness();
		try {
			// Pi reports busy while it compacts.
			h.idle = false;
			await h.emit("session_before_compact", {});
			const id = jobIdOf(await h.bash({ command: "true", run_in_background: true }));
			await new Promise((resolve) => setTimeout(resolve, 400));
			assert.equal(h.messages.length, 0);
			h.idle = true;
			await h.emit("session_compact", {});
			const sent = await h.waitForMessage(exitOf(id), 1000);
			assert.deepEqual(sent.options, { triggerTurn: true, deliverAs: "steer" });

			// Without a closing event, Pi turning idle releases the held message.
			h.idle = false;
			await h.emit("session_before_compact", {});
			const second = jobIdOf(await h.bash({ command: "true", run_in_background: true }));
			await new Promise((resolve) => setTimeout(resolve, 400));
			assert.equal(h.messages.filter((m) => m.message.details.jobId === second).length, 0);
			h.idle = true;
			await h.waitForMessage(exitOf(second), 1000);
		} finally {
			await h.close();
		}
	});
});

describe("job tools", () => {
	it("reads output by tail and by offset, shows status and kills the process tree", async () => {
		const h = await createHarness();
		let childPid: number | undefined;
		let shellPid: number | undefined;
		try {
			const result = await h.bash({
				command: "printf 'a\\nb\\nc\\n'; sleep 300 & echo child=$!; sleep 0.5; echo d; wait",
				run_in_background: true,
			});
			const id = jobIdOf(result);
			const path = result.structuredContent.job_output_path;
			assert.ok(await waitFor(() => readFileSync(path, "utf8").includes("d\n")));
			childPid = Number(readFileSync(path, "utf8").match(/child=(\d+)/)?.[1]);
			assert.ok(childPid > 0 && isAlive(childPid));

			const tail = await h.call("job_output", { job_id: id, lines: 2 });
			assert.match(textOf(tail), /^child=\d+\nd\n\n\[Job bg-[0-9a-f]{6} is running for /);
			assert.match(textOf(tail), /Showing the last 2 lines\./);
			const size = tail.details.size as number;
			assert.match(textOf(tail), new RegExp(`Next offset: ${size}\\.\\]$`));

			const head = await h.call("job_output", { job_id: id, offset: 0 });
			assert.ok(textOf(head).startsWith("a\nb\nc\nchild="));
			assert.match(textOf(head), new RegExp(`Showing bytes 0-${size} of ${size}\\. Next offset: ${size}\\.`));
			const fromC = await h.call("job_output", { job_id: id, offset: 4 });
			assert.ok(textOf(fromC).startsWith("c\nchild="));

			const status = await h.call("job_status", {});
			shellPid = status.details.jobs.length === 1 ? Number(textOf(status).match(/PID: (\d+)/)?.[1]) : undefined;
			assert.match(textOf(status), new RegExp(`^Job ${id}: running for .*\\nCommand: printf`));
			assert.ok(shellPid && isAlive(shellPid));

			const killed = await h.call("job_kill", { job_id: id });
			assert.match(textOf(killed), new RegExp(`^Job ${id}: killed with code 143 \\(SIGTERM\\) after `));
			assert.ok(await waitFor(() => !isAlive(childPid as number)), "child process survived");
			assert.ok(await waitFor(() => !isAlive(shellPid as number)), "shell survived");
			await new Promise((resolve) => setTimeout(resolve, 200));
			assert.equal(h.messages.length, 0, "a killed job sends no exit message");

			const again = await h.call("job_kill", { job_id: id });
			assert.match(textOf(again), new RegExp(`^Job ${id} already killed with code 143`));
			await assert.rejects(h.call("job_output", { job_id: "bg-000000" }), /Unknown job id: bg-000000\. Known job ids: /);
		} finally {
			killPid(childPid);
			killPid(shellPid);
			await h.close();
		}
	});
});

describe("output file", () => {
	it("keeps all output of a job, also above the memory spill size, and removes spill files of foreground commands", async () => {
		const h = await createHarness({ env: { PI_SMART_TIMEOUTS_DEFAULT_S: "1" } });
		try {
			const foreground = await h.bash({ command: "head -c 3000000 /dev/zero | tr '\\0' x; echo" });
			assert.equal(foreground.structuredContent.exit_code, 0);
			assert.deepEqual(readdirSync(h.dir).filter((name) => name.startsWith("pi-job-")), []);

			const result = await h.bash({ command: "head -c 3000000 /dev/zero | tr '\\0' y; echo; sleep 1.5; echo tail-line" });
			const id = jobIdOf(result);
			await h.waitForMessage(exitOf(id));
			const content = readFileSync(result.structuredContent.job_output_path, "utf8");
			assert.equal(content.length, 3000000 + 1 + "tail-line\n".length);
			assert.ok(content.endsWith("\ntail-line\n"));
			const tail = await h.call("job_output", { job_id: id, lines: 1 });
			assert.match(textOf(tail), /^tail-line\n\n\[Job bg-[0-9a-f]{6} exited with code 0 after /);
		} finally {
			await h.close();
		}
	});
});

describe("timeouts", () => {
	it("caps an explicit timeout at the maximum", async () => {
		const h = await createHarness({ env: { PI_SMART_TIMEOUTS_DEFAULT_S: "1", PI_SMART_TIMEOUTS_MAX_S: "1" } });
		try {
			const started = performance.now();
			const result = await h.bash({ command: "sleep 3", timeout: 100 });
			assert.ok(performance.now() - started < 1900);
			assert.match(textOf(result), /^Command still running after 1 second\./);
		} finally {
			await h.close();
		}
	});

	it("moves a command to a job when its shell exited but a child keeps writing", async () => {
		const h = await createHarness({ env: { PI_SMART_TIMEOUTS_DEFAULT_S: "1" } });
		try {
			const started = performance.now();
			const result = await h.bash({ command: "(for i in $(seq 1 40); do echo tick; sleep 0.05; done) & echo started" });
			const elapsed = performance.now() - started;
			assert.ok(elapsed < 1800, `returned after ${elapsed} ms`);
			assert.match(textOf(result), /^(tick\n)*started\n[\s\S]*Command still running after 1 second\./);
			const id = jobIdOf(result);
			const sent = await h.waitForMessage(exitOf(id));
			assert.match(sent.message.content, /exited with code 0/);
			assert.equal(readFileSync(result.structuredContent.job_output_path, "utf8").match(/tick/g)?.length, 40);
		} finally {
			await h.close();
		}
	});

	it("uses an explicit timeout below the default", async () => {
		const h = await createHarness({ env: { PI_SMART_TIMEOUTS_DEFAULT_S: "30" } });
		try {
			const started = performance.now();
			const result = await h.bash({ command: "sleep 3", timeout: 1 });
			const elapsed = performance.now() - started;
			assert.ok(elapsed >= 900 && elapsed < 1900, `returned after ${elapsed} ms`);
			assert.match(textOf(result), /^Command still running after 1 second\./);
			await assert.rejects(h.bash({ command: "true", timeout: -1 }), /Invalid timeout: must be a finite number of seconds/);
			const theirs = await createBashToolDefinition(h.dir)
				.execute("c", { command: "true", timeout: -1 }, undefined, undefined, h.ctx as never)
				.catch((error: Error) => error.message);
			const ours = await h.bash({ command: "true", timeout: -1 }).catch((error: Error) => error.message);
			assert.equal(ours, theirs);
		} finally {
			await h.close();
		}
	});

	it("kills the process tree on abort, like Pi", async () => {
		const h = await createHarness({ env: { PI_SMART_TIMEOUTS_DEFAULT_S: "30" } });
		try {
			const abortAfter = async (tool: { execute: (...args: any[]) => Promise<any> }) => {
				const controller = new AbortController();
				setTimeout(() => controller.abort(), 300);
				const started = performance.now();
				const message = await tool
					.execute("c", { command: "echo before; sleep 10" }, controller.signal, undefined, h.ctx)
					.then(() => "resolved", (error: Error) => error.message);
				return { message, elapsed: performance.now() - started };
			};
			const ours = await abortAfter(h.tool("bash"));
			const theirs = await abortAfter(createBashToolDefinition(h.dir) as never);
			assert.match(ours.message, /^before\n+Command aborted$/);
			assert.equal(ours.message, theirs.message);
			assert.ok(ours.elapsed < 2000);
			assert.equal(h.messages.length, 0);
		} finally {
			await h.close();
		}
	});
});

describe("shutdown", () => {
	it("kills running jobs, also ones that ignore SIGTERM, and sends no message", async () => {
		const h = await createHarness();
		const pids: number[] = [];
		try {
			const plain = await h.bash({ command: "sleep 300", run_in_background: true });
			const stubborn = await h.bash({
				command: "trap '' TERM; sleep 300 & echo child=$!; wait",
				run_in_background: true,
			});
			const path = stubborn.structuredContent.job_output_path;
			assert.ok(await waitFor(() => /child=\d+/.test(readFileSync(path, "utf8"))));
			pids.push(Number(readFileSync(path, "utf8").match(/child=(\d+)/)?.[1]));
			const status = textOf(await h.call("job_status", {}));
			for (const match of status.matchAll(/PID: (\d+)/g)) pids.push(Number(match[1]));
			assert.equal(pids.length, 3);
			assert.ok(pids.every(isAlive));
			assert.ok(jobIdOf(plain));

			const started = performance.now();
			await h.close();
			assert.ok(performance.now() - started < 3000);
			assert.ok(await waitFor(() => !pids.some(isAlive)), `alive: ${pids.filter(isAlive).join(", ")}`);
			assert.equal(h.messages.length, 0);
		} finally {
			for (const pid of pids) killPid(pid);
			await h.close();
		}
	});
});

describe("Pi compatibility", () => {
	const normalize = (value: string) => value.replace(/\/[^\s\]]*pi-bash-[0-9a-f]+\.log/g, "<full-output>");

	async function compare(command: string, truncated = false) {
		const h = await createHarness({ env: { PI_SMART_TIMEOUTS_DEFAULT_S: "30" } });
		try {
			const pi = createBashToolDefinition(h.dir);
			const run = async (tool: { execute: (...args: any[]) => Promise<any> }) => {
				try {
					return { result: await tool.execute("c", { command }, undefined, undefined, h.ctx) };
				} catch (error) {
					return { error: (error as Error).message };
				}
			};
			const ours = await run(h.tool("bash"));
			const theirs = await run(pi as never);
			if (theirs.error !== undefined) {
				assert.equal(ours.error, theirs.error);
				return;
			}
			const a = ours.result;
			const b = theirs.result;
			assert.equal(Boolean(b.details?.truncation?.truncated), truncated);
			assert.equal(normalize(textOf(a)), normalize(textOf(b)));
			assert.equal(a.isError, b.isError);
			assert.deepEqual(a.details?.truncation, b.details?.truncation);
			assert.equal(typeof a.details?.fullOutputPath, typeof b.details?.fullOutputPath);
			const strip = (s: Record<string, unknown>) => ({ ...s, wall_time_seconds: 0, full_output_path: s.full_output_path ? "<path>" : undefined });
			assert.deepEqual(strip(a.structuredContent), strip(b.structuredContent));
		} finally {
			await h.close();
		}
	}

	it("matches Pi for line truncation", () => compare("seq 1 3000", true));
	it("matches Pi for byte truncation", () => compare("for i in $(seq 1 1000); do printf '%0100d\\n' $i; done", true));
	it("matches Pi for one oversized line", () => compare("head -c 70000 /dev/zero | tr '\\0' a", true));
	it("matches Pi for a non-zero exit", () => compare("echo oops >&2; exit 2"));
	it("matches Pi for no output", () => compare("true"));
	it("accepts a file:// shellPath and applies shellCommandPrefix", async () => {
		const h = await createHarness({ settings: { shellPath: "file:///bin/bash", shellCommandPrefix: "PREFIX=set" } });
		try {
			const result = await h.bash({ command: 'echo "$PREFIX bash=${BASH_VERSION%%.*}"' });
			assert.match(textOf(result), /^set bash=\d+\n$/);
		} finally {
			await h.close();
		}
	});

	it("matches Pi for a missing working directory", async () => {
		const h = await createHarness();
		try {
			const missing = `${h.dir}/missing`;
			const ctx = { ...h.ctx, cwd: missing };
			const pi = createBashToolDefinition(missing);
			const ours = await h.tool("bash").execute("c", { command: "true" }, undefined, undefined, ctx).catch((e: Error) => e.message);
			const theirs = await pi.execute("c", { command: "true" }, undefined, undefined, ctx as never).catch((e: Error) => e.message);
			assert.equal(ours, theirs);
		} finally {
			await h.close();
		}
	});

	it("keeps Pi's truncation for the output so far of a backgrounded command", async () => {
		const h = await createHarness({ env: { PI_SMART_TIMEOUTS_DEFAULT_S: "1" } });
		try {
			const result = await h.bash({ command: "seq 1 3000; sleep 3" });
			const text = textOf(result);
			assert.ok(text.startsWith("1001\n1002\n"));
			assert.match(text, /\n3000\n\n\[Showing lines 1001-3000 of 3000\. Full output: [^\]]+\]\n\nCommand still running after 1 second\./);
			assert.equal(result.details.truncation.truncatedBy, "lines");
			assert.equal(readFileSync(result.structuredContent.job_output_path, "utf8").split("\n").length, 3001);
		} finally {
			await h.close();
		}
	});

	it("keeps Pi's schema and prompt text and adds run_in_background", async () => {
		const h = await createHarness();
		try {
			const pi = createBashToolDefinition(h.dir);
			const bash = h.tool("bash");
			assert.deepEqual(Object.keys(bash.parameters.properties), ["command", "timeout", "run_in_background"]);
			assert.deepEqual(bash.parameters.properties.command, pi.parameters.properties.command);
			assert.deepEqual(bash.parameters.required, ["command"]);
			assert.equal(bash.parameters.properties.timeout.type, "number");
			assert.equal(bash.parameters.properties.run_in_background.type, "boolean");
			assert.ok(bash.description.startsWith(pi.description.replace("Optionally provide a timeout in seconds.", "")));
			assert.match(bash.description, /default 120, maximum 600/);
			assert.equal(bash.promptSnippet, pi.promptSnippet);
			for (const guideline of pi.promptGuidelines ?? []) assert.ok(bash.promptGuidelines?.includes(guideline));
			assert.ok(bash.promptGuidelines?.includes("Leave the bash timeout at its default, or set it to the time you expect the command to take."));
			for (const key of Object.keys(pi.outputSchema.properties)) assert.ok(key in bash.outputSchema.properties);
		} finally {
			await h.close();
		}
	});
});

describe("configuration", () => {
	it("takes flag over env over built-in default", () => {
		assert.deepEqual(resolveConfig({}), {
			defaultTimeoutS: 120,
			maxTimeoutS: 600,
			progressS: 60,
			progressAfterS: 180,
			warnings: [],
		});
		const env = { PI_SMART_TIMEOUTS_DEFAULT_S: "30", PI_SMART_TIMEOUTS_MAX_S: "900" };
		assert.equal(resolveConfig(env).defaultTimeoutS, 30);
		assert.equal(resolveConfig(env).maxTimeoutS, 900);
		const flagged = resolveConfig(env, { defaultTimeout: "45", maxTimeout: "60" });
		assert.equal(flagged.defaultTimeoutS, 45);
		assert.equal(flagged.maxTimeoutS, 60);
	});

	it("warns about invalid values and lowers a default above the maximum", () => {
		const invalid = resolveConfig({ PI_SMART_TIMEOUTS_DEFAULT_S: "soon", PI_SMART_TIMEOUTS_MAX_S: "-1" });
		assert.equal(invalid.defaultTimeoutS, 120);
		assert.equal(invalid.maxTimeoutS, 600);
		assert.equal(invalid.warnings.length, 2);
		const clamped = resolveConfig({ PI_SMART_TIMEOUTS_DEFAULT_S: "900" });
		assert.equal(clamped.defaultTimeoutS, 600);
		assert.match(clamped.warnings[0], /above the maximum/);
		assert.equal(resolveConfig({}, { defaultTimeout: true }).warnings.length, 1);
		assert.equal(resolveConfig({ PI_SMART_TIMEOUTS_MAX_S: "1e12" }).maxTimeoutS, 2_147_483.647);
	});

	it("resolves one call's timeout", () => {
		const config = resolveConfig({});
		assert.equal(resolveCallTimeout(undefined, config), 120);
		assert.equal(resolveCallTimeout(30, config), 30);
		assert.equal(resolveCallTimeout(5000, config), 600);
		assert.throws(() => resolveCallTimeout(0, config), /Invalid timeout/);
		assert.throws(() => resolveCallTimeout(Number.NaN, config), /Invalid timeout/);
	});

	it("reads the progress settings, with 0 or off turning progress messages off", () => {
		const env = { PI_SMART_TIMEOUTS_PROGRESS_S: "30", PI_SMART_TIMEOUTS_PROGRESS_AFTER_S: "240" };
		assert.equal(resolveConfig(env).progressS, 30);
		assert.equal(resolveConfig(env).progressAfterS, 240);
		for (const off of ["0", "off", " OFF "]) {
			const config = resolveConfig({ PI_SMART_TIMEOUTS_PROGRESS_S: off });
			assert.equal(config.progressS, undefined);
			assert.deepEqual(config.warnings, []);
		}
		assert.equal(resolveConfig(env, { progress: "off" }).progressS, undefined);
		assert.equal(resolveConfig({ PI_SMART_TIMEOUTS_PROGRESS_S: "off" }, { progress: "20", progressAfter: "90" }).progressS, 20);
		assert.equal(resolveConfig(env, { progressAfter: "90" }).progressAfterS, 90);
		const invalid = resolveConfig({ PI_SMART_TIMEOUTS_PROGRESS_S: "soon", PI_SMART_TIMEOUTS_PROGRESS_AFTER_S: "0" });
		assert.equal(invalid.progressS, 60);
		assert.equal(invalid.progressAfterS, 180);
		assert.equal(invalid.warnings.length, 2);
		assert.equal(resolveConfig({}, { progress: true }).warnings.length, 1);
	});

	it("puts a command in progress scope only above the threshold and in TUI or RPC mode", () => {
		const config = resolveConfig({});
		assert.equal(progressInterval(181, config, "tui"), 60);
		assert.equal(progressInterval(600, config, "rpc"), 60);
		assert.equal(progressInterval(180, config, "tui"), undefined);
		assert.equal(progressInterval(600, config, "print"), undefined);
		assert.equal(progressInterval(600, config, "json"), undefined);
		assert.equal(progressInterval(600, config, undefined), undefined);
		assert.equal(progressInterval(600, resolveConfig({ PI_SMART_TIMEOUTS_PROGRESS_S: "off" }), "tui"), undefined);
		const slow = resolveConfig({ PI_SMART_TIMEOUTS_PROGRESS_S: "300", PI_SMART_TIMEOUTS_PROGRESS_AFTER_S: "10" });
		assert.equal(progressInterval(200, slow, "tui"), undefined);
		assert.equal(progressInterval(400, slow, "tui"), 300);
	});

	it("names progress messages in the bash description only when they can happen", async () => {
		const description = async (options: Parameters<typeof createHarness>[0]) => {
			const h = await createHarness(options);
			try {
				return h.tool("bash").description;
			} finally {
				await h.close();
			}
		};
		// The factory registers bash before session_start knows the mode; session_start re-registers it.
		const tui = await description({});
		assert.ok(tui.includes(`A command still running at its timeout continues as a background job. ${PROGRESS_CLAUSE} Set run_in_background`));
		assert.ok((await description({ mode: "rpc" })).includes(PROGRESS_CLAUSE));
		assert.ok(!(await description({ mode: "print" })).includes("progress message"));
		assert.ok(!(await description({ mode: "json" })).includes("progress message"));
		assert.ok(!(await description({ env: { PI_SMART_TIMEOUTS_PROGRESS_S: "off" } })).includes("progress message"));
		assert.ok(!(await description({ env: { PI_SMART_TIMEOUTS_MAX_S: "180" } })).includes("progress message"));
		const flagged = await description({ flags: { "smart-timeouts-progress": "30", "smart-timeouts-progress-after": "240" } });
		assert.ok(
			flagged.includes(
				"With a timeout above 240 seconds, a command still running after 30 seconds continues as a background job, and a progress message arrives every 30 seconds until its timeout.",
			),
		);
	});

	it("re-registers bash with flag values at session_start", async () => {
		const h = await createHarness({ flags: { "smart-timeouts-default": "5", "smart-timeouts-max": "50" } });
		try {
			assert.match(h.tool("bash").description, /default 5, maximum 50/);
			assert.match(h.tool("bash").parameters.properties.timeout.description, /default 5, maximum 50/);
		} finally {
			await h.close();
		}
	});
});

describe("progress messages", () => {
	it("returns early, sends a progress message per interval until the timeout, then the exit message", async () => {
		const h = await createHarness({
			env: { PI_SMART_TIMEOUTS_PROGRESS_S: "0.6", PI_SMART_TIMEOUTS_PROGRESS_AFTER_S: "1" },
			autoMessageEnd: true,
		});
		try {
			const command = `echo a; ${WAIT_FOR_RELEASE}; echo bb; sleep 1.5; echo done`;
			const started = performance.now();
			const result = await h.bash({ command, timeout: 2.1 });
			const elapsed = performance.now() - started;
			assert.ok(elapsed >= 500 && elapsed < 1100, `returned after ${elapsed} ms`);
			const text = textOf(result);
			assert.match(text, /^a\n/);
			assert.match(text, /Command still running after 0\.6 seconds\. It continues as background job bg-[0-9a-f]{6}\.\nJob output file: /);
			assert.ok(
				text.endsWith(`\nA progress message arrives every 0.6 seconds until the job reaches its 2.1-second timeout.\n${STILL_RUNNING}`),
				text,
			);
			assert.equal(result.structuredContent.exit_code, -1);
			const id = jobIdOf(result);

			await h.waitForMessage(progressOf(id));
			release(h.dir);
			await h.waitForMessage(exitOf(id));
			await sleep(700);
			const ticks = h.messages.filter(progressOf(id));
			assert.deepEqual(
				ticks.map((t) => t.message.details.seq),
				[1, 2, 3],
			);
			for (const t of ticks) {
				assert.deepEqual(t.options, { triggerTurn: true, deliverAs: "steer" });
				assert.equal(t.message.customType, CUSTOM_TYPE);
				assert.equal(t.message.display, true);
			}
			const [first, second, final] = ticks.map((t) => t.message.content);
			assert.equal(
				first,
				`Job ${id} is still running after 1.2 seconds (timeout 2.1 seconds): ${commandSummary(command)}\nNew output since the bash result: none\nLast line:\na`,
			);
			assert.ok(second.startsWith(`Job ${id} is still running after 1.8 seconds (timeout 2.1 seconds): `), second);
			assert.match(final, new RegExp(`^Job ${id} reached its 2\\.1-second timeout and keeps running: `));
			// "bb" lands after the first message, before the second or the final one.
			const grew = [second, final].filter((text) => text.includes("\nNew output since the previous progress message: 3B\nLast 2 lines:\na\nbb"));
			const silent = [second, final].filter((text) => /\nNew output since the previous progress message: none\n/.test(text));
			assert.equal(grew.length, 1, `${second}\n---\n${final}`);
			assert.equal(silent.length, 1);
			const exits = h.messages.filter(exitOf(id));
			assert.equal(exits.length, 1);
			assert.equal(exits[0].message.details.kind, "exit");
			assert.equal(h.messages.at(-1), exits[0], "a progress message after the exit message");
		} finally {
			await h.close();
		}
	});

	it("returns Pi's normal result for a command that ends before the progress interval", async () => {
		const h = await createHarness({ env: PROGRESS_ENV });
		const timers = trackTimers();
		try {
			const result = await h.bash({ command: "echo hi", timeout: 5 });
			assert.equal(textOf(result), "hi\n");
			assert.equal(result.structuredContent.exit_code, 0);
			// The 0.5 s foreground wait timer is cleared, and no progress timer exists.
			assert.equal(timers.pending(500), 0);
			assert.equal(h.probe.progressTimers(), 0);
			await sleep(800);
			assert.equal(h.messages.length, 0);
		} finally {
			timers.restore();
			await h.close();
		}
	});

	it("rejects like Pi when aborted during the foreground wait", async () => {
		const h = await createHarness({ env: PROGRESS_ENV });
		try {
			const controller = new AbortController();
			setTimeout(() => controller.abort(), 200);
			const message = await h
				.bash({ command: "echo before; sleep 10", timeout: 5 }, controller.signal)
				.then(() => "resolved", (error: Error) => error.message);
			assert.match(message, /^before\n+Command aborted$/);
			await sleep(1200);
			assert.equal(h.messages.length, 0);
			assert.equal(textOf(await h.call("job_status", {})), "No background jobs.");
		} finally {
			await h.close();
		}
	});

	it("keeps the 0.1 behaviour for timeouts at or below the threshold, background jobs and print mode", async () => {
		const run = async (mode: string, params: Record<string, unknown>) => {
			const h = await createHarness({ env: PROGRESS_ENV, mode, autoMessageEnd: true });
			try {
				const started = performance.now();
				const result = await h.bash(params);
				const elapsed = performance.now() - started;
				const id = jobIdOf(result);
				await h.waitForMessage(exitOf(id));
				await sleep(300);
				return { text: textOf(result), elapsed, messages: h.messages.length };
			} finally {
				await h.close();
			}
		};
		const atThreshold = await run("tui", { command: "sleep 2", timeout: 1 });
		assert.ok(atThreshold.elapsed >= 900, `returned after ${atThreshold.elapsed} ms`);
		assert.match(atThreshold.text, /^Command still running after 1 second\./);
		assert.ok(!atThreshold.text.includes("progress message"));
		assert.equal(atThreshold.messages, 1);

		const background = await run("tui", { command: "sleep 1.6", run_in_background: true });
		assert.match(background.text, /^Command started as background job /);
		assert.ok(!background.text.includes("progress message"));
		assert.equal(background.messages, 1);

		const print = await run("print", { command: "sleep 2.2", timeout: 1.5 });
		assert.ok(print.elapsed >= 1400, `returned after ${print.elapsed} ms`);
		assert.match(print.text, /^Command still running after 1\.5 seconds\./);
		assert.ok(!print.text.includes("progress message"));
		assert.equal(print.messages, 1);
	});

	it("applies to the default timeout when it is above the threshold", async () => {
		const h = await createHarness({ env: { ...PROGRESS_ENV, PI_SMART_TIMEOUTS_DEFAULT_S: "2" }, autoMessageEnd: true });
		try {
			const started = performance.now();
			const result = await h.bash({ command: "sleep 1.4" });
			const elapsed = performance.now() - started;
			assert.ok(elapsed >= 400 && elapsed < 1000, `returned after ${elapsed} ms`);
			assert.match(textOf(result), /^Command still running after 0\.5 seconds\./);
			assert.match(textOf(result), /until the job reaches its 2-second timeout\./);
			await h.waitForMessage(exitOf(jobIdOf(result)));
		} finally {
			await h.close();
		}
	});

	it("sends no progress message once job_kill started, also during the kill grace", async () => {
		const h = await createHarness({ env: PROGRESS_ENV, autoMessageEnd: true });
		try {
			const result = await h.bash({ command: "trap '' TERM; sleep 30", timeout: 10 });
			const id = jobIdOf(result);
			await h.waitForMessage(progressOf(id));
			const before = h.messages.length;
			const killing = h.call("job_kill", { job_id: id });
			await sleep(1200);
			assert.equal(h.messages.length, before, "progress message during the kill grace");
			const killed = await killing;
			assert.match(textOf(killed), /killed with code 137 \(SIGKILL\)/);
			await sleep(700);
			assert.equal(h.messages.length, before);
		} finally {
			await h.close();
		}
	});

	it("sends progress messages for a job whose shell exited while its process group keeps writing", async () => {
		const h = await createHarness({ env: PROGRESS_ENV, autoMessageEnd: true });
		try {
			const result = await h.bash({
				command: "(for i in $(seq 1 80); do echo tick; sleep 0.05; done) & echo started",
				timeout: 2,
			});
			const text = textOf(result);
			assert.match(text, /Command still running after 0\.5 seconds\./);
			assert.match(text, /\nA progress message arrives every 0\.5 seconds until the job reaches its 2-second timeout\.\n/);
			const id = jobIdOf(result);
			await h.waitForMessage(exitOf(id), 15_000);
			const ticks = h.messages.filter(progressOf(id)).map((m) => m.message.content);
			assert.ok(ticks.length >= 2, `${ticks.length} progress messages`);
			assert.match(ticks.at(-1) ?? "", new RegExp(`^Job ${id} reached its 2-second timeout and keeps running: `));
		} finally {
			await h.close();
		}
	});

	it("sends the final message while the previous progress message is undelivered", async () => {
		const h = await createHarness({ env: PROGRESS_ENV });
		try {
			const id = jobIdOf(await h.bash({ command: "sleep 30", timeout: 1.8 }));
			const final = await h.waitForMessage((m) => progressOf(id)(m) && m.message.content.includes("reached its"));
			const ticks = h.messages.filter(progressOf(id));
			assert.deepEqual(
				ticks.map((m) => m.message.details.seq),
				[1, 2],
			);
			// No progress message reached message_end: output still counts from the bash result.
			assert.match(final.message.content, /\nNew output since the bash result: none\n/);
			await h.call("job_kill", { job_id: id });
		} finally {
			await h.close();
		}
	});

	it("schedules progress messages on the monotonic clock", async () => {
		const realNow = Date.now;
		const h = await createHarness({ env: PROGRESS_ENV, autoMessageEnd: true });
		try {
			const started = performance.now();
			setTimeout(() => {
				Date.now = () => realNow() - 2000;
			}, 200);
			const id = jobIdOf(await h.bash({ command: "sleep 30", timeout: 3 }));
			await h.waitForMessage(progressOf(id));
			const elapsed = performance.now() - started;
			assert.ok(elapsed >= 900 && elapsed < 1700, `first progress message after ${elapsed} ms`);
			await h.call("job_kill", { job_id: id });
		} finally {
			Date.now = realNow;
			await h.close();
		}
	});

	it("skips a tick while the previous progress message is undelivered, and a settle clears a stale one", async () => {
		const h = await createHarness({ env: PROGRESS_ENV });
		try {
			const result = await h.bash({ command: `${WAIT_FOR_RELEASE}; echo xx; sleep 30`, timeout: 10 });
			const id = jobIdOf(result);
			const seqOf = (seq: number) => (m: (typeof h.messages)[number]) => progressOf(id)(m) && m.message.details.seq === seq;
			const first = await h.waitForMessage(seqOf(1));
			release(h.dir);
			assert.ok(await waitFor(() => readFileSync(result.structuredContent.job_output_path, "utf8") === "xx\n"));
			await sleep(800);
			assert.equal(h.messages.filter(progressOf(id)).length, 1, "a tick was not skipped");
			await h.emit("message_end", { message: { role: "custom", ...first.message } });
			const second = await h.waitForMessage(seqOf(2));
			// The skipped tick left the baseline at the first message, before "xx" was written.
			assert.match(second.message.content, /\nNew output since the previous progress message: 3B\n/);
			await h.emit("agent_settled", { aborted: false });
			const third = await h.waitForMessage(seqOf(3));
			// The second message was lost, so output still counts from the first one, which the model saw.
			assert.match(third.message.content, /\nNew output since the previous progress message: 3B\n/);
			await h.call("job_kill", { job_id: id });
		} finally {
			await h.close();
		}
	});

	it("re-queues undelivered exit messages, not progress messages, after an aborted run", async () => {
		const h = await createHarness({ env: PROGRESS_ENV });
		try {
			h.idle = false;
			const id = jobIdOf(await h.bash({ command: WAIT_FOR_RELEASE, timeout: 5 }));
			await h.waitForMessage(progressOf(id));
			release(h.dir);
			await h.waitForMessage(exitOf(id));
			assert.equal(h.messages.filter(progressOf(id)).length, 1);
			await h.emit("agent_settled", { aborted: true });
			const parked = h.messages.filter((m) => m.options?.deliverAs === "nextTurn");
			assert.equal(parked.length, 1);
			assert.equal(parked[0].message.details.kind, "exit");
			assert.equal(parked[0].message.details.jobId, id);
		} finally {
			await h.close();
		}
	});

	it("keeps exit and progress messages apart when deduplicating the context", async () => {
		const h = await createHarness();
		try {
			const notice = (details: Record<string, unknown>) => ({
				role: "custom",
				customType: CUSTOM_TYPE,
				content: JSON.stringify(details),
				details,
			});
			const user = { role: "user", content: "hi" };
			const exit1 = notice({ jobId: "bg-1", kind: "exit" });
			const p1 = notice({ jobId: "bg-1", kind: "progress", seq: 1 });
			const p2 = notice({ jobId: "bg-1", kind: "progress", seq: 2 });
			const legacy2 = notice({ jobId: "bg-2" });
			const exit2 = notice({ jobId: "bg-2", kind: "exit" });
			const messages = [user, p1, p2, exit1, legacy2, exit2, exit1, p1];
			assert.deepEqual(await h.runHandler("context", { messages }), { messages: [user, p1, p2, exit1, legacy2] });
			assert.equal(await h.runHandler("context", { messages: [user, p1, p2, exit1] }), undefined);
		} finally {
			await h.close();
		}
	});

	it("holds one progress message per job during a compaction and drops it once the job ended", async () => {
		const h = await createHarness({ env: PROGRESS_ENV });
		try {
			const running = jobIdOf(await h.bash({ command: "sleep 30", timeout: 10 }));
			h.idle = false;
			await h.emit("session_before_compact", {});
			await sleep(1800);
			assert.equal(h.messages.length, 0);
			assert.deepEqual(
				h.probe.held().map((d) => [d.jobId, d.kind]),
				[[running, "progress"]],
			);
			h.idle = true;
			await h.emit("session_compact", {});
			const held = h.messages.filter(progressOf(running));
			assert.equal(held.length, 1);
			assert.equal(held[0].message.details.seq, 1);
			assert.match(held[0].message.content, /\nNew output since the bash result: none\n/);
			await h.call("job_kill", { job_id: running });

			const ended = jobIdOf(await h.bash({ command: WAIT_FOR_RELEASE, timeout: 10 }));
			h.idle = false;
			await h.emit("session_before_compact", {});
			assert.ok(await waitFor(() => h.probe.held().length === 1, 2000), "no progress message held");
			assert.equal(h.probe.held()[0].kind, "progress");
			release(h.dir);
			assert.ok(await waitForJobEnd(h, ended));
			assert.deepEqual(
				h.probe.held().map((d) => [d.jobId, d.kind]),
				[
					[ended, "progress"],
					[ended, "exit"],
				],
			);
			h.idle = true;
			await h.emit("session_compact", {});
			assert.equal(h.messages.filter(progressOf(ended)).length, 0);
			assert.equal(h.messages.filter(exitOf(ended)).length, 1);
		} finally {
			await h.close();
		}
	});
});
