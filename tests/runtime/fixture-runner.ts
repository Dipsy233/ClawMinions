import { LlmRunner } from '../../src/runners/llm-loop/index.js';
import type { ModelAdapter } from '../../src/core/types/index.js';

/** Bound scripted Runtime wakes if a fixture misses its explicit exit tool. */
export function fixtureRunner(adapter: ModelAdapter): LlmRunner {
  return new LlmRunner(adapter, { maxSteps: 8 });
}
