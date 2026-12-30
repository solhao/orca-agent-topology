# Orca Agent Topology

**agent 实况** is a read-only sidebar for [Orca](https://www.onorca.dev). Find a running agent, expand its subagents to the right, and read one task’s work history without switching chats.

![The Draw starfield agent has four subagents. Place stars is running, Test orbit is waiting, and two finished tasks are folded together. The right pane shows the work history for Place stars.](docs/images/agent-topology.webp)

*The v0.6.0 panel with fictional data. The green **4** opens the branch for Draw starfield. The **2** beside Mix chimes stays closed.*

## Install or update

Requires **Orca 1.4.300 or later**. The panel uses Chinese labels.

**New installation** — install the [latest tagged release](https://github.com/solhao/orca-agent-topology/releases/latest):

```sh
orca plugin install solhao/orca-agent-topology
```

Review the [requested access](#access-and-privacy) and follow Orca’s approval prompt. Open **agent 实况** in the right sidebar.

**Already installed from GitHub?** Update the existing plugin:

```sh
orca plugin update solhao.agent-topology
```

## Inspect a subagent

1. In **拓扑** (Topology), follow the project and workspace to the parent agent. Chats without a project sit directly under their host group.
2. Click the **number on the agent’s right edge**, not the card. The number counts all known subagents, including finished ones. Only agents with subagents have this button.
3. Select a child to read its **工作历史** (work history). Wide panels show details alongside the graph. On a narrow panel, use **返回拓扑** or **Esc** to return to the same branch.
4. Click the number again to close just that branch, or **收起分支** to close all of them. Closing the last branch frees the space used by the child column.

You can open several branches at once. When space is tight, the project and workspace become a clickable path above each group, so parent and child stay side by side.

| What you see | What it means |
| --- | --- |
| **运行中** · **等待中** · **需处理** | Running, waiting and blocked tasks appear individually in start order. |
| **已结束** | Completed, stopped and failed runs share one collapsed group. Only failures add a failure count. Expand the group to see each outcome. |
| **空闲** · **未确认** | Idle tasks and tasks without a verified outcome appear in a separate, neutral group. An unknown outcome does not count as a success. |

Select the **parent card** for a summary. Click its failure count to jump to the most recently started failed child. **并发峰值** counts overlapping subagent lifetimes, including waits. It appears only when timing data is complete and at least two tasks overlapped.

## Find a conversation

- **全局执行** (Global execution) groups parent sessions across workspaces by status, with the most recent activity first in each group. Only the running group starts open. Subagents stay below their parent. Switch back to **拓扑** to see their connections.
- **仅看活跃** (Active only) hides idle chats and empty workspaces in topology. Finished turns, the focused chat, unread workspaces and active subagents can still appear. Turn it off to see all open sessions.
- **含历史** (Include history) adds closed conversations that Orca still retains. If the control is disabled, click the selected status filter again to clear it. The status counts at the top refer to parent agents, not subagents.
- **跟随焦点** (Follow focus) tracks the chat you select in Orca. The green path shows your selection in the panel; **当前** marks Orca’s current chat. Turn off focus following to inspect another branch, or press **F** to find the current chat.

In a split workspace, switching to an editor or browser keeps the last explicitly focused chat highlighted while it remains visible. Otherwise the panel follows the only visible chat or highlights the workspace. It never guesses from titles or recent activity.

## Read work history

A child’s history shows its task, visible replies, tool names, outcomes and durations when available. **查看更早记录** loads older work in pages of 60 entries. Parent details show the latest 60 visible messages separately. Entries longer than 2,400 UTF-16 code units are marked as truncated.

Scroll up to pause automatic scrolling. Jump to the latest entry to resume it. The detail header shows available timing and tool information; **更多** reveals token counts, branch and path when available.

### Keyboard shortcuts

| Key | Action |
| --- | --- |
| ↑ / ↓ | Move between nodes at the same level |
| ← / → | Go to the parent or first visible child |
| Tab, then Enter or Space | Focus and toggle a count button or collapsed group |
| Home / End | Go to the first or last node, or scroll to the start or end of a focused history |
| Enter / Esc | Open details or return to the graph |
| F | Find the current conversation, clearing the status filter if needed |
| R | Refresh the graph |

<details>
<summary>Refresh behavior and history limits</summary>

The panel listens for workspace, agent and local journal changes. While visible, it checks for missed updates every 1.5 seconds and requests a full scan after 15 seconds without one. Hover over refresh to see the last update time. If updates stall, press **R** to request a new scan.

Each host scan prioritizes the current workspace and covers up to 48 workspaces. The panel checks verified local chat tabs separately, including background tabs. When Orca can identify a session across workspaces, moving the chat preserves its selection and history. Unverified terminals remain scoped to their workspace.

Regular history includes up to 40 conversations, at most five per workspace. The local journal can supply up to 40 additional parent conversations with subagents. Removed workspaces appear only in history when their project can still be identified. The plugin never recreates them on disk.

</details>

## Access and privacy

The panel is read-only with respect to your chats and workspaces. It **does not upload conversations, make network requests, run terminal commands, or control agents**. It does save status and focus information locally.

Orca runs the plugin as a **trusted worker** with the operating system access of your user account. The declared capabilities describe the Orca APIs it uses, not an operating system sandbox.

| Capability | What the plugin uses it for |
| --- | --- |
| `workspace:read` | Project, workspace and terminal metadata and changes |
| `agent:read` | Agent status and status changes |
| `history:read` | Local session metadata supplied by Orca |
| `storage:own` | Up to 240 recent status events, including titles and identifiers, and up to 128 hashed workspace/tab pairs for focus tracking |

**Local databases.** For tab focus, model details and work history, the worker also opens Orca’s `profile-state.db` and `agent-session-domain.db` in read-only mode. It does not read provider transcript files. To disable direct database access, set `ORCA_AGENT_TOPOLOGY_DISABLE_LOCAL_DB=1` in the environment that launches Orca. Host-provided metadata and status events remain available, but journal-backed subagents and conversation details will be unavailable.

**Conversation boundaries.** A subagent must match the parent session, current journal epoch and subagent ID. Remote session IDs are never used to retrieve local conversations. The panel excludes hidden entries, reasoning and raw tool inputs and outputs. If it cannot verify ownership, it does not substitute a mixed transcript.

**Before sharing your screen**, check the visible titles, paths and messages. The example above uses fictional data; your panel shows your own sessions.

## Validate a checkout

```sh
orca plugin validate . --json
orca plugin check . --json
```

For TypeScript checks, run `orca plugin types . --json` to generate the local declarations, then run `tsc -p .`. Check the HTML panel visually in Orca as well.

## License

[MIT](LICENSE)
