import type { z } from "zod";
import { all, type Db, json, one, run } from "./db.ts";
import { errorMessage, log } from "./log.ts";
import { nowIso } from "./time.ts";

/**
 * Actions are things the system does in the world for the owner: send a LINE message, order food,
 * add a reminder. Every action is a row with a lifecycle, so nothing happens invisibly:
 *
 *   proposed -> approved -> running -> done | failed
 *            -> cancelled
 *
 * An adapter decides whether an action needs the owner's approval. Anything that spends money or
 * speaks to another person always does. An adapter may return a follow-up action, e.g. a browse
 * step that ends with a checkout proposal for the owner to approve.
 */

export type ActionStatus = "proposed" | "approved" | "running" | "done" | "failed" | "cancelled";

export interface ActionResult {
	summary: string;
	detail?: unknown;
	followUp?: { adapter: string; title: string; params: Record<string, unknown> };
}

export interface ActionAdapter<S extends z.ZodType = z.ZodType> {
	/** `<area>.<verb>`, e.g. `line.send`. */
	id: string;
	/** What it does, for the model and the owner. */
	description: string;
	params: S;
	needsApproval: (params: z.infer<S>) => boolean;
	run: (params: z.infer<S>, action: Action) => Promise<ActionResult>;
}

export interface Action {
	id: number;
	adapter: string;
	title: string;
	params: Record<string, unknown>;
	status: ActionStatus;
	origin: string;
	result: ActionResult | null;
	error: string | null;
	parentId: number | null;
	createdAt: string;
	updatedAt: string;
}

interface ActionRow {
	id: number;
	adapter: string;
	title: string;
	params: string;
	status: ActionStatus;
	origin: string;
	result: string | null;
	error: string | null;
	parent_id: number | null;
	created_at: string;
	updated_at: string;
}

function toAction(r: ActionRow): Action {
	return {
		id: r.id,
		adapter: r.adapter,
		title: r.title,
		params: json(r.params, {}),
		status: r.status,
		origin: r.origin,
		result: r.result ? json<ActionResult>(r.result, { summary: "" }) : null,
		error: r.error,
		parentId: r.parent_id,
		createdAt: r.created_at,
		updatedAt: r.updated_at,
	};
}

export class Actions {
	private adapters = new Map<string, ActionAdapter>();
	private busy = false;
	/** Called when an action needs approval or finishes, so surfaces can tell the owner. */
	onChange: (a: Action) => void = () => {};

	readonly db: Db;

	constructor(db: Db) {
		this.db = db;
	}

	register(a: ActionAdapter): void {
		if (this.adapters.has(a.id)) throw new Error(`duplicate action adapter ${a.id}`);
		this.adapters.set(a.id, a);
	}

	catalog(): { id: string; description: string }[] {
		return [...this.adapters.values()].map((a) => ({ id: a.id, description: a.description }));
	}

	adapter(id: string): ActionAdapter | undefined {
		return this.adapters.get(id);
	}

	propose(input: {
		adapter: string;
		title: string;
		params: Record<string, unknown>;
		origin: string;
		parentId?: number;
	}): Action {
		const a = this.adapters.get(input.adapter);
		if (!a)
			throw new Error(
				`no action adapter ${input.adapter}; have ${[...this.adapters.keys()].join(", ")}`,
			);
		const parsed = a.params.safeParse(input.params);
		if (!parsed.success) throw new Error(`${input.adapter} params: ${parsed.error.message}`);
		const status: ActionStatus = a.needsApproval(parsed.data) ? "proposed" : "approved";
		const now = nowIso();
		const { id } = run(
			this.db,
			`INSERT INTO action (adapter, title, params, status, origin, parent_id, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			input.adapter,
			input.title,
			JSON.stringify(parsed.data),
			status,
			input.origin,
			input.parentId ?? null,
			now,
			now,
		);
		const action = this.get(id) as Action;
		this.onChange(action);
		if (status === "approved") void this.drain();
		return action;
	}

	approve(id: number): Action {
		const a = this.require(id);
		if (a.status !== "proposed") throw new Error(`action ${id} is ${a.status}, not proposed`);
		this.set(id, "approved");
		void this.drain();
		return this.require(id);
	}

	cancel(id: number): Action {
		const a = this.require(id);
		if (!["proposed", "approved"].includes(a.status))
			throw new Error(`action ${id} is ${a.status}; only proposed or approved actions cancel`);
		this.set(id, "cancelled");
		return this.require(id);
	}

	get(id: number): Action | undefined {
		const r = one<ActionRow>(this.db, "SELECT * FROM action WHERE id = ?", id);
		return r ? toAction(r) : undefined;
	}

	list(statuses?: ActionStatus[], limit = 50): Action[] {
		const where = statuses?.length ? `WHERE status IN (${statuses.map(() => "?").join(",")})` : "";
		return all<ActionRow>(
			this.db,
			`SELECT * FROM action ${where} ORDER BY id DESC LIMIT ?`,
			...(statuses ?? []),
			limit,
		).map(toAction);
	}

	/** Runs approved actions one at a time, oldest first. Screen-driving adapters must not overlap. */
	async drain(): Promise<void> {
		if (this.busy) return;
		this.busy = true;
		try {
			for (;;) {
				const next = one<ActionRow>(
					this.db,
					"SELECT * FROM action WHERE status = 'approved' ORDER BY id LIMIT 1",
				);
				if (!next) return;
				await this.execute(toAction(next));
			}
		} finally {
			this.busy = false;
		}
	}

	/** Actions left `running` by a restart go back to the owner as failed. */
	recover(): void {
		run(
			this.db,
			"UPDATE action SET status = 'failed', error = 'interrupted by a restart', updated_at = ? WHERE status = 'running'",
			nowIso(),
		);
	}

	private async execute(action: Action): Promise<void> {
		const adapter = this.adapters.get(action.adapter);
		this.set(action.id, "running");
		try {
			if (!adapter) throw new Error(`adapter ${action.adapter} is not loaded`);
			const result = await adapter.run(action.params, action);
			run(
				this.db,
				"UPDATE action SET status = 'done', result = ?, updated_at = ? WHERE id = ?",
				JSON.stringify(result),
				nowIso(),
				action.id,
			);
			this.onChange(this.require(action.id));
		} catch (err) {
			log.error("action failed", {
				id: action.id,
				adapter: action.adapter,
				error: errorMessage(err),
			});
			run(
				this.db,
				"UPDATE action SET status = 'failed', error = ?, updated_at = ? WHERE id = ?",
				errorMessage(err).slice(0, 2000),
				nowIso(),
				action.id,
			);
			this.onChange(this.require(action.id));
			return;
		}
		// Outside the try: the action itself already happened, so a bad follow-up must not mark it failed.
		const done = this.require(action.id);
		if (done.result?.followUp) {
			try {
				this.propose({
					...done.result.followUp,
					origin: `action ${action.id}`,
					parentId: action.id,
				});
			} catch (err) {
				log.error("follow-up proposal failed", { id: action.id, error: errorMessage(err) });
			}
		}
	}

	private set(id: number, status: ActionStatus): void {
		run(this.db, "UPDATE action SET status = ?, updated_at = ? WHERE id = ?", status, nowIso(), id);
	}

	private require(id: number): Action {
		const a = this.get(id);
		if (!a) throw new Error(`no action ${id}`);
		return a;
	}
}
