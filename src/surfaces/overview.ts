import type { Kernel } from "../core/kernel.ts";
import { errorMessage } from "../core/log.ts";
import { getMe } from "../core/me.ts";
import { ageOn } from "../core/time.ts";

/** The whole system's state as one object: what an agent reads before answering anything. */
export async function overview(k: Kernel) {
	const { ctx } = k;
	const me = getMe(ctx.onto);
	const modules: Record<string, string> = {};
	for (const m of k.modules) {
		if (!m.brief) continue;
		try {
			modules[m.id] = await m.brief(ctx);
		} catch (err) {
			modules[m.id] = `brief failed: ${errorMessage(err)}`;
		}
	}
	return {
		today: ctx.today(),
		timezone: ctx.cfg.owner.timezone,
		owner: {
			...me,
			age: me.birthDate ? ageOn(me.birthDate, ctx.today()) : null,
			facts: me.facts?.slice(-30),
		},
		modules,
		findings: ctx.insights.list({ status: ["open", "seen"], limit: 25 }).map((i) => ({
			id: i.id,
			module: i.module,
			level: i.level,
			title: i.title,
			body: i.body,
		})),
		waitingForApproval: ctx.actions
			.list(["proposed"])
			.map((a) => ({ id: a.id, title: a.title, adapter: a.adapter })),
		documentsWaiting: ctx.vault.pending(100).length,
	};
}
