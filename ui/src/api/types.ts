export type SessionStatus =
  | "initializing"
  | "active"
  | "cancelled"
  | "finished"
  | "error";

export interface SessionSummary {
  id: string;
  agent: string;
  status: SessionStatus;
  name: string | null;
  workspace: string;
  channelId: string;
  createdAt: string;
  lastActiveAt: string | null;
  dangerousMode: boolean;
  queueDepth: number;
  promptRunning: boolean;
  configOptions?: unknown[];
  capabilities?: Record<string, unknown> | null;
  isLive: boolean;
  threadId: string | null;
  agentSessionId: string;
}

/** @deprecated Use SessionSummary — list and detail now share the same shape. */
export type SessionDetail = SessionSummary;

export interface AgentInfo {
  name: string;
  command: string;
  args: string[];
  workingDirectory?: string;
  capabilities: string[];
}

export interface HealthData {
  status: string;
  uptime: number;
  version: string;
  memory: { rss: number; heapUsed: number; heapTotal: number };
  sessions: { active: number; total: number };
  adapters: string[];
  tunnel: { enabled: boolean; url?: string };
}

export interface ConfigField {
  path: string;
  displayName: string;
  group: string;
  type: string;
  options?: string[];
  value: unknown;
  hotReload: boolean;
}

export interface TopicInfo {
  sessionId: string;
  name: string;
  status: string;
  createdAt: string;
}
