import { AGENT_KIND } from "../src/agent-kind";
import { CHATGPT_APPROVAL_ID } from "../src/session-create-contract";

interface PickerSelection {
  readonly machine: string;
  readonly project: string;
  readonly projectDir: string;
  readonly isNewProject: boolean;
  readonly newProjectParent: string;
}

interface PickerAgents {
  readonly suggestedName: string;
  readonly restrictedPi?: true;
  readonly chatgptApproval?: { readonly id: string; readonly model: string };
  readonly cmds: readonly string[];
  readonly defaultCmd: string | undefined;
}

interface PickerLaunchDependencies {
  readonly api: <T>(path: string, options?: RequestInit, machine?: string) => Promise<T>;
  readonly refreshMachineSessions: (machine: string) => void;
}

/** Owns asynchronous picker work; rendering and navigation stay with the app. */
export function createPickerLaunchFlow(deps: PickerLaunchDependencies) {
  let projectGeneration = 0;
  let agentGeneration = 0;
  let pendingCreate: symbol | undefined;
  let directoryRequest = 0;

  return {
    updateLifetime(previousView: string, view: string): void {
      // Settings suspends the form, so its reads may finish. A POST must never
      // navigate after leaving the agent view, even if Settings Back restores it.
      if (previousView === "agent") pendingCreate = undefined;
      if (view === "settings" || view === "agent") return;
      agentGeneration++;
      if (view !== "projects") {
        projectGeneration++;
        directoryRequest++;
      }
    },

    invalidateDirectory(): void {
      directoryRequest++;
    },

    async loadProjects(machine: string, ui: {
      loaded: (projects: readonly string[]) => void;
      failed: () => void;
    }): Promise<void> {
      const generation = ++projectGeneration;
      directoryRequest++;
      try {
        const data = await deps.api<{ readonly projects?: string[] }>("/projects", undefined, machine);
        if (generation !== projectGeneration) return;
        ui.loaded(data.projects ?? []);
      } catch {
        if (generation !== projectGeneration) return;
        ui.failed();
      }
    },

    async loadAgents(selection: PickerSelection, ui: {
      loaded: (agents: PickerAgents) => void;
      failed: (error: unknown) => void;
    }): Promise<void> {
      const generation = ++agentGeneration;
      const { machine, project, projectDir, isNewProject } = selection;
      const projectQuery = projectDir
        ? "projectDir=" + encodeURIComponent(projectDir)
        : (isNewProject ? "newProject=" : "project=") + encodeURIComponent(project);
      const settingsPromise = deps.api<{
        readonly effective?: { readonly cmds?: string[]; readonly agentCmd?: string };
      }>("/settings", undefined, machine).then(
        value => ({ status: "fulfilled" as const, value }),
        () => ({ status: "rejected" as const }),
      );
      let nameData: { readonly name?: string; readonly restrictedPi?: boolean; readonly chatgptApproval?: PickerAgents["chatgptApproval"] };
      try {
        nameData = await deps.api<typeof nameData>(
          "/next-session-name?" + projectQuery, undefined, machine,
        );
      } catch (error) {
        if (generation !== agentGeneration) return;
        ui.failed(error);
        return;
      }
      if (generation !== agentGeneration) return;
      const settingsResult = await settingsPromise;
      if (generation !== agentGeneration) return;
      if (settingsResult.status === "rejected") {
        ui.failed(new Error("Failed to load agents"));
        return;
      }
      // Effective commands are already filtered to enabled agents by the host.
      const effective = settingsResult.value.effective;
      const offerPi = !isNewProject && effective?.cmds?.includes(AGENT_KIND.PI.id);
      const approval = nameData.chatgptApproval;
      ui.loaded({
        suggestedName: nameData.name || project,
        ...(offerPi && nameData.restrictedPi === true && { restrictedPi: true as const }),
        ...(offerPi && approval && typeof approval.id === "string" && CHATGPT_APPROVAL_ID.test(approval.id)
          && typeof approval.model === "string" && approval.model && { chatgptApproval: approval }),
        cmds: effective?.cmds || [AGENT_KIND.SHELL.id],
        defaultCmd: effective?.agentCmd,
      });
    },

    async loadDirectory(machine: string, path: string | undefined, ui: {
      loaded: (response: unknown) => void;
      failed: (error: unknown) => void;
      settled: () => void;
    }): Promise<void> {
      const request = ++directoryRequest;
      try {
        const response = await deps.api<unknown>(
          "/directories" + (path === undefined ? "" : `?path=${encodeURIComponent(path)}`),
          undefined, machine,
        );
        if (request !== directoryRequest) return;
        ui.loaded(response);
      } catch (error) {
        if (request !== directoryRequest) return;
        ui.failed(error);
      } finally {
        if (request === directoryRequest) ui.settled();
      }
    },

    async createSession(selection: PickerSelection, cmd: string, sessionName: string, ui: {
      readonly restricted?: boolean;
      readonly chatgptApproval?: string;
      created: (session: string, sessionId?: string) => void;
      failed: (error: unknown) => void;
    }): Promise<void> {
      // A repeated Start in this view must not supersede an in-flight create.
      if (pendingCreate) return;
      const request = Symbol();
      pendingCreate = request;
      const { machine, project, projectDir, isNewProject, newProjectParent } = selection;
      try {
        const body = {
          ...(isNewProject
            ? { newProject: project, ...(newProjectParent && { newProjectParent }) }
            : projectDir ? { projectDir } : { project }),
          cmd,
          ...(ui.restricted && { restricted: true }),
          ...(ui.chatgptApproval !== undefined && { chatgptApproval: ui.chatgptApproval }),
          sessionName: sessionName || undefined,
        };
        const data = await deps.api<{ readonly session?: string; readonly sessionId?: string }>("/create", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }, machine);
        if (!data.session) throw new Error("Server returned no session (is wolfpack up to date?)");
        if (pendingCreate !== request) {
          deps.refreshMachineSessions(machine);
          return;
        }
        if (ui.restricted && (typeof data.sessionId !== "string" || !data.sessionId.trim())) {
          throw new Error("Missing restricted session ID. Check the session list before retrying.");
        }
        ui.created(data.session, data.sessionId);
      } catch (error) {
        if (pendingCreate !== request) return;
        ui.failed(error);
      } finally {
        if (pendingCreate === request) pendingCreate = undefined;
      }
    },
  };
}
