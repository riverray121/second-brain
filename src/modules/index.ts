import type { BrainModule } from "../core/module.ts";
import { actModule } from "./act/index.ts";
import { adminModule } from "./admin/index.ts";
import { calendarModule } from "./calendar/index.ts";
import { financeModule } from "./finance/index.ts";
import { foodModule } from "./food/index.ts";
import { healthModule } from "./health/index.ts";
import { journalModule } from "./journal/index.ts";
import { mailModule } from "./mail/index.ts";
import { photosModule } from "./photos/index.ts";
import { taxModule } from "./tax/index.ts";

/** Every module that exists. `config/brain.yaml` chooses which run. */
export const allModules: BrainModule[] = [
	healthModule,
	financeModule,
	journalModule,
	taxModule,
	foodModule,
	adminModule,
	calendarModule,
	actModule,
	mailModule,
	photosModule,
];
