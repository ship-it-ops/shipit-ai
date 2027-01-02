// Types
export { DEPENDENCY_EDGE_PATTERN, OWNERSHIP_EDGE_PATTERN } from './types/graph-edges.js';

export type { CanonicalNode, CanonicalEdge, CanonicalEntity } from './types/canonical.js';

export type {
  PropertyClaim,
  ResolutionStrategy,
  EdgeClaim,
  ClaimResolutionResult,
} from './types/claims.js';

export type {
  SchemaMode,
  SchemaPropertyDef,
  SchemaNodeTypeDef,
  SchemaRelTypeDef,
  RelTypeSemantics,
  ShipItSchema,
} from './types/schema.js';

export type {
  EventEnvelope,
  EventHandler,
  EventBusClient,
  EventKind,
  SyncCompletedControl,
} from './types/events.js';

export type { RenameSignal, MergeEvent, IdentityMatchStep } from './types/identity.js';

export type {
  CypherQueryRequest,
  CypherQueryResponse,
  CypherQueryError,
} from './types/query-api.js';

export type {
  ResolvedProperty,
  EntityClaims,
  ConflictRow,
  VerificationStatus,
  ConfidenceBreakdown,
  BreakdownTerm,
} from './types/claims-api.js';

export type {
  SchemaSnapshot,
  SchemaDiff,
  SchemaTypeChange,
  SchemaWithHistory,
  MigrationImpact,
  MigrationPreview,
  SchemaVersionConflict,
} from './types/schema-api.js';

export type {
  TeamSummary,
  TeamDetail,
  TeamOwnedEntity,
  TeamMember,
  OnCallAssignment,
} from './types/team-api.js';

export type {
  ReconciliationCandidate,
  CandidateDetail,
  MergeEventSummary,
  ReconciliationStats,
} from './types/reconciliation-api.js';

// Identity utilities
export {
  buildCanonicalId,
  buildScopedCanonicalId,
  buildPersonCanonicalId,
  parseCanonicalId,
  isValidCanonicalId,
} from './identity/canonical-id.js';

export { buildLinkingKey, parseLinkingKey } from './identity/linking-key.js';

export type { ConnectorType } from './identity/linking-key.js';

// Schema
export { parseSchemaFile } from './schema/parser.js';
export { validateSchema, validateSchemaRelationships } from './schema/validator.js';
export { DEFAULT_SCHEMA } from './schema/defaults.js';
export { DEFAULT_OWNERSHIP_REL_TYPES, getOwnershipRelTypes } from './schema/semantics.js';

// Utilities
export {
  computeEffectiveConfidence,
  computeFieldConfidence,
  deriveVerificationStatus,
  decayLoss,
  weeksSince,
  DEFAULT_CONFIDENCE_TUNING,
} from './utils/confidence.js';
export type {
  ConfidenceTuning,
  FieldConfidenceOptions,
  VerificationStatusInput,
} from './utils/confidence.js';

// Event-version (freshness/ordering token) + content-dedup-key helpers
export {
  deriveTimeVersion,
  deriveContentVersion,
  deriveNodeContentHash,
  isContentVersion,
  CONTENT_VERSION_PREFIX,
} from './utils/event-version.js';

// Source reliability / independence registry
export {
  SOURCE_RELIABILITY,
  SOURCE_PRIORITY_ORDER,
  sourceKey,
  getSourceReliability,
  independenceGroup,
  sourceRank,
  isDerivedFrom,
  pickManualOverride,
  resolutionCandidates,
  isConnectorSource,
} from './config/source-reliability.js';
export type { SourceReliabilityEntry } from './config/source-reliability.js';

// Auth / request context
export {
  SYSTEM_CONTEXT,
  GRAPH_QUERY_CAPABILITY,
  hasCapability,
  buildCapabilitySet,
} from './auth/request-context.js';
export type {
  AuthPrincipal,
  AuthProvider,
  AuthRole,
  RequestContext,
} from './auth/request-context.js';
export {
  TOKEN_PREFIX,
  TOKEN_SEPARATOR,
  splitToken,
  hashSecret,
  constantTimeEqual,
  formatToken,
} from './auth/token-crypto.js';
export { verifyGitHubWebhookSignature } from './auth/github-webhook.js';

// The read-only check for caller-written Cypher (Query Playground, graph_query)
export { checkReadOnlyCypher, cypherCodeText, isInternalLabel } from './cypher/read-only-guard.js';
export type { ReadOnlyCypherVerdict, ReadOnlyCypherRefusal } from './cypher/read-only-guard.js';

// Config
export {
  loadConfig,
  loadSecretsRegistry,
  deepMerge,
  findConfigPaths,
  configSchema,
  connectorInstanceSchema,
  resolveAppCredentials,
  LOGICAL_SECRETS,
  secretsRegistrySchema,
  KUBERNETES_WORKLOAD_KINDS,
  KUBERNETES_DEFAULT_MAPPING,
  KNOWLEDGE_EMBEDDING_DIMENSIONS,
} from './config/index.js';
export type {
  Config,
  LoadConfigOptions,
  ConfigPaths,
  ConnectorInstanceConfig,
  GitHubConnectorConfig,
  GitHubKnowledgeConfig,
  LastRun,
  ResolvedAppCredentials,
  AppLike,
  AccessControlConfig,
  AuthConfig,
  AiConfig,
  AiModelConfig,
  KnowledgeConfig,
  SecretEntry,
  SecretsRegistry,
  KubernetesConnectorConfig,
  KubernetesMappingConfig,
  KubernetesScopeConfig,
  KubernetesAccessConfig,
  KubernetesWorkloadKind,
} from './config/index.js';
