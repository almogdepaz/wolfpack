import { expect, test } from "bun:test";
import { createPickerLaunchFlow } from "../../public/picker-launch-flow";

const selection = {
  machine: "peer-identity",
  project: "example",
  projectDir: "",
  isNewProject: false,
  newProjectParent: "",
};

function fixture() {
  const requests: Array<{
    path: string;
    machine: string | undefined;
    options: RequestInit | undefined;
    response: ReturnType<typeof Promise.withResolvers<unknown>>;
  }> = [];
  const refreshed: string[] = [];
  const flow = createPickerLaunchFlow({
    api: <T>(path: string, options?: RequestInit, machine?: string): Promise<T> => {
      const response = Promise.withResolvers<unknown>();
      requests.push({ path, machine, options, response });
      return response.promise as Promise<T>;
    },
    refreshMachineSessions: machine => { refreshed.push(machine); },
  });
  return { flow, requests, refreshed };
}

test("agent reads overlap, survive Settings suspension, and publish only after both finish", async () => {
  const { flow, requests } = fixture();
  const agents: unknown[] = [];
  const errors: unknown[] = [];
  const pending = flow.loadAgents(selection, {
    loaded: value => { agents.push(value); },
    failed: error => { errors.push(error); },
  });
  expect(requests.map(request => [request.path, request.machine])).toEqual([
    ["/settings", selection.machine],
    ["/next-session-name?project=example", selection.machine],
  ]);
  flow.updateLifetime("agent", "settings");
  requests[1]!.response.resolve({ name: "suggested" });
  await Promise.resolve();
  expect(agents).toEqual([]);
  requests[0]!.response.resolve({ effective: { cmds: ["pi"], agentCmd: "pi" } });
  await pending;
  expect(agents).toEqual([{ suggestedName: "suggested", cmds: ["pi"], defaultCmd: "pi" }]);
  expect(errors).toEqual([]);
});

test("a rejected settings read is handled while name validation is still pending", async () => {
  const { flow, requests } = fixture();
  const errors: unknown[] = [];
  const pending = flow.loadAgents(selection, {
    loaded: () => { throw new Error("must not publish failed reads"); },
    failed: error => { errors.push(error); },
  });
  requests[0]!.response.reject(new Error("settings unavailable"));
  await Promise.resolve();
  expect(errors).toEqual([]);
  const nameError = new Error("directory validation failed");
  requests[1]!.response.reject(nameError);
  await pending;
  expect(errors).toEqual([nameError]);
});

test("missing effective settings and suggested name retain the shell/project fallbacks", async () => {
  const { flow, requests } = fixture();
  const agents: unknown[] = [];
  const pending = flow.loadAgents(selection, {
    loaded: value => { agents.push(value); },
    failed: error => { throw error; },
  });
  requests[0]!.response.resolve({});
  requests[1]!.response.resolve({});
  await pending;
  expect(agents).toEqual([{ suggestedName: "example", cmds: ["shell"], defaultCmd: undefined }]);
});

test("a created terminal gets the exact session ID from the create response", async () => {
  const { flow, requests } = fixture();
  const opened: unknown[][] = [];
  const creating = flow.createSession(selection, "pi", "lead", {
    created: (...args) => { opened.push(args); },
    failed: error => { throw error; },
  });
  requests[0]!.response.resolve({ session: "lead", sessionId: "id-lead" });
  await creating;
  expect(opened).toEqual([["lead", "id-lead"]]);
});

test("a superseded POST refreshes its captured machine without opening its terminal", async () => {
  const { flow, requests, refreshed } = fixture();
  const opened: string[] = [];
  const errors: unknown[] = [];
  const ui = {
    created: (session: string) => { opened.push(session); },
    failed: (error: unknown) => { errors.push(error); },
  };
  const old = flow.createSession(selection, "pi", "old", ui);
  flow.updateLifetime("agent", "projects");
  flow.updateLifetime("projects", "agent");
  const next = { ...selection, machine: "another-peer" };
  const current = flow.createSession(next, "shell", "new", ui);
  requests[0]!.response.resolve({ session: "old-id" });
  await old;
  // The old response must not release the new view's pending start.
  const repeated = flow.createSession(next, "shell", "new", ui);
  expect(requests).toHaveLength(2);
  requests[1]!.response.resolve({ session: "new-id" });
  await Promise.all([current, repeated]);
  expect(opened).toEqual(["new-id"]);
  expect(refreshed).toEqual([selection.machine]);
  expect(errors).toEqual([]);
});

for (const retired of [false, true]) {
  test(`a missing session response ${retired ? "cannot report errors to a retired form" : "reports the existing compatibility error"}`, async () => {
    const { flow, requests, refreshed } = fixture();
    const errors: unknown[] = [];
    const pending = flow.createSession(selection, "shell", "", {
      created: () => { throw new Error("must not open a missing session"); },
      failed: error => { errors.push(error); },
    });
    if (retired) flow.updateLifetime("agent", "settings");
    requests[0]!.response.resolve({});
    await pending;
    expect(errors.map(error => (error as Error).message)).toEqual(retired ? [] : [
      "Server returned no session (is wolfpack up to date?)",
    ]);
    expect(refreshed).toEqual([]);
    expect(JSON.parse(requests[0]!.options!.body as string)).toEqual({ project: "example", cmd: "shell" });
  });
}

test("directory validation failures restore through the owning request and always settle it", async () => {
  const { flow, requests } = fixture();
  const events: string[] = [];
  const pending = flow.loadDirectory(selection.machine, "/a path/../exact", {
    loaded: () => { throw new Error("invalid directory response"); },
    failed: error => { events.push((error as Error).message); },
    settled: () => { events.push("settled"); },
  });
  expect(requests[0]!.path).toBe("/directories?path=%2Fa%20path%2F..%2Fexact");
  requests[0]!.response.resolve({ invalid: true });
  await pending;
  expect(events).toEqual(["invalid directory response", "settled"]);
});
