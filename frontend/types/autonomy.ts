export type Responsibility =
  | 'calendar'
  | 'lighting'
  | 'cluster'
  | 'evolution'
  | 'automations';
export type TaskKind =
  | 'automation'
  | 'calendar_discovery'
  | 'calendar_event'
  | 'sports_discovery'
  | 'game_lighting'
  | 'cluster_maintenance'
  | 'evolution'
  | 'daily_summary';
export interface ResponsibilityConfig {
  enabled: boolean;
  intervalSeconds: number;
  instructions: string;
  weekdays: number[];
  months: number[];
}
export interface GameLightingConfig extends ResponsibilityConfig {
  scene: string;
  catchUpMinutes: number;
  lightIds: string[];
  team: string;
  sports: ('football' | 'mens_basketball')[];
}
export interface LightingRule extends GameLightingConfig {
  id: string;
  title: string;
}
export interface AutomationRule extends ResponsibilityConfig {
  id: string;
  title: string;
  allowedTools: string[];
  dailyTimes: string[];
  catchUpMinutes: number;
}
export interface AutonomyConfig {
  version: 2;
  enabled: boolean;
  timezone: 'America/Detroit';
  responsibilities: {
    calendar: ResponsibilityConfig & {
      calendarId: string;
      sources: string[];
      preferences: string;
      reminderMinutes: number[];
    };
    lighting: GameLightingConfig & { rules: LightingRule[] };
    cluster: ResponsibilityConfig & {
      contexts: string[];
      excludedNamespaces: string[];
      configurationSource: 'cluster_managed';
      lanVerificationSource: string;
      maintenancePolicy: string;
    };
    evolution: ResponsibilityConfig;
    automations: { enabled: boolean; rules: AutomationRule[] };
  };
  expansionPolicy: 'propose';
  maxToolCalls: number;
  maxRunSeconds: number;
  maxAttempts: number;
  maxPendingActions: number;
  maxRunsStored: number;
}
export type AutomationPlan =
  | { type: 'automation'; rule: AutomationRule }
  | { type: 'lighting_rule'; rule: LightingRule }
  | {
      type: 'settings';
      responsibility: Responsibility;
      settings: Record<string, unknown>;
      baseRevision: string;
    }
  | { type: 'clarify' | 'unsupported'; message: string };
export interface Outcome {
  status: 'completed' | 'partial' | 'failed' | 'deferred' | 'uncertain';
  summary: string;
  reportVersion?: 1;
  mutationAttempted?: boolean;
  evidence?: { description: string; reference?: string }[];
  externalId?: string;
  observedState?: Record<string, unknown>;
  skipped?: string[];
  recommendations?: string[];
}
export interface AutonomyAction {
  id: string;
  kind: TaskKind;
  responsibility: Responsibility | 'summary';
  status: string;
  dueAt: number;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  runId?: string;
  verifiedRunId?: string;
  verifiedAt?: number;
  cancelledByUser?: boolean;
  payload: Record<string, unknown>;
  outcome: Outcome | null;
}
export interface RunFeedback {
  rating: 'helpful' | 'needs_work';
  comment: string;
}
export interface AutonomyRun {
  documentDigest?: string;
  id: string;
  actionId: string;
  kind: TaskKind;
  responsibility: Responsibility | 'summary';
  status: string;
  startedAt: number;
  completedAt: number | null;
  reportFailure?: { reason: string };
  outcome: Outcome | null;
  feedback?: RunFeedback;
}
export interface Proposal {
  id: string;
  title: string;
  benefit: string;
  trigger: string;
  requiredAccess: string;
  actions: string;
  limits: string;
  status: 'proposed' | 'accepted' | 'dismissed';
  updatedAt: number;
}
export interface DailySummary {
  id: string;
  date: string;
  title: string;
  message: string;
  createdAt: number;
  items: {
    responsibility: string;
    status: string;
    summary?: string;
    actionId?: string;
    evidence?: Outcome['evidence'];
    skipped?: string[];
    recommendations?: string[];
    proposal?: Proposal;
  }[];
}
export interface AutonomyState {
  chatAlerts?: { ruleId: string; seen?: string }[];
  version: 2;
  actions: Record<string, AutonomyAction>;
  schedules: Record<string, number | string>;
  records: Record<string, unknown>;
  proposals: Record<string, Proposal>;
  notes: Record<string, string>;
  runs: AutonomyRun[];
  summaries: DailySummary[];
  reported: Record<string, { signature: string; updatedAt: number }>;
}

export type WorkerPolicy = { suspended: boolean } & (
  | { scope: 'primary' | 'unassigned' }
  | { scope: 'personal'; allowedTools: string[] }
);
export type WorkerStatus = { previousOptIn?: boolean } & (
  | Exclude<WorkerPolicy, { scope: 'personal' }>
  | (Extract<WorkerPolicy, { scope: 'personal' }> & { active: boolean })
);

// Public facts about one attempt. Review acknowledges a hold, never an effect.
export interface RunFacts {
  documentRunId?: string;
  verified?: boolean;
  validationFailed?: boolean;
  failedJob?: boolean;
  mutationAttempted?: boolean;
}

export interface RunDetail extends RunFacts {
  runId?: string;
  completedAt?: number;
  status: Outcome['status'];
  summary: string;
  evidence: string[];
  nextStep?: string;
}

export interface AutonomyView {
  worker?: WorkerStatus;
  alerts?: { ruleId: string; changed: boolean; revision?: string }[];
  version: 2;
  actions: Record<
    string,
    AutonomyAction &
      RunFacts & {
        lastRunAt?: number;
        feedback?: RunFeedback;
        verificationRunId?: string;
        held?: boolean;
      }
  >;
  proposals: Record<
    string,
    Pick<Proposal, 'id' | 'title' | 'benefit' | 'status' | 'updatedAt'>
  >;
  runningCount: number;
  queuedCount: number;
}
