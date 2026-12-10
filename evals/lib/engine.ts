// The extension's own engine client for an eval target, built the way the
// background builds it from settings, with the runner's fetch so replies are
// recorded and replayed. Evals measure exactly the requests the extension
// sends: same prompts, same schemas, same parsing.

import type { RunContext } from "offline-evals";
import { createEngineClient, type EngineClient } from "../../packages/extension/background/engines/index";
import { DEFAULT_SETTINGS } from "../../packages/extension/lib/settings";

export function engineFor({ target, fetch }: RunContext): EngineClient {
  if (!target) {
    throw new Error("this suite needs a model target");
  }
  return createEngineClient(
    { ...DEFAULT_SETTINGS, engine: target.engine, endpoint: target.endpoint, model: target.model, apiKey: target.apiKey, useModel: true },
    { fetchFn: fetch },
  );
}
