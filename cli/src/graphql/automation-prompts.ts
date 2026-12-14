import { GraphQLError } from 'graphql';
import { errorMessage } from '../core/error.js';
import { readPromptContent } from '../source/automation-prompt.js';
import { prepareCreateArtifacts, type PreparedArtifactCreate } from '../mcp/tools/artifact.js';
import type { Store } from '../source/store.js';
import { authoredAutomationPrompts } from './inputs.js';

/** Preflight all prompt references and creates before the owner can write. */
export function prepareAutomationPrompts(store: Store, args: Record<string, any>): (() => void) | undefined {
  const requests = authoredAutomationPrompts(args);
  if (!requests.length) return;
  const plans = new Map<string, PreparedArtifactCreate>();
  try {
    const creates = requests.flatMap(request => request.create ? [{create: request.create, now: request.now}] : []);
    for (const plan of prepareCreateArtifacts(store, creates)) plans.set(plan.id, plan);
    for (const request of requests) {
      const plan = plans.get(request.id);
      const artifact = plan?.artifact ?? store.getArtifact(request.id);
      if (!artifact) throw new Error(`Prompt artifact "${request.id}" not found. Query artifacts for its exact ID, or provide instructionArtifact.create.`);
      if (!plan) {
        const issue = store.getRecordSourceHealth('artifact', request.id).issues.find(issue => issue.severity === 'error');
        if (issue) throw new Error(`Invalid prompt artifact: ${request.id} (${issue.message})`);
      }
      readPromptContent(store.getDataDir(), request.id, artifact, plan?.contentFile);
    }
  } catch (error) {
    throw new GraphQLError(`Invalid automation prompt: ${errorMessage(error)}`);
  }
  if (!plans.size) return;
  let committed = false;
  return () => {
    if (committed) return;
    committed = true;
    for (const plan of plans.values()) plan.commit();
  };
}
