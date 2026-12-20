import type { Clue, PuzzleSpec } from "../domain/types.ts";
import type { PuzzleSolver } from "../domain/puzzle-solver.ts";
import { exhaustivePuzzleSolver } from "../constraints/solver.ts";
import type { HumanDeductionTrace } from "./human-deduction.ts";
import { evaluateHumanDeductionTrace } from "./human-deduction.ts";

export {
  assessDifficultyProfileV5,
  assessPuzzleDifficulty,
  assessPuzzleDifficultyV5,
  DIFFICULTY_MODEL_VERSION,
} from "./difficulty-assessment.ts";
export { evaluateHumanDeductionTraceV5 } from "./human-deduction-v5.ts";
export { DIFFICULTY_BANDS_V5, DIFFICULTY_MODEL_V5 } from "./difficulty-profile.ts";
export type { DifficultyAssessmentV5, DifficultyMetricV5, DifficultyProfileV1 } from "./difficulty-profile.ts";
export type { HumanDeductionStepV5, HumanDeductionTraceV5 } from "./human-deduction-v5.ts";
export { evaluateHumanDeductionTrace } from "./human-deduction.ts";

export interface PuzzleQuality {
  unique: boolean;
  redundantClueIds: string[];
  clueDiversity: { distinctKinds: number; kinds: string[] };
  readability: { unreadableClueIds: string[] };
  humanSolve: HumanDeductionTrace;
}

/** Whether rendered clue prose is present and contains no unresolved placeholders. */
export function isClueTextReadable(text: string): boolean {
  return Boolean(text.trim()) && !/\b(undefined|null)\b/i.test(text);
}

export function evaluatePuzzleQuality(spec: PuzzleSpec, clues: readonly Clue[], solver: PuzzleSolver = exhaustivePuzzleSolver): PuzzleQuality {
  const unique = solver.countSolutions(spec, clues, 2) === 1;
  const redundantClueIds = clues.filter(clue => solver.countSolutions(spec, clues.filter(candidate => candidate.id !== clue.id), 2) === 1).map(clue => clue.id);
  const kinds = [...new Set(clues.map(clue => clue.constraint.kind))].sort();
  return {
    unique,
    redundantClueIds,
    clueDiversity: { distinctKinds: kinds.length, kinds },
    readability: { unreadableClueIds: clues.filter(clue => !isClueTextReadable(clue.text)).map(clue => clue.id) },
    humanSolve: evaluateHumanDeductionTrace(spec, clues),
  };
}
