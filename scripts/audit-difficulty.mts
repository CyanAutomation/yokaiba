import { auditDifficultyCorpus } from "../src/generation/audit.ts";
import { championshipCircuitTemplate } from "../src/templates/championship-circuit.ts";
import { championshipBridgeTemplate } from "../src/templates/championship-bridge.ts";
import { openDivisionTemplate } from "../src/templates/open-division.ts";
import { tournamentOrderTemplate } from "../src/templates/tournament-order.ts";
import { tournamentOrderV2Template } from "../src/templates/tournament-order-v2.ts";

const rawSampleSize = process.argv[2];
const sampleSize = rawSampleSize === undefined ? undefined : Number(rawSampleSize);
if (sampleSize !== undefined && (!Number.isInteger(sampleSize) || sampleSize < 1)) throw new Error("usage: npm run audit:difficulty -- [positive sample size]");

const audit = [tournamentOrderTemplate, tournamentOrderV2Template, openDivisionTemplate, championshipBridgeTemplate, championshipCircuitTemplate]
  .map(template => auditDifficultyCorpus(template, { sampleSize }));
console.log(JSON.stringify({ generatedAt: new Date().toISOString(), audit }, null, 2));
