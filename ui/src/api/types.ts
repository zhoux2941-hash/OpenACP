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
  threadId: string | null;
  agentSessionId: string;
  configOptions: ConfigOption[] | null;
  capabilities: AgentCapabilities | null;
  isLive: boolean;
}

export interface SessionDetail {
  id: string;
  agent: string;
  status: SessionStatus;
  name: string | null;
  workspace: string;
  createdAt: string;
  dangerousMode: boolean;
  queueDepth: number;
  promptRunning: boolean;
  threadId: string | null;
  channelId: string;
  agentSessionId: string;
  configOptions: ConfigOption[] | null;
  capabilities: AgentCapabilities | null;
}

export interface ConfigOption {
  id: string;
  name: string;
  description?: string;
  category?: string;
  type: "select" | "boolean";
  currentValue: string | boolean;
  options?: Array<{ value: string; label: string }>;
}

export interface AgentCapabilities {
  name: string;
  title?: string;
  version?: string;
  loadSession?: boolean;
}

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
