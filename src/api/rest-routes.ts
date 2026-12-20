import type { PuzzleTemplate } from "../domain/types.ts";
import { GENERATOR_VERSION, SOLVER_VERSION } from "../generation/generator.ts";
import { scenarioSummary } from "../catalogue.ts";
import { generationRoute } from "./generation-route.ts";
import { outcomeRoute } from "./outcome-route.ts";
import { feedbackRoute } from "./feedback-route.ts";
import { hintRoute, verificationRoute } from "./puzzle-action-routes.ts";
import type { RestRouterOptions } from "./router-options.ts";
import { json } from "./json-response.ts";
import type { RouteHandler } from "./route-resolution.ts";

export const SCENARIOS_CACHE_CONTROL = "public, max-age=300, s-maxage=300, must-revalidate";
export const VERSION_CACHE_CONTROL = "no-cache";

function publicCapabilities(templates: readonly PuzzleTemplate[], puzzleTokenSecret?: string, hasOutcomeSink = false, hasFeedbackSink = false) {
  const locales = new Set<string>();
  const scenarios = templates.map(template => {
    for (const locale of template.metadata?.locales.supported ?? []) locales.add(locale);
    const [minimumLevel, maximumLevel] = template.metadata?.difficultyCalibration.levelRange ?? [1, 12];
    return { id: template.id, difficultyLevels: Array.from({ length: maximumLevel - minimumLevel + 1 }, (_value, index) => minimumLevel + index) };
  });
  return {
    apiVersion: "v1",
    features: { answerVerification: Boolean(puzzleTokenSecret), conditionalGet: true, difficultySelection: true, difficultyModelSelection: true, feedback: Boolean(puzzleTokenSecret && hasFeedbackSink), hints: Boolean(puzzleTokenSecret), outcomeTelemetry: Boolean(puzzleTokenSecret && hasOutcomeSink), seedFallback: true },
    difficultyModels: {
      default: "yokaiba-difficulty-v5",
      supported: ["yokaiba-difficulty-v4", "yokaiba-difficulty-v5"],
      comparisonMode: "compare",
      v5CalibrationStatus: "provisional",
    },
    locales: [...locales].sort(),
    scenarios,
  };
}

export function createRestRoutes(templates: readonly PuzzleTemplate[], options: RestRouterOptions): Map<string, RouteHandler> {
  const byId = new Map(templates.map(template => [template.id, template]));
  const protectedSecrets = [options.puzzleTokenSecret, ...(options.puzzleTokenPreviousSecrets ?? [])]
    .filter((secret): secret is string => Boolean(secret));
  return new Map<string, RouteHandler>([
    ["GET /v1/scenarios", async () => json({ scenarios: templates.map(scenarioSummary) }, 200, { "cache-control": SCENARIOS_CACHE_CONTROL })],
    ["GET /v1/capabilities", async () => json({
      ...publicCapabilities(templates, options.puzzleTokenSecret, Boolean(options.recordOutcome), Boolean(options.recordFeedback)),
    }, 200, { "cache-control": SCENARIOS_CACHE_CONTROL })],
    ["GET /v1/version", async () => json({ serviceVersion: options.serviceVersion ?? "0.1.0", buildSha: options.buildSha ?? "local", generatorVersion: GENERATOR_VERSION, solverVersion: options.solverVersion ?? options.solver?.version ?? SOLVER_VERSION }, 200, { "cache-control": VERSION_CACHE_CONTROL })],
    ["POST /v1/events", request => outcomeRoute(request, byId, options.recordOutcome, protectedSecrets)],
    ["POST /v1/feedback", request => feedbackRoute(request, byId, protectedSecrets, options.recordFeedback)],
    ["POST /v1/puzzles/hint", request => hintRoute(request, byId, protectedSecrets)],
    ["POST /v1/puzzles/verify", request => verificationRoute(request, byId, protectedSecrets)],
    ["GET /v1/puzzles/generate", (request, url) => generationRoute(request, url, byId, options)],
    ["POST /v1/puzzles/generate", (request, url) => generationRoute(request, url, byId, options)],
  ]);
}
