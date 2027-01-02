import type { Tool } from '../server.ts';
import { apiCatalog } from './api-catalog.ts';
import { epics } from './epics.ts';
import { health } from './health.ts';
import { hooks } from './hooks.ts';
import { initialize } from './initialize.ts';
import { intelligence } from './intelligence.ts';
import { kb } from './kb.ts';
import { productivity } from './productivity.ts';
import { projects } from './projects.ts';
import { skills } from './skills.ts';
import { specs } from './specs.ts';
import { tasks } from './tasks.ts';
import { team } from './team.ts';
import { userConfig } from './user-config.ts';

/** Every tool, in the order that clients see. */
export const TOOLS: readonly Tool[] = [
  health,
  initialize,
  intelligence,
  productivity,
  kb,
  skills,
  apiCatalog,
  team,
  userConfig,
  projects,
  epics,
  specs,
  tasks,
  hooks,
];
