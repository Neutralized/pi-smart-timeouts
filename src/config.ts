/** Timeout configuration: Pi flag beats environment variable beats built-in default. */

export const BUILTIN_DEFAULT_TIMEOUT_S = 120;
export const BUILTIN_MAX_TIMEOUT_S = 600;
export const BUILTIN_PROGRESS_S = 60;
export const BUILTIN_PROGRESS_AFTER_S = 180;

export const ENV_DEFAULT_TIMEOUT = "PI_SMART_TIMEOUTS_DEFAULT_S";
export const ENV_MAX_TIMEOUT = "PI_SMART_TIMEOUTS_MAX_S";
export const ENV_PROGRESS = "PI_SMART_TIMEOUTS_PROGRESS_S";
export const ENV_PROGRESS_AFTER = "PI_SMART_TIMEOUTS_PROGRESS_AFTER_S";

export const FLAG_DEFAULT_TIMEOUT = "smart-timeouts-default";
export const FLAG_MAX_TIMEOUT = "smart-timeouts-max";
export const FLAG_PROGRESS = "smart-timeouts-progress";
export const FLAG_PROGRESS_AFTER = "smart-timeouts-progress-after";

/** Pi modes in which a message can start a turn while the session waits for input. */
const PROGRESS_MODES = new Set(["tui", "rpc"]);

/** Node's setTimeout fires at once above 2^31 - 1 ms. */
export const TIMER_LIMIT_S = 2_147_483_647 / 1000;

export interface SmartTimeoutsConfig {
	defaultTimeoutS: number;
	maxTimeoutS: number;
	/** Foreground wait and message interval for long commands; undefined = progress messages off. */
	progressS: number | undefined;
	/** Commands with a timeout above this many seconds get progress messages. */
	progressAfterS: number;
	warnings: string[];
}

export interface FlagValues {
	defaultTimeout?: string | boolean;
	maxTimeout?: string | boolean;
	progress?: string | boolean;
	progressAfter?: string | boolean;
}

type Env = Record<string, string | undefined>;
type Source = { label: string; value: string | boolean | undefined };

function pickSeconds(
	sources: Source[],
	fallback: number,
	warnings: string[],
): number {
	for (const { label, value } of sources) {
		if (value === undefined || value === "" || value === false) continue;
		if (value === true) {
			warnings.push(`Ignoring ${label}: it needs a number of seconds.`);
			continue;
		}
		const seconds = Number(value.trim());
		if (!Number.isFinite(seconds) || seconds <= 0) {
			warnings.push(`Ignoring ${label}=${value}: expected a positive number of seconds.`);
			continue;
		}
		return Math.min(seconds, TIMER_LIMIT_S);
	}
	return fallback;
}

function isOff(value: string | boolean | undefined): boolean {
	if (typeof value !== "string") return false;
	const trimmed = value.trim().toLowerCase();
	return trimmed === "off" || (trimmed !== "" && Number(trimmed) === 0);
}

/** Like pickSeconds, but "0" or "off" turns the setting off (undefined). */
function pickOptionalSeconds(sources: Source[], fallback: number, warnings: string[]): number | undefined {
	for (const source of sources) {
		if (isOff(source.value)) return undefined;
		const seconds = pickSeconds([source], Number.NaN, warnings);
		if (!Number.isNaN(seconds)) return seconds;
	}
	return fallback;
}

export function resolveConfig(env: Env, flags: FlagValues = {}): SmartTimeoutsConfig {
	const warnings: string[] = [];
	const maxTimeoutS = pickSeconds(
		[
			{ label: `--${FLAG_MAX_TIMEOUT}`, value: flags.maxTimeout },
			{ label: ENV_MAX_TIMEOUT, value: env[ENV_MAX_TIMEOUT] },
		],
		BUILTIN_MAX_TIMEOUT_S,
		warnings,
	);
	let defaultTimeoutS = pickSeconds(
		[
			{ label: `--${FLAG_DEFAULT_TIMEOUT}`, value: flags.defaultTimeout },
			{ label: ENV_DEFAULT_TIMEOUT, value: env[ENV_DEFAULT_TIMEOUT] },
		],
		BUILTIN_DEFAULT_TIMEOUT_S,
		warnings,
	);
	if (defaultTimeoutS > maxTimeoutS) {
		warnings.push(
			`Default timeout ${defaultTimeoutS}s is above the maximum ${maxTimeoutS}s; using ${maxTimeoutS}s.`,
		);
		defaultTimeoutS = maxTimeoutS;
	}
	const progressS = pickOptionalSeconds(
		[
			{ label: `--${FLAG_PROGRESS}`, value: flags.progress },
			{ label: ENV_PROGRESS, value: env[ENV_PROGRESS] },
		],
		BUILTIN_PROGRESS_S,
		warnings,
	);
	const progressAfterS = pickSeconds(
		[
			{ label: `--${FLAG_PROGRESS_AFTER}`, value: flags.progressAfter },
			{ label: ENV_PROGRESS_AFTER, value: env[ENV_PROGRESS_AFTER] },
		],
		BUILTIN_PROGRESS_AFTER_S,
		warnings,
	);
	return { defaultTimeoutS, maxTimeoutS, progressS, progressAfterS, warnings };
}

export function sameSettings(a: SmartTimeoutsConfig, b: SmartTimeoutsConfig): boolean {
	return (
		a.defaultTimeoutS === b.defaultTimeoutS &&
		a.maxTimeoutS === b.maxTimeoutS &&
		a.progressS === b.progressS &&
		a.progressAfterS === b.progressAfterS
	);
}

/** Progress interval for a foreground command with timeout `timeoutS`, or undefined when out of scope. */
export function progressInterval(
	timeoutS: number,
	config: SmartTimeoutsConfig,
	mode: string | undefined,
): number | undefined {
	const { progressS, progressAfterS } = config;
	if (progressS === undefined || mode === undefined || !PROGRESS_MODES.has(mode)) return undefined;
	return timeoutS > progressAfterS && progressS < timeoutS ? progressS : undefined;
}

/** Whether any timeout the model can set gets progress messages; drives the tool description. */
export function progressAvailable(config: SmartTimeoutsConfig, mode: string | undefined): boolean {
	return progressInterval(config.maxTimeoutS, config, mode) !== undefined;
}

/**
 * Foreground timeout for one call. Validates like Pi's bash tool, then applies the default and
 * the cap.
 */
export function resolveCallTimeout(requested: unknown, config: SmartTimeoutsConfig): number {
	if (requested === undefined) return config.defaultTimeoutS;
	if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) {
		throw new Error("Invalid timeout: must be a finite number of seconds");
	}
	return Math.min(requested, config.maxTimeoutS);
}
