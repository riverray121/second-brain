import { all, type Db, one, run } from "./db.ts";
import { errorMessage, log } from "./log.ts";
import { localParts, minutesOfDay, nowIso } from "./time.ts";

/**
 * In-process scheduler. A job runs either every N minutes or at a local time (optionally on one
 * weekday or month day). Runs are recorded in `job_run`, which is also how the next run is decided,
 * so a restart neither repeats nor skips a run.
 */

export type Schedule =
	| { every: number }
	| { at: string; weekday?: number; monthDay?: number; months?: number[] };

export interface Job {
	/** `<module>.<name>`, e.g. `finance.simplefin`. */
	id: string;
	schedule: Schedule;
	/** Skips the run (without recording it) when false, e.g. a connector with no credentials. */
	enabled?: () => boolean;
	/** Returns a one-line summary of what it did. */
	run: () => Promise<string | undefined>;
}

export interface JobStatus {
	id: string;
	schedule: Schedule;
	enabled: boolean;
	lastStart: string | null;
	lastStatus: string | null;
	lastSummary: string | null;
	lastError: string | null;
	running: boolean;
}

export class Scheduler {
	private jobs = new Map<string, Job>();
	private running = new Set<string>();
	private timer: NodeJS.Timeout | null = null;

	readonly db: Db;
	readonly tz: string;

	constructor(db: Db, tz: string) {
		this.db = db;
		this.tz = tz;
	}

	add(job: Job): void {
		if (this.jobs.has(job.id)) throw new Error(`duplicate job ${job.id}`);
		this.jobs.set(job.id, job);
	}

	start(): void {
		run(
			this.db,
			"UPDATE job_run SET status = 'interrupted', finished_at = ? WHERE status = 'running'",
			nowIso(),
		);
		this.timer = setInterval(() => void this.tick(), 30_000);
		void this.tick();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
	}

	/** Runs a job now, whatever its schedule. */
	async trigger(id: string): Promise<string | undefined> {
		const job = this.jobs.get(id);
		if (!job) throw new Error(`no job ${id}; jobs: ${[...this.jobs.keys()].join(", ")}`);
		return this.execute(job);
	}

	status(): JobStatus[] {
		return [...this.jobs.values()].map((j) => {
			const last = one<{ started_at: string; status: string; summary: string; error: string }>(
				this.db,
				"SELECT started_at, status, summary, error FROM job_run WHERE job = ? ORDER BY id DESC LIMIT 1",
				j.id,
			);
			return {
				id: j.id,
				schedule: j.schedule,
				enabled: j.enabled ? j.enabled() : true,
				lastStart: last?.started_at ?? null,
				lastStatus: last?.status ?? null,
				lastSummary: last?.summary ?? null,
				lastError: last?.error ?? null,
				running: this.running.has(j.id),
			};
		});
	}

	/** Consecutive failures of a job, newest first, up to its last success. */
	failureStreak(id: string): number {
		const rows = all<{ status: string }>(
			this.db,
			"SELECT status FROM job_run WHERE job = ? AND status != 'interrupted' ORDER BY id DESC LIMIT 20",
			id,
		);
		let n = 0;
		for (const r of rows) {
			if (r.status !== "failed") break;
			n++;
		}
		return n;
	}

	private async tick(): Promise<void> {
		const now = new Date();
		for (const job of this.jobs.values()) {
			if (this.running.has(job.id)) continue;
			if (job.enabled && !job.enabled()) continue;
			// execute() records and logs a failure in job_run; the tick has nothing more to do with it.
			if (this.due(job, now)) this.execute(job).catch(() => undefined);
		}
	}

	private due(job: Job, now: Date): boolean {
		const s = job.schedule;
		// A run a restart cut off does not count, so a daily or weekly job interrupted mid-run (the
		// backup, the digest) runs again instead of waiting for its next slot.
		const last = one<{ started_at: string }>(
			this.db,
			"SELECT started_at FROM job_run WHERE job = ? AND status != 'interrupted' ORDER BY id DESC LIMIT 1",
			job.id,
		)?.started_at;
		if ("every" in s) {
			return !last || now.getTime() - new Date(last).getTime() >= s.every * 60_000;
		}
		const p = localParts(now, this.tz);
		if (s.weekday !== undefined && p.weekday !== s.weekday) return false;
		if (s.monthDay !== undefined && p.monthDay !== s.monthDay) return false;
		if (s.months && !s.months.includes(Number(p.day.slice(5, 7)))) return false;
		if (p.hour * 60 + p.minute < minutesOfDay(s.at)) return false;
		return !last || localParts(new Date(last), this.tz).day !== p.day;
	}

	private async execute(job: Job): Promise<string | undefined> {
		if (this.running.has(job.id)) throw new Error(`${job.id} is already running`);
		this.running.add(job.id);
		const { id } = run(
			this.db,
			"INSERT INTO job_run (job, started_at, status) VALUES (?, ?, 'running')",
			job.id,
			nowIso(),
		);
		try {
			const summary = await job.run();
			run(
				this.db,
				"UPDATE job_run SET status = 'ok', finished_at = ?, summary = ? WHERE id = ?",
				nowIso(),
				summary ?? null,
				id,
			);
			if (summary) log.info("job done", { job: job.id, summary });
			return summary;
		} catch (err) {
			run(
				this.db,
				"UPDATE job_run SET status = 'failed', finished_at = ?, error = ? WHERE id = ?",
				nowIso(),
				errorMessage(err).slice(0, 2000),
				id,
			);
			log.error("job failed", { job: job.id, error: errorMessage(err) });
			throw err;
		} finally {
			this.running.delete(job.id);
		}
	}
}
