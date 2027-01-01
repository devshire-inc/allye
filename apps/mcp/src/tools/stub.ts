import type { Tool } from '../server.ts';

/** The place of a tool that is not ported yet. Clients do not see it, and the contract check lists it as pending. */
export const notBuilt = (name: string): Tool => ({
  name,
  description: '',
  inputSchema: { type: 'object' },
  isStub: true,
  run: () => Promise.reject(new Error(`The tool ${name} is not built yet`)),
});
