import { z } from "zod";
import type { Ctx } from "../../core/context.ts";
import { tx } from "../../core/db.ts";
import type { Extractor } from "../../core/module.ts";
import { noonOf } from "../../core/ontology.ts";
import { addDays } from "../../core/time.ts";
import type { Doc } from "../../core/vault.ts";
import { BIOMARKER_NAMES } from "./labs.ts";
import { SOURCES } from "./metrics.ts";
import { writeDay } from "./store.ts";

/** Document kinds the health module reads: lab reports, visit notes, body scans, vaccinations. */

const Day = z.string().nullable().describe("YYYY-MM-DD or null");
const Num = z.number().nullable();

export const LabReport = z.object({
	collectedDate: Day.describe(
		"Date the sample was collected (or reported, if collection is not printed), YYYY-MM-DD",
	),
	lab: z.string().nullable(),
	results: z.array(
		z.object({
			name: z
				.string()
				.describe(
					`Canonical snake_case name. Use one of these when it matches: ${BIOMARKER_NAMES.join(", ")}. Otherwise invent a clear snake_case name.`,
				),
			rawName: z.string().describe("The test name exactly as printed"),
			value: Num.describe("The numeric result as printed, or null when it is not a number"),
			valueText: z
				.string()
				.nullable()
				.describe("The result text when not a plain number, e.g. '<0.5' or 'Negative'"),
			unit: z.string().nullable(),
			refLow: Num.describe("Printed reference range lower bound"),
			refHigh: Num.describe("Printed reference range upper bound"),
			flag: z.string().nullable().describe("H, L, or the printed flag; null if none"),
		}),
	),
});

export const ClinicalNote = z.object({
	visitDate: Day,
	provider: z.string().nullable(),
	facility: z.string().nullable(),
	specialty: z.string().nullable(),
	reason: z.string().nullable().describe("Why the visit happened, in the note's words"),
	summary: z.string().describe("Two or three plain sentences: what was found and what was decided"),
	diagnoses: z.array(
		z.object({
			name: z.string(),
			status: z.enum(["active", "resolved", "suspected", "ruled_out"]),
			note: z.string().nullable(),
		}),
	),
	medications: z.array(
		z.object({
			name: z.string(),
			dose: z.string().nullable(),
			frequency: z.string().nullable(),
			start: Day,
			stop: Day,
			purpose: z.string().nullable(),
		}),
	),
	recommendations: z.array(z.object({ text: z.string(), due: Day })),
	followUp: z.object({ date: Day, what: z.string() }).nullable(),
	vitals: z
		.object({ systolic: Num, diastolic: Num, heartRate: Num, weightKg: Num, temperatureC: Num })
		.nullable(),
});

export const BodyComposition = z.object({
	date: Day,
	device: z.string().nullable(),
	weightKg: Num,
	bodyFatPct: Num,
	skeletalMuscleKg: Num,
	leanMassKg: Num,
	visceralFatLevel: Num,
	bmrKcal: Num,
});

export const Vaccinations = z.object({
	records: z.array(
		z.object({
			vaccine: z.string(),
			date: Day,
			dose: z.string().nullable(),
			provider: z.string().nullable(),
		}),
	),
});

export function slug(s: string): string {
	return s
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^\p{L}\p{N}]+/gu, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 60);
}

function dayOf(doc: Doc, d: string | null): string {
	return d ?? doc.docDate ?? doc.createdAt.slice(0, 10);
}

export function applyLabReport(ctx: Ctx, doc: Doc, data: z.infer<typeof LabReport>): string {
	const day = dayOf(doc, data.collectedDate);
	const panel = ctx.onto.upsert({
		type: "lab_panel",
		key: doc.id,
		title: `${data.lab ?? "Lab results"}, ${day}`,
		props: { date: day, lab: data.lab, count: data.results.length, docId: doc.id },
		source: SOURCES.labs,
	});
	ctx.onto.link(panel.id, "from", `document:${doc.id}`);
	let n = 0;
	tx(ctx.db, () => {
		for (const r of data.results) {
			if (r.value === null) continue;
			ctx.onto.observe({
				metric: `lab.${slug(r.name).replace(/-/g, "_")}`,
				at: noonOf(day, ctx.cfg.owner.timezone),
				value: r.value,
				unit: r.unit,
				text: r.valueText,
				entityId: panel.id,
				source: SOURCES.labs,
				meta: {
					rawName: r.rawName,
					refLow: r.refLow,
					refHigh: r.refHigh,
					flag: r.flag,
					valueText: r.valueText,
					docId: doc.id,
					panelId: panel.id,
				},
			});
			n++;
		}
	});
	return `${n} lab results from ${day}`;
}

export function applyClinicalNote(ctx: Ctx, doc: Doc, data: z.infer<typeof ClinicalNote>): string {
	const day = dayOf(doc, data.visitDate);
	const visit = ctx.onto.upsert({
		type: "clinical_visit",
		key: doc.id,
		title: `${data.specialty ?? data.facility ?? "Doctor visit"}, ${day}`,
		props: { ...data, date: day, docId: doc.id },
		source: SOURCES.clinical,
	});
	ctx.onto.link(visit.id, "from", `document:${doc.id}`);
	for (const dx of data.diagnoses) {
		const e = ctx.onto.upsert({
			type: "condition",
			key: slug(dx.name),
			title: dx.name,
			props: { status: dx.status, note: dx.note, since: day, lastSeen: day },
			source: SOURCES.clinical,
			merge: true,
		});
		ctx.onto.link(visit.id, "noted", e.id);
	}
	for (const m of data.medications) {
		const e = ctx.onto.upsert({
			type: "medication",
			key: slug(m.name),
			title: m.name,
			props: { ...m, prescribedOn: day },
			source: SOURCES.clinical,
			merge: true,
		});
		ctx.onto.link(visit.id, "prescribed", e.id);
	}
	data.recommendations.forEach((r, i) => {
		const e = ctx.onto.upsert({
			type: "recommendation",
			key: `${doc.id}-${i}`,
			title: r.text,
			props: { text: r.text, due: r.due, from: day },
			source: SOURCES.clinical,
		});
		ctx.onto.link(visit.id, "advised", e.id);
	});
	const v = data.vitals;
	if (v) {
		const put = (metric: string, value: number | null) => {
			if (value !== null) writeDay(ctx, { metric, day, value, source: SOURCES.clinical });
		};
		put("bp.systolic", v.systolic);
		put("bp.diastolic", v.diastolic);
		put("hr.resting", v.heartRate);
		put("body.weight", v.weightKg);
	}
	if (data.followUp?.date) {
		ctx.insights.raise({
			key: `health.followup.${doc.id}`,
			module: "health",
			level: "digest",
			title: `Follow-up due ${data.followUp.date}`,
			body: data.followUp.what,
			evidence: [`From ${visit.title}`],
			suggestions: [{ label: "Open the note", href: `/vault/${doc.id}` }],
			expiresAt: `${addDays(data.followUp.date, 14)}T00:00:00Z`,
		});
	}
	return data.summary;
}

export function applyBodyComposition(
	ctx: Ctx,
	doc: Doc,
	d: z.infer<typeof BodyComposition>,
): string {
	const day = dayOf(doc, d.date);
	const put = (metric: string, value: number | null) => {
		if (value !== null) writeDay(ctx, { metric, day, value, source: SOURCES.bodycomp });
	};
	put("body.weight", d.weightKg);
	put("body.fat_pct", d.bodyFatPct);
	put("body.muscle_kg", d.skeletalMuscleKg);
	put("body.lean_kg", d.leanMassKg);
	put("body.visceral_fat", d.visceralFatLevel);
	return `Body scan ${day}: ${[d.weightKg && `${d.weightKg} kg`, d.bodyFatPct && `${d.bodyFatPct}% fat`].filter(Boolean).join(", ")}`;
}

export function applyVaccinations(ctx: Ctx, doc: Doc, d: z.infer<typeof Vaccinations>): string {
	for (const r of d.records) {
		const e = ctx.onto.upsert({
			type: "vaccination",
			key: `${slug(r.vaccine)}-${r.date ?? doc.id}`,
			title: r.vaccine,
			props: { ...r, docId: doc.id },
			source: SOURCES.vax,
		});
		ctx.onto.link(e.id, "from", `document:${doc.id}`);
	}
	return `${d.records.length} vaccination record(s)`;
}

const COPY =
	"Copy every value exactly as printed. Never estimate, convert units, or fill in a value the document does not show.";

export function healthExtractors(ctx: Ctx): Extractor[] {
	return [
		{
			kind: "lab_report",
			domain: "health",
			description: "Blood, urine, or other lab test results with values and reference ranges",
			prompt: `Extract every test result in the report, one entry per test, including normal ones. ${COPY} Map each test to a canonical name from the list when it is the same test, whatever the language of the report.`,
			schema: LabReport,
			apply: async (doc, data) => applyLabReport(ctx, doc, LabReport.parse(data)),
		},
		{
			kind: "clinical_note",
			domain: "health",
			description:
				"A doctor's visit note, discharge summary, prescription, referral, or diagnosis letter",
			prompt: `Extract what the clinician found, prescribed, and recommended. ${COPY} Write the summary in plain English even when the note is in another language.`,
			schema: ClinicalNote,
			apply: async (doc, data) => applyClinicalNote(ctx, doc, ClinicalNote.parse(data)),
		},
		{
			kind: "body_composition",
			domain: "health",
			description: "A body composition scan report (InBody, DEXA, smart scale printout)",
			prompt: `Extract the body composition measurements. ${COPY}`,
			schema: BodyComposition,
			apply: async (doc, data) => applyBodyComposition(ctx, doc, BodyComposition.parse(data)),
		},
		{
			kind: "vaccination_record",
			domain: "health",
			description: "A vaccination card or immunization record",
			prompt: `Extract every vaccination with its date. ${COPY}`,
			schema: Vaccinations,
			apply: async (doc, data) => applyVaccinations(ctx, doc, Vaccinations.parse(data)),
		},
	];
}
