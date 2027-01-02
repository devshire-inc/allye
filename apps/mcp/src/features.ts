import { PROMPTS } from './prompts.ts';
import { RESOURCES } from './resources.ts';
import type { Features } from './server.ts';
import { TOOLS } from './tools/index.ts';

/** What this server offers. */
export const FEATURES: Features = {
  tools: TOOLS.filter(({ isStub }) => !isStub),
  prompts: PROMPTS,
  resources: RESOURCES,
};
