import { MAX_SESSION_NAME_LENGTH, projectLabelToSessionName } from "../validation.js";
import { DuplicateSessionError } from "./backend.js";
import type { SessionLaunchOptions } from "./backend.js";
import { inferAgentKind } from "./session-identity.js";
import {
  TASK_WORKER_DEFAULT_READINESS_TIMEOUT_MS,
  taskWorkerHarness,
  waitForTaskWorkerReadiness,
} from "./task-worker-readiness.js";
import type { TaskWorkerLaunch, TaskWorkerTransportLookup } from "./task-worker-readiness.js";
import type { RelayEndpoint } from "../task-relay/domain.js";
import type { PublicSessionIdentity } from "./session-identity.js";

const MAX_CREATE_ATTEMPTS = 4;

export interface SessionCreateBackend {
  list(): Promise<string[]>;
  createSession(
    name: string,
    cwd: string,
    cmd: string | undefined,
    loadSettings: () => { agentCmd: string },
    options?: SessionLaunchOptions,
  ): Promise<PublicSessionIdentity>;
  inspectSession?(selector: string): Promise<import("../session-status-contract.js").SessionInspectionResult>;
  /** Rollback kill; the disposition is not used. */
  killSessionById?(sessionId: string): Promise<unknown>;
}

export interface TopLevelSessionSuccess {
  readonly ok: true;
  readonly session: string;
  readonly sessionId: string;
  readonly project: string;
  readonly harness: string;
  readonly taskEndpoint?: RelayEndpoint;
}

interface CreateTopLevelSessionInput extends TaskWorkerTransportLookup {
  readonly backend: SessionCreateBackend;
  readonly project: string;
  readonly projectDir: string;
  readonly command?: string;
  readonly restricted?: true;
  readonly chatgptApproval?: string;
  readonly initialPrompt?: string;
  readonly autonomous?: true;
  readonly taskWorker?: TaskWorkerLaunch;
  readonly readinessTimeoutMs?: number;
  readonly endpointForSession?: (sessionId: string) => Promise<RelayEndpoint | undefined>;
  readonly loadSettings: () => { agentCmd: string };
}

export function chooseTopLevelSessionName(
  project: string,
  existingNames: readonly string[],
): string {
  const base = projectLabelToSessionName(project);
  const existing = new Set(existingNames);
  for (let number = 1; ; number++) {
    const suffix = number === 1 ? "" : `-${number}`;
    const candidate = `${base.slice(0, MAX_SESSION_NAME_LENGTH - suffix.length)}${suffix}`;
    if (!existing.has(candidate)) return candidate;
  }
}

export async function createTopLevelSession(
  input: CreateTopLevelSessionInput,
): Promise<TopLevelSessionSuccess> {
  const configuredCommand = input.command ?? input.loadSettings().agentCmd;
  const harness = inferAgentKind(configuredCommand);
  const loadSettings = () => ({ agentCmd: configuredCommand });

  for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt++) {
    const session = chooseTopLevelSessionName(input.project, await input.backend.list());
    try {
      const identity = await input.backend.createSession(
        session,
        input.projectDir,
        input.command,
        loadSettings,
        {
          agentKind: harness,
          ...(input.restricted && { restricted: input.restricted }),
          ...(input.chatgptApproval !== undefined && { chatgptApproval: input.chatgptApproval }),
          initialPrompt: input.initialPrompt,
          ...(input.autonomous && { autonomous: true }),
          ...(input.taskWorker !== undefined && { taskWorker: input.taskWorker }),
        },
      );
      const taskEndpoint = input.taskWorker === undefined
        ? undefined
        : await waitForTaskWorkerReadiness({
          backend: input.backend,
          endpointForSession: input.endpointForSession ?? (async () => undefined),
          registrationForSession: input.registrationForSession,
          relayProfile: input.relayProfile,
          session,
          sessionId: identity.wolfpackSessionId,
          projectDir: input.projectDir,
          harness: taskWorkerHarness(input.taskWorker),
          timeoutMs: input.readinessTimeoutMs ?? TASK_WORKER_DEFAULT_READINESS_TIMEOUT_MS,
        });
      return {
        ok: true,
        session,
        sessionId: identity.wolfpackSessionId,
        project: input.project,
        harness,
        ...(taskEndpoint && { taskEndpoint }),
      };
    } catch (error: unknown) {
      if (!(error instanceof DuplicateSessionError)) throw error;
      if (attempt + 1 >= MAX_CREATE_ATTEMPTS) throw error;
    }
  }

  throw new Error("unreachable session creation state");
}
