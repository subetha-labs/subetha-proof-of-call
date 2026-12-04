/**
 * The worker service's brains: the existing agent-mode brains (agents/worker/src/{agent,brains}.ts), one per task,
 * bounded in turns (maxCalls + 3) and output tokens per turn, plus the labelled no-call test worker (K-8).
 */
import type { TaskBody } from "../../../packages/protocol/src/witness.js";
import { quoteFirstValues, scriptedBrain, subHireBrain, type Brain } from "../../worker/src/agent.js";
import { actionLoopBrain, anthropicApiComplete, memoryOnlyBrain } from "../../worker/src/brains.js";
import { maxTurnsFor, type WorkerServiceConfig } from "./config.js";

export function brainFactory(config: Pick<WorkerServiceConfig, "brain" | "model" | "maxTokens">): (task: TaskBody) => Brain {
  const model = config.model === undefined ? {} : { model: config.model };
  return (task) => {
    switch (config.brain) {
      case "anthropic-api":
        // The SDK finds the credential in the environment (ANTHROPIC_API_KEY); this code never reads it.
        return actionLoopBrain("anthropic-api", anthropicApiComplete({ ...model, maxTokens: config.maxTokens }), { maxTurns: maxTurnsFor(task.maxCalls) });
      case "scripted":
        // Deterministic stand-in: each API of the task once, then an answer quoting the responses.
        return scriptedBrain(task.apis.map((api) => ({ call: api.id })), (outcomes) => quoteFirstValues(outcomes));
      case "sub-hire":
        // Deterministic sub-hire brain (delegated mode): hires the first configured child once, else the scripted path.
        return subHireBrain();
      case "memory-only":
        // The labelled no-call test worker; with WORKER_MODEL set it asks the API once for an answer from memory.
        return memoryOnlyBrain(config.model === undefined ? undefined : anthropicApiComplete({ ...model, maxTokens: config.maxTokens }));
    }
  };
}
