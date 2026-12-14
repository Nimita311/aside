import {
  GraphQLError, Kind, getNamedType, isInputObjectType, parse, visit,
  type DirectiveNode, type FieldDefinitionNode, type InputValueDefinitionNode, type GraphQLInputType,
} from 'graphql';

// Public field → original resolver key. Keep the complete contract in the SDL
// once, including arguments, defaults and documentation for both spellings.
type Names = Record<string, Record<string, string>>;
const automation = {execution: 'run', resultProjectIds: 'resultProjects'};
const execution = {command: 'script', instructionArtifact: 'prompt'};
const outputs: Names = {
  LinkTarget: {createdAt: 'created'},
  Entry: {createdAt: 'created', body: 'content'},
  Project: {createdAt: 'created', endedAt: 'ended', automationRuns: 'automationLog'},
  Action: {createdAt: 'created', delegationRuns: 'delegationLog'},
  Artifact: {createdAt: 'created', primaryContent: 'content'},
  SearchPage: {nodes: 'hits'},
  Query: {managedBacklinks: 'backlinks'},
  DeleteRecordCheck: {managedBacklinks: 'backlinks'},
  DeleteRecordPayload: {managedBacklinks: 'backlinks'},
  ManagedBacklink: {sourceHandle: 'handle'},
  ManagedBacklinkPage: {targetHandle: 'handle'},
  Instance: {inWorkspace: 'workspace', automationRuns: 'automationLog'},
  ModelOption: {selector: 'name', vendorModelId: 'model'},
  Automation: {...automation, nextRunAt: 'next', runs: 'log'},
  AutomationRunDefinition: execution,
  AutomationRun: {launchedPrompt: 'prompt', scheduledFor: 'occurrence', startedAt: 'started', finishedAt: 'finished'},
  ShowPayload: {browserUrl: 'url'},
  CalendarDiagnostic: {authorization: 'auth'},
  CalendarActionState: {actionId: 'id'},
  CalendarFailure: {actionId: 'id'},
  CalendarIssue: {actionId: 'id'},
  CalendarChange: {actionId: 'id'},
  ValidationCheck: {label: 'name'},
};

const entryBody = {body: 'content', bodyFile: 'contentFile'};
const recordLink = {id: 'existingId'};
const inputs: Names = {
  ProjectLinkInput: recordLink, ActionLinkInput: recordLink, ArtifactLinkInput: recordLink,
  CaptureInput: entryBody, UpdateEntryInput: entryBody,
  UpdateProjectInput: {endedAt: 'ended'},
  UpdateArtifactInput: {upsertAttachments: 'attachments'},
  CreateAutomationInput: automation, UpdateAutomationInput: automation,
  AutomationRunInput: execution, AutomationRunPatchInput: execution,
  DelegationInput: {execution: 'run'}, AgentRunInput: {instructionArtifact: 'prompt'},
  EntryBrowseWhere: {projectId: 'project', actionId: 'action', contains: 'search'},
  ProjectWhere: {outgoingProjectIds: 'relatedTo'},
  OccurrenceWhere: {templateId: 'template'},
  ShowInput: {
    projectId: 'project', actionId: 'action', entryId: 'entry', artifactId: 'artifact',
    handle: 'url', timelineSourceUrl: 'source', assetPath: 'asset', contains: 'search',
  },
};

export function resolverField(type: string, name: string): string {
  return outputs[type]?.[name] ?? name;
}

function withAliases<T extends FieldDefinitionNode | InputValueDefinitionNode>(fields: readonly T[], names: Record<string, string>) {
  return fields.flatMap(field => {
    const name = field.name.value;
    const alias = names[name];
    if (!alias) return [field];
    // A required input cannot be deprecated or satisfied by a second spelling.
    if (field.kind === Kind.INPUT_VALUE_DEFINITION && field.type.kind === Kind.NON_NULL_TYPE && !field.defaultValue) return [field];
    const deprecated: DirectiveNode = {
      kind: Kind.DIRECTIVE, name: {kind: Kind.NAME, value: 'deprecated'},
      arguments: [{kind: Kind.ARGUMENT, name: {kind: Kind.NAME, value: 'reason'}, value: {kind: Kind.STRING, value: `Use ${name}.`}}],
    };
    return [field, {...field, name: {...field.name, value: alias}, directives: [...field.directives ?? [], deprecated]}];
  });
}

export function schemaWithAliases(sdl: string) {
  return visit(parse(sdl), {
    ObjectTypeDefinition(node) {
      const names = outputs[node.name.value];
      if (names) return {...node, fields: withAliases(node.fields ?? [], names)};
    },
    InterfaceTypeDefinition(node) {
      const names = outputs[node.name.value];
      if (names) return {...node, fields: withAliases(node.fields ?? [], names)};
    },
    InputObjectTypeDefinition(node) {
      const names = inputs[node.name.value];
      if (names) return {...node, fields: withAliases(node.fields ?? [], names)};
    },
  });
}

// Record mutations normalize during preflight and retain the original names
// for validation paths. Query filters and navigation use the same mapping.
export function inputFields(type: string, input: Record<string, unknown>) {
  const names = inputs[type];
  if (!names) return input;
  return Object.fromEntries(Object.entries(input).map(([key, value]) => {
    const alias = names[key];
    if (alias && Object.hasOwn(input, alias)) throw new GraphQLError(`Provide either ${key} or ${alias}, not both.`);
    return [alias ?? key, value];
  }));
}

export function suppliedField(type: string, input: Record<string, unknown>, original: string) {
  const names = inputs[type];
  return Object.keys(input).find(key => names?.[key] === original) ?? original;
}

// Follow the coerced schema types through boolean predicates, relations and
// search groups. Never rewrite user text or mutate a shared variable.
function normalize(value: unknown, type: GraphQLInputType): unknown {
  const named = getNamedType(type);
  if (value == null || !isInputObjectType(named)) return value;
  if (Array.isArray(value)) return value.map(item => normalize(item, named));
  const fields = named.getFields();
  const children = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item, fields[key].type)]));
  return inputFields(named.name, children);
}

export function normalizeFieldArguments(args: Record<string, unknown>, definitions: readonly {name: string; type: GraphQLInputType}[]) {
  const result = {...args};
  for (const {name, type} of definitions) {
    if (Object.hasOwn(args, name)) result[name] = normalize(args[name], type);
  }
  return result;
}
