# your first Wolfpack session

This walkthrough gets you from a completed setup to a session you can leave and reopen. It takes about five minutes. If Wolfpack is not running yet, start it with the command shown by setup, then use the printed local URL.

## 1. open Wolfpack

Open the printed local URL in a browser on the Wolfpack host. Use the verified Tailnet URL only from a trusted Tailnet device.

## 2. start a new session

Select **New session**, then choose **Machine**. The list shows projects on that machine. To switch machines, change the selection above the project search field.

## 3. choose a project

Choose one of the listed projects, or select **Open a folder** to use an existing folder on the Wolfpack machine. Select **Create a project** when you want Wolfpack to create a new project folder.

![Wolfpack desktop Sessions view showing projects and persistent terminal sessions](assets/wolfpack-desktop-dashboard.png)

*Desktop checkpoint: the Sessions view groups work by machine and lets you reopen an existing terminal.*

## 4. choose a session name and agent

Check the machine and project above the session name. Retain or edit the proposed session name. Then choose an enabled installed agent. If no coding-agent CLI is available, choose **Shell**; setup enables it as the fallback.

## 5. run a harmless command or task

For **Shell**, run:

```sh
pwd
```

For an agent, ask it to report the current project directory without changing files. Wait for the terminal to show the result.

In a single terminal, scroll up to read earlier output. Select **↓ Latest** to return to the newest output without sending a key to the running program. On a phone, this keeps the keyboard closed.

## 6. reopen the same session

Return to **Workspaces**, find the session name you chose, and reopen the same session. The terminal is a broker-owned PTY, so it remains available across browser navigation, browser reconnection, and Wolfpack server upgrades and restarts while that PTY is still running.

This persistence is bounded: the session does not survive when you explicitly stop or kill it. Do not assume it survives a host reboot or another unsupported host lifecycle event.

## work in live terminals

In **Workspaces**, select **+ New** beside a folder to start a session there without opening an existing terminal. The icons identify the agent for each parent and active worker. A green row means the parent or one of its workers is working. **Working:** lists active workers, even when the parent is idle. The status on the right describes the parent.

Select a parent to open its live terminal. **Resume** offers the last parent you used if it still exists. Loading the page never opens it for you.

- On desktop, select a project on the left to return to its last parent. On a phone, tap the session name or swipe down on the header. Expand a workspace to see its sessions. Use the arrow beside a parent to show its workers. Only selecting a session changes terminals.
- Select **+ New** beside any project to start a session in that folder on that machine.
- Use **×** beside a session to close it without opening its terminal. The red **Kill** button in the toolbar (inside the drawer on a phone) ends the focused session. Both ask for confirmation. Check the session and machine before confirming. Linked workers may stop with their parent. The **×** on a grid pane only removes it from view.
- **Working now** lists active sessions across projects and online machines. Select the heading to hide or show the list. The count stays visible. Select a parent or worker here to open only its live terminal.
- On desktop, when viewing a parent, select a worker in the project sidebar or **Agents** to open both terminals in a grid. Typing goes to the worker. On a phone, selecting a worker switches to its terminal.
- On desktop, use **+** beside a session to add it to the grid, or **−** to remove its pane without stopping the session. The project sidebar stays available in the grid.
- **Open family grid** under **Agents** opens the entire family on desktop. New workers do not automatically open alongside a single terminal.
- On desktop, **Agents**, **Plan** and **Inbox** open over the terminal without resizing it or the grid. Press Escape or select × to close the overlay.
- On a phone, open **Inbox** from the session drawer. Tap **Plan** in the terminal header. It appears when the session or a parent has a Plan. An amber dot indicates a pending decision. Swipe down on the sheet heading or tap × to return to the terminal.

## catch up in the Inbox

Open **Inbox** in Workspaces, the desktop terminal toolbar or the phone drawer. It shows one update per live session across connected machines, in this order:

- **Needs you** shows open Plan decisions and fresh input requests. **Review** opens the question. Only these sessions count toward the Inbox badge. **Seen, still waiting** means you viewed a prompt but the program still needs input.
- **Problems** shows failed work, blocked or stalled Plans, and Plans that ended without reaching their goal. Choose **Review** for context. Looking does not retry work.
- **Completed** shows recorded Plan completions, assignment results and sessions reporting done. **Open terminal** takes you to that session. A session reporting done does not prove an assignment succeeded. **Screen** labels the last visible line, not a verified result or a question.

The Inbox shows the latest relevant update, not a permanent history. A finished Plan can remain visible while its session is idle. Older hosts may omit recorded results or timestamps. Opening the list does not mark anything seen.

### review in All sessions

**Next** follows requests, not ordinary activity. Wolfpack uses the Plan question or the prompt that the program reported. If a program reports no prompt, the review can show its last screen line. That line is a snapshot, not a verified question.

Subsessions follow the same rule. A family row counts its members by state, for example `1 needs you · 2 working`. Select that text to expand or collapse the family. If even one child is visible, the first click hides all children without marking them read. Click again to expand. Their requests still count and remain available through **Next**. The machine groups below still give you access to the rest of your sessions.

**Agent stalled** means reminders did not lead to recorded progress. **Plan blocked** means the work failed. Neither is an approval request. Open the Plan and select **Continue in terminal** to clear that reminder without retrying work. Wolfpack opens the terminal without sending a message. To stay in the Plan, use **More actions → Dismiss reminder** instead. The Plan keeps its history and recovery controls. **End this plan** stops tracking the selected Plan, not the session or its other Plans. A new request for a decision still appears in **Needs you**.

- Check the machine as well as the session name. Two machines can have a session with the same name.
- Select a request to review it beside the list or in a phone sheet. Selecting it or opening its terminal marks that update as seen. If the agent still waits, the request moves to the folded **Seen, still waiting** list, and only a new request returns it to **Needs you**. Viewing a request does not answer it or resolve an open Plan decision.
- Select **Keep for later** on an update you reviewed to save it in the folded **Later** list on its machine. **Remove from Later** undoes that. A new update or an open decision takes precedence.
- Automatic previews and **Inspect screen** are read-only. They never mark updates as seen, attach to the terminal or send input.
- Review a Plan decision in place: its evidence, what each action does and what follows. **Approve** always asks for confirmation. If the Plan changes while you read, the decision is disabled until you select **Show latest decision**. **Full Plan** shows every step.
- **View report** shows a text report only if the file still matches what the agent recorded. A match does not verify its claims.
- If the agent offers choices, select one and then **Send answer**. The answer is recorded in the Plan for the agent. It approves nothing and types nothing into a terminal. If a failed step was waiting behind the question, the Plan stays blocked there. Open **Full Plan** and select **Retry step** or **Skip step**. To end the Plan instead of answering, use **More actions → Abandon**. For any other prompt, select **Open terminal**.
- Choose **Open** to go straight to the terminal and reply. On a phone, **Stop session** is in the review. **Next** shows another request in the review pane. In the terminal, it switches to the named session only when you select it.

Choose **Recent changes** (the clock on a phone) for a timeline of the latest status and output times Wolfpack observed. It is not a complete event log. A gap between timestamps does not show how long an agent worked or waited.

### projects and All sessions

Select a request in search results to review it in its project without opening a terminal. A project is one exact folder on one machine. Subsessions stay with the project of the session that started them, also when they run in another worktree. The same folder name on two machines stays two projects.

- **Overview** shows the open request first, then work in progress and results. If nothing needs you, it says so.
- **Terminals** shows a read-only screen of the selected session. Pin up to three more to keep them beside it for this visit. These are snapshots, not live terminals. Turn off **Wrap** to see columns in their original spacing and scroll sideways. **Open terminal** and **Open as grid** attach to the real ones.
- **Activity** lists the latest changes that Wolfpack observed in this project.
- The Plan of the project is beside its review on a wide screen, and in a **Plan** tab on a smaller one.
- Looking through projects, tabs and screens never marks an update as seen. Select a request or result in a list, or **Mark as seen** in its review, to do that.
- On a phone, select **Projects** from the review to see requests, projects and up to five latest results. Open a project for more results. Use Back to return to your place.
- In a terminal, tap or click the exposed terminal to close the session drawer, review or Full Plan and return focus. This does not answer a question or dismiss a confirmation. A green dot in the drawer means the session is working, not that it is selected.
- Single-key shortcuts are off until you turn them on under **Shortcuts** on a desktop. They never act while you type.

**All sessions** is the complete list by machine, with its filters and groups. Wolfpack remembers your choice on this device. **All projects** leads back. Search always uses the complete list.

## 7. optional: reopen from your phone

If setup verified remote access, open the verified Tailnet URL or scan setup's verified QR code on a trusted phone. Find the same session in the Inbox. If the row shows **Open**, use it to reopen the terminal directly.

![Wolfpack phone Sessions view showing persistent sessions available to reopen](assets/wolfpack-mobile-sessions.png)

*Phone checkpoint: the mobile Sessions view shows the same broker-owned sessions from the verified Tailnet route.*

To install Wolfpack on that phone or enable notifications, continue with the [phone, PWA, and notifications guide](./phone-pwa-notifications.md).

Wolfpack access is shell-equivalent. Before sharing access or changing the network boundary, read [security and trust](installation.md#security-and-trust). If a checkpoint fails, use [troubleshooting](troubleshooting.md).
