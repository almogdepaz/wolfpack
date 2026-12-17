import { describe, expect, test } from "bun:test";
import { OPENABLE_HARNESSES } from "../../src/agent-kind.ts";
import { DuplicateSessionError } from "../../src/server/backend.ts";
import type { SessionLaunchOptions } from "../../src/server/backend.ts";
import type { PublicSessionIdentity } from "../../src/server/session-identity.ts";
import type { SessionInspectionResult } from "../../src/session-status-contract.ts";
import {
  SESSION_OPEN_MAX_CREATE_ATTEMPTS,
  SessionOpenError,
  chooseSubAgentSessionName,
  openSubSession,
  type SessionOpenBackend,
} from "../../src/server/session-open.ts";

const PARENT_ID = "11111111-1111-1111-1111-111111111111";

function identity(
  name: string,
  agentKind: string = "pi",
  wolfpackSessionId: string = PARENT_ID,
): PublicSessionIdentity {
  return {
    wolfpackSessionId,
    wolfpackSessionName: name,
    projectPath: "/dev/parent",
    agentKind,
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:00:00.000Z",
  };
}

interface CreateCall {
  readonly name: string;
  readonly cwd: string;
  readonly cmd: string | undefined;
  readonly agentCmd: string;
  readonly options: SessionLaunchOptions | undefined;
}

class FakeSessionOpenBackend implements SessionOpenBackend {
  sessions: string[];
  identities: Record<string, PublicSessionIdentity>;
  readonly createCalls: CreateCall[] = [];
  readonly createFailures: Error[] = [];
  readonly killedSessionIds: string[] = [];
  onList: ((count: number, backend: FakeSessionOpenBackend) => void) | undefined;
  private listCount = 0;

  constructor(parentName: string, agentKind: string = "pi") {
    this.sessions = [parentName];
    this.identities = { [parentName]: identity(parentName, agentKind) };
  }

  async list(): Promise<string[]> {
    this.listCount++;
    this.onList?.(this.listCount, this);
    return [...this.sessions];
  }

  async listIdentities(): Promise<Record<string, PublicSessionIdentity>> {
    return { ...this.identities };
  }

  async inspectSession(selector: string): Promise<SessionInspectionResult> {
    const identity = Object.values(this.identities).find(
      (candidate) => candidate.wolfpackSessionId === selector,
    );
    if (!identity || !this.sessions.includes(identity.wolfpackSessionName)) {
      return { ok: false, code: "NOT_FOUND" };
    }
    return {
      ok: true,
      session: identity.wolfpackSessionName,
      sessionId: identity.wolfpackSessionId,
      projectPath: identity.projectPath,
      harness: identity.agentKind,
      alive: true,
    };
  }

  async killSessionById(sessionId: string): Promise<void> {
    this.killedSessionIds.push(sessionId);
    const identity = Object.values(this.identities).find(
      (candidate) => candidate.wolfpackSessionId === sessionId,
    );
    if (identity) {
      this.sessions = this.sessions.filter((name) => name !== identity.wolfpackSessionName);
      delete this.identities[identity.wolfpackSessionName];
    }
  }

  async createSession(
    name: string,
    cwd: string,
    cmd: string | undefined,
    loadSettings: () => { agentCmd: string },
    options?: SessionLaunchOptions,
  ): Promise<PublicSessionIdentity> {
    this.createCalls.push({ name, cwd, cmd, agentCmd: loadSettings().agentCmd, options });
    const failure = this.createFailures.shift();
    if (failure) throw failure;
    this.sessions.push(name);
    const created = identity(name, cmd, `id:${name}`);
    this.identities[name] = created;
    return created;
  }
}

function expectSessionOpenError(error: unknown, code: SessionOpenError["code"]): void {
  expect(error).toBeInstanceOf(SessionOpenError);
  expect((error as SessionOpenError).code).toBe(code);
}

describe("server-owned sub-session naming", () => {
  test("chooses first and numbered names while preserving the suffix at 100 characters", () => {
    expect(chooseSubAgentSessionName("wolfpack", [])).toBe("wolfpack-sub-agent");
    expect(chooseSubAgentSessionName("wolfpack", ["wolfpack-sub-agent"]))
      .toBe("wolfpack-sub-agent-2");
    expect(chooseSubAgentSessionName(
      "wolfpack",
      ["wolfpack-sub-agent", "wolfpack-sub-agent-3"],
    )).toBe("wolfpack-sub-agent-2");

    const parent = "p".repeat(100);
    const first = chooseSubAgentSessionName(parent, []);
    const second = chooseSubAgentSessionName(parent, [first]);
    expect(first).toHaveLength(100);
    expect(first.endsWith("-sub-agent")).toBe(true);
    expect(second).toHaveLength(100);
    expect(second.endsWith("-sub-agent-2")).toBe(true);
  });
});

describe("openSubSession", () => {
  test("a restricted Pi parent cannot launch an unrestricted child even with a harness override", async () => {
    const backend = new FakeSessionOpenBackend("parent");
    backend.identities.parent = { ...identity("parent"), restricted: true };
    await expect(openSubSession({
      backend, parentSession: "parent", project: "wolfpack", projectDir: "/dev/wolfpack", harness: "claude",
    })).rejects.toMatchObject({ code: "UNSUPPORTED_HARNESS" });
    expect(backend.createCalls).toHaveLength(0);
  });

  test("uses the selected child harness for launch, response and lineage, inheriting only by default", async () => {
    for (const parentHarness of OPENABLE_HARNESSES) {
      for (const harness of [undefined, ...OPENABLE_HARNESSES]) {
        const backend = new FakeSessionOpenBackend("parent", parentHarness);
        const notifications: string[] = [];
        const result = await openSubSession({
          backend,
          parentSession: "parent",
          project: "wolfpack",
          projectDir: "/dev/wolfpack",
          harness,
          notify: (parent, child) => notifications.push(`${parent.wolfpackSessionId}:${child}`),
        });
        const childHarness = harness ?? parentHarness;
        expect(result).toMatchObject({ harness: childHarness, session: "parent-sub-agent" });
        expect(backend.createCalls).toEqual([{
          name: "parent-sub-agent",
          cwd: "/dev/wolfpack",
          cmd: childHarness,
          agentCmd: childHarness,
          options: {
            agentKind: childHarness,
            parentSession: { wolfpackSessionId: PARENT_ID, wolfpackSessionName: "parent", cleanup: "cascade" },
            initialPrompt: undefined,
          },
        }]);
        expect(notifications).toEqual([`${PARENT_ID}:parent-sub-agent`]);
      }
    }
  });

  test("records the cascade cleanup policy by default and outlive on request", async () => {
    const backend = new FakeSessionOpenBackend("pi-main", "pi");
    await openSubSession({ backend, parentSession: "pi-main", project: "wolfpack", projectDir: "/dev/wolfpack" });
    await openSubSession({ backend, parentSession: "pi-main", project: "wolfpack", projectDir: "/dev/wolfpack", cleanup: "outlive" });
    expect(backend.createCalls.map(call => call.options?.parentSession)).toEqual([
      { wolfpackSessionId: PARENT_ID, wolfpackSessionName: "pi-main", cleanup: "cascade" },
      { wolfpackSessionId: PARENT_ID, wolfpackSessionName: "pi-main", cleanup: "outlive" },
    ]);
  });

  test("accepts model selection for a pi child of a non-pi parent", async () => {
    const backend = new FakeSessionOpenBackend("claude-main", "claude");
    const model = "anthropic/claude-opus-4-1";
    const result = await openSubSession({
      backend, parentSession: "claude-main", project: "wolfpack", projectDir: "/dev/wolfpack",
      harness: "pi", model,
    });
    expect(result.harness).toBe("pi");
    expect(backend.createCalls[0]?.options).toMatchObject({ agentKind: "pi", model });
  });

  test("accepts model selection for a claude child", async () => {
    const backend = new FakeSessionOpenBackend("pi-main", "pi");
    const model = "claude-opus-5-5";
    const result = await openSubSession({
      backend, parentSession: "pi-main", project: "wolfpack", projectDir: "/dev/wolfpack",
      harness: "claude", model,
    });
    expect(result.harness).toBe("claude");
    expect(backend.createCalls[0]?.options).toMatchObject({ agentKind: "claude", model });
  });

  for (const [harness, option] of [
    ["codex", { model: "gpt-5" }],
    ["claude", { taskWorker: { executable: "/bin/true", extension: "/tmp/extension.ts" } }],
  ] as const) {
    test(`rejects ${"model" in option ? "model" : "taskWorker"} for a mismatched ${harness} child before creation`, async () => {
      const backend = new FakeSessionOpenBackend("pi-main", "pi");
      let failure: unknown;
      try {
        await openSubSession({
          backend, parentSession: "pi-main", project: "wolfpack", projectDir: "/dev/wolfpack",
          harness, ...option,
        });
      } catch (error: unknown) {
        failure = error;
      }
      expectSessionOpenError(failure, "INVALID_REQUEST");
      expect(backend.createCalls).toEqual([]);
    });
  }

  test("derives harness and exact parent identity and forwards the prompt unchanged", async () => {
    const backend = new FakeSessionOpenBackend("pi-main", "pi");
    backend.sessions.push("pi-main-sub-agent");
    const notifications: Array<{ parentId: string; parentName: string; session: string }> = [];
    const prompt = "review '$(touch /tmp/not-executed)' \"$HOME\"; done";
    const model = "openrouter/anthropic/claude-sonnet-4";

    const result = await openSubSession({
      backend,
      parentSession: "pi-main",
      project: "wolfpack",
      projectDir: "/dev/wolfpack",
      model,
      initialPrompt: prompt,
      notify: (parent, session) => {
        notifications.push({
          parentId: parent.wolfpackSessionId,
          parentName: parent.wolfpackSessionName,
          session,
        });
      },
    });

    expect(result).toEqual({
      ok: true,
      session: "pi-main-sub-agent-2",
      sessionId: "id:pi-main-sub-agent-2",
      project: "wolfpack",
      harness: "pi",
    });
    expect(backend.createCalls).toEqual([{
      name: "pi-main-sub-agent-2",
      cwd: "/dev/wolfpack",
      cmd: "pi",
      agentCmd: "pi",
      options: {
        agentKind: "pi",
        parentSession: {
          wolfpackSessionId: PARENT_ID,
          wolfpackSessionName: "pi-main",
          cleanup: "cascade",
        },
        model,
        initialPrompt: prompt,
      },
    }]);
    expect(notifications).toEqual([{
      parentId: PARENT_ID,
      parentName: "pi-main",
      session: "pi-main-sub-agent-2",
    }]);
  });

  test("waits for the child Pi Tasks endpoint with an explicit pi child of a non-pi parent", async () => {
    const backend = new FakeSessionOpenBackend("pi-main", "claude");
    const endpoint = { relay: "wolfpack-pi-tasks-v2", id: "e4ef9a6c-90e2-4e08-a74e-904a2e4f59f5" };

    const result = await openSubSession({
      backend,
      parentSession: "pi-main",
      project: "parent",
      projectDir: "/dev/parent",
      harness: "pi",
      taskWorker: {
        executable: "/opt/homebrew/bin/pi",
        extension: "/Users/home/.pi/agent/npm/node_modules/@sgtbeatdown/wolfpack-tasks/src/extension.ts",
      },
      readinessTimeoutMs: 100,
      endpointForSession: async () => endpoint,
    });

    expect(result.taskEndpoint).toEqual(endpoint);
    expect(backend.createCalls[0]?.options).toEqual({
      agentKind: "pi",
      parentSession: {
        wolfpackSessionId: PARENT_ID,
        wolfpackSessionName: "pi-main",
        cleanup: "cascade",
      },
      initialPrompt: undefined,
      taskWorker: {
        executable: "/opt/homebrew/bin/pi",
        extension: "/Users/home/.pi/agent/npm/node_modules/@sgtbeatdown/wolfpack-tasks/src/extension.ts",
      },
    });
  });

  test("rejects model selection for a parent harness without model support before creation", async () => {
    const backend = new FakeSessionOpenBackend("codex-main", "codex");

    let failure: unknown;
    try {
      await openSubSession({
        backend,
        parentSession: "codex-main",
        project: "wolfpack",
        projectDir: "/dev/wolfpack",
        model: "anthropic/claude-opus-4-1",
      });
    } catch (error: unknown) {
      failure = error;
    }

    expectSessionOpenError(failure, "INVALID_REQUEST");
    expect(backend.createCalls).toEqual([]);
  });

  test("retries only typed duplicate collisions and stops at the bounded limit", async () => {
    const backend = new FakeSessionOpenBackend("pi-main");
    for (let attempt = 0; attempt < SESSION_OPEN_MAX_CREATE_ATTEMPTS; attempt++) {
      backend.createFailures.push(new DuplicateSessionError(`collision-${attempt}`));
    }
    backend.onList = (count, current) => {
      if (count > 1) current.sessions.push(`pi-main-sub-agent${count === 2 ? "" : `-${count - 1}`}`);
    };

    let failure: unknown;
    try {
      await openSubSession({
        backend,
        parentSession: "pi-main",
        project: "wolfpack",
        projectDir: "/dev/wolfpack",
      });
    } catch (error: unknown) {
      failure = error;
    }

    expectSessionOpenError(failure, "NAME_COLLISION");
    expect(backend.createCalls).toHaveLength(SESSION_OPEN_MAX_CREATE_ATTEMPTS);
  });

  test("does not retry untyped failures that merely resemble duplicates", async () => {
    const backend = new FakeSessionOpenBackend("pi-main");
    const lookalike = new Error("duplicate session");
    (lookalike as Error & { code: string }).code = "DUPLICATE_SESSION";
    backend.createFailures.push(lookalike);

    let failure: unknown;
    try {
      await openSubSession({
        backend,
        parentSession: "pi-main",
        project: "wolfpack",
        projectDir: "/dev/wolfpack",
      });
    } catch (error: unknown) {
      failure = error;
    }

    expectSessionOpenError(failure, "BACKEND_UNAVAILABLE");
    expect(backend.createCalls).toHaveLength(1);
  });

  test("fails closed before retry when the parent disappears", async () => {
    const backend = new FakeSessionOpenBackend("pi-main");
    backend.createFailures.push(new DuplicateSessionError("pi-main-sub-agent"));
    backend.onList = (count, current) => {
      if (count === 2) {
        current.sessions = [];
        current.identities = {};
      }
    };

    let failure: unknown;
    try {
      await openSubSession({
        backend,
        parentSession: "pi-main",
        project: "wolfpack",
        projectDir: "/dev/wolfpack",
      });
    } catch (error: unknown) {
      failure = error;
    }

    expectSessionOpenError(failure, "PARENT_SESSION_NOT_FOUND");
    expect(backend.createCalls).toHaveLength(1);
  });

  test("fails closed before retry when the parent name is replaced by another UUID", async () => {
    const backend = new FakeSessionOpenBackend("pi-main");
    backend.createFailures.push(new DuplicateSessionError("pi-main-sub-agent"));
    backend.onList = (count, current) => {
      if (count === 2) {
        current.identities = {
          "pi-main": identity("pi-main", "pi", "22222222-2222-2222-2222-222222222222"),
        };
      }
    };

    let failure: unknown;
    try {
      await openSubSession({
        backend,
        parentSession: "pi-main",
        project: "wolfpack",
        projectDir: "/dev/wolfpack",
      });
    } catch (error: unknown) {
      failure = error;
    }

    expectSessionOpenError(failure, "PARENT_SESSION_CHANGED");
    expect(backend.createCalls).toHaveLength(1);
  });

  test("rejects unavailable identity and unsupported shell or custom harnesses", async () => {
    for (const agentKind of ["shell", "custom"]) {
      const backend = new FakeSessionOpenBackend("parent", agentKind);
      let failure: unknown;
      try {
        await openSubSession({
          backend,
          parentSession: "parent",
          project: "wolfpack",
          projectDir: "/dev/wolfpack",
          harness: "pi",
        });
      } catch (error: unknown) {
        failure = error;
      }
      expectSessionOpenError(failure, "UNSUPPORTED_HARNESS");
      expect(backend.createCalls).toEqual([]);
    }

    const backend = new FakeSessionOpenBackend("parent");
    backend.identities = {};
    let failure: unknown;
    try {
      await openSubSession({
        backend,
        parentSession: "parent",
        project: "wolfpack",
        projectDir: "/dev/wolfpack",
      });
    } catch (error: unknown) {
      failure = error;
    }
    expectSessionOpenError(failure, "PARENT_IDENTITY_UNAVAILABLE");
    expect(backend.createCalls).toEqual([]);
  });

  test("notifies only after success", async () => {
    const failedBackend = new FakeSessionOpenBackend("pi-main");
    failedBackend.createFailures.push(new Error("broker down"));
    const failedNotifications: string[] = [];
    await expect(openSubSession({
      backend: failedBackend,
      parentSession: "pi-main",
      project: "wolfpack",
      projectDir: "/dev/wolfpack",
      notify: (_parent, session) => failedNotifications.push(session),
    })).rejects.toBeInstanceOf(SessionOpenError);
    expect(failedNotifications).toEqual([]);
  });

  test("cleans up the exact task-worker UUID when the parent disappears or is replaced", async () => {
    for (const mutation of ["disappears", "replaced"] as const) {
      const backend = new FakeSessionOpenBackend("pi-main");
      backend.onList = (count, current) => {
        if (count !== 2) return;
        if (mutation === "disappears") {
          current.sessions = [];
          current.identities = {};
        } else {
          current.identities = {
            "pi-main": identity("pi-main", "pi", "22222222-2222-2222-2222-222222222222"),
          };
        }
      };
      await expect(openSubSession({
        backend,
        parentSession: "pi-main",
        project: "wolfpack",
        projectDir: "/dev/wolfpack",
        taskWorker: { executable: "/bin/true", extension: "/tmp/extension.ts" },
      })).rejects.toMatchObject({
        code: "TASK_WORKER_NOT_READY",
        createdSession: { sessionId: "id:pi-main-sub-agent" },
        cleanup: "completed",
      });
      expect(backend.killedSessionIds).toEqual(["id:pi-main-sub-agent"]);
    }
  });

  test("fails closed after creation when the parent disappears or is replaced", async () => {
    const disappearedBackend = new FakeSessionOpenBackend("pi-main");
    disappearedBackend.onList = (count, current) => {
      if (count === 2) {
        current.sessions = [];
        current.identities = {};
      }
    };
    const disappearedNotifications: string[] = [];
    let disappearedFailure: unknown;
    try {
      await openSubSession({
        backend: disappearedBackend,
        parentSession: "pi-main",
        project: "wolfpack",
        projectDir: "/dev/wolfpack",
        notify: (_parent, session) => disappearedNotifications.push(session),
      });
    } catch (error: unknown) {
      disappearedFailure = error;
    }
    expectSessionOpenError(disappearedFailure, "PARENT_SESSION_NOT_FOUND");
    expect(disappearedBackend.createCalls).toHaveLength(1);
    expect(disappearedNotifications).toEqual([]);
    expect(disappearedBackend.killedSessionIds).toEqual(["id:pi-main-sub-agent"]);
    expect(disappearedFailure).toMatchObject({ cleanup: "completed", createdSession: { sessionId: "id:pi-main-sub-agent" } });

    const replacedBackend = new FakeSessionOpenBackend("pi-main");
    replacedBackend.onList = (count, current) => {
      if (count === 2) {
        current.identities = {
          "pi-main": identity("pi-main", "pi", "22222222-2222-2222-2222-222222222222"),
        };
      }
    };
    const staleNotifications: string[] = [];
    let replacedFailure: unknown;
    try {
      await openSubSession({
        backend: replacedBackend,
        parentSession: "pi-main",
        project: "wolfpack",
        projectDir: "/dev/wolfpack",
        notify: (_parent, session) => staleNotifications.push(session),
      });
    } catch (error: unknown) {
      replacedFailure = error;
    }
    expectSessionOpenError(replacedFailure, "PARENT_SESSION_CHANGED");
    expect(replacedBackend.createCalls).toHaveLength(1);
    expect(staleNotifications).toEqual([]);
    expect(replacedBackend.killedSessionIds).toEqual(["id:pi-main-sub-agent"]);
  });

  test("reports the outliving child without killing it when the post-create parent read fails", async () => {
    const backend = new FakeSessionOpenBackend("pi-main");
    backend.onList = count => { if (count === 2) throw new Error("offline"); };
    await expect(openSubSession({ backend, parentSession: "pi-main", project: "wolfpack", projectDir: "/dev/wolfpack", cleanup: "outlive" }))
      .rejects.toMatchObject({ code: "BACKEND_UNAVAILABLE", cleanup: "retained", createdSession: { sessionId: "id:pi-main-sub-agent" } });
    expect(backend.killedSessionIds).toEqual([]);
  });
});
