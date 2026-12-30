# Orca agent topology

A read-only sidebar for [Orca](https://www.onorca.dev). See which agents are working, which need your attention, and what each subagent did without switching between conversations.

**Project → Workspace → agent → subagent** or **No project → agent → subagent**.

![Moonseed's sky-map workspace connects the Draw starfield agent to the selected Place stars subagent, with its work history on the right.](docs/images/agent-topology.webp)

*AI-generated concept using fictional data. The night sky illustrates the task, not an in-panel image preview.*

Orca thread homes are grouped by host without displaying their internal UUID directories. Open local chat tabs are reconciled with verified session records, including background tabs that the host agent list omits. Moving a chat between workspaces keeps its selection and history when its Orca session identity is known. Unverified terminals remain workspace-scoped.

## Install

Requires Orca **1.4.300 or later**. Install the latest tagged release from GitHub:

```sh
orca plugin install solhao/orca-agent-topology
```

Review the requested access in Orca, then open the plugin in the right sidebar. The panel uses Chinese labels.

## Choose a view

- **拓扑 (Topology)** keeps projects and workspaces visible. No-project chats connect directly to a host-specific group.
- **全局执行 (Global execution)** lists parent sessions across workspaces, with attention first, then working, ended, idle and historical sessions. Only the running group starts expanded. Click a status heading to toggle it; the panel keeps your choices across refreshes and view switches. Press **F** to reveal the current chat. Each group is ordered by recent activity. The first line shows the session title, followed by its origin and available execution metadata. Child timelines stay under their own parent.

Switching views keeps the selected conversation, status filter, history setting and expanded child groups. Click an ancestor in the detail breadcrumb to return to its topology. The moving dots respect reduced-motion settings.

## Explore the graph

- **Follow the active conversation.** Switching chats or workspaces moves the highlight. When you move to an editor or browser, the last chat explicitly focused in the same workspace stays highlighted if it is still visible in another split. Otherwise the panel follows a sole visible chat or falls back to the workspace. It never guesses from a title or recent activity. When a tab is still loading, only the workspace path is highlighted. Selecting the workspace yourself highlights all its agents. A green path shows your selection; the current-session marker identifies Orca's focus. Turn off focus following to keep inspecting another branch.
- **Hide idle branches.** In topology, “仅看活跃” hides idle sessions and empty workspaces while retaining finished turns, focus, unread workspaces and active subagents. Unread status is workspace-wide. Turn it off for all open sessions. Global execution keeps its own collapsible groups.
- **Filter by status.** Select a status to show matching agents and their ancestors. Select it again to clear the filter. With no status filter, enable history to see closed conversations and previously active workspaces.
- **Inspect a subagent.** In topology, only agents with children have a count button on the right edge. Click it to open or close that branch without opening the conversation. You can open several branches independently. “收起分支” closes them all. Select a child to read its replies, tool names, outcomes and durations.
- **Read an expanded branch.** Running, waiting and blocked children appear first in start-time order. Completed, stopped and failed runs share one collapsed “已结束” group. Only actual failures receive a failure count. Idle and unverifiable entries stay in a separate neutral group; an unknown outcome is not treated as a success. Global execution keeps its vertical child groups.
- **Read without losing your place.** User messages appear on the right and replies on the left. Scroll up to pause automatic scrolling, or jump to the latest message to resume it. On narrow panels, go back to the graph to return to the same position.

Topology reserves no child column until a branch opens. On wide panels the children appear to the right of their agent. On narrow panels the project and workspace become a clickable path above each group, keeping agents and children side by side. Closing the last branch restores the original columns.

Status counts refer to parent agents only. “已结束” means the execution ended, not that you marked the thread as done. The detail header shows current tool names or recorded turn durations when available. Expand “更多” to see available token counts, branch and path. The header stays compact across refreshes and resets when you switch nodes. Its subagent breakdown links to a failed child; the peak counts overlapping lifetimes (including waits), and is omitted for incomplete timing data. Failure text is retrieved only for the selected child, never added to graph snapshots.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| Up / Down | Move within the current level |
| Left / Right | Go to the parent / first visible child |
| Tab, then Enter or Space | Focus and toggle the branch count or a collapsed group |
| Home / End | Go to the first / last node at this level |
| Enter / Esc | Open details / return to the graph |
| F | Find the current conversation, clearing the status filter if needed |
| R | Refresh the graph |

## Updates and history

The panel listens for workspace, agent, and local journal changes. Unchanged graph updates preserve the mounted cards and keyboard focus; tool and token changes in topology update the detail header without rebuilding the conversation. While visible, it checks focus and missed updates every 1.5 seconds and reconciles the graph after 15 seconds without a full scan. A manual refresh requests a new scan even if another is in progress. The refresh tooltip shows the last update time. Failed or delayed updates surface a warning with the last snapshot time and a retry action.

Closing a chat updates the open tab list automatically. If Orca retains its history, it can still appear with history enabled.

Each host agent scan prioritizes the current workspace and covers up to 48 workspaces. Verified local chat tabs are reconciled separately. An open tab with no known turn is idle, not a completed task. Regular history includes up to 40 conversations, at most five per workspace. The local journal can supply up to 40 additional parent conversations with subagents. Removed workspaces appear only in history when their project can still be identified. The plugin never recreates them on disk.

Parent details show the latest 60 visible messages. Subagent history loads 60 entries at a time. Long entries are marked when truncated at 2,400 UTF-16 code units.

## Access and privacy

This is a **trusted-worker** plugin. Its worker runs on the Orca host with the operating system access of your user account. The plugin does not send network requests, run terminal commands, or start, stop, or message agents.

| Declared capability | Used for |
| --- | --- |
| `workspace:read` | Project, workspace, and terminal metadata and changes |
| `agent:read` | Agent status and status changes |
| `history:read` | Local session metadata from Orca |
| `storage:own` | The latest 240 status events, including titles and identifiers, and up to 128 hashed workspace and tab pairs for split focus |

For tab focus, model details, and conversation history, the worker also opens Orca's local `profile-state.db` and `agent-session-domain.db` in read-only mode. It does not read provider transcript files. To disable direct database access, set `ORCA_AGENT_TOPOLOGY_DISABLE_LOCAL_DB=1` in the environment that launches Orca. Host-provided metadata and status events remain available.

Parent replies are kept separate from subagent work. A subagent must match the parent session, current journal epoch, and subagent ID. Remote session IDs are never used to retrieve local conversations. The panel excludes hidden entries, reasoning, and raw tool inputs and outputs. If the journal format changes or ownership cannot be verified, the plugin does not fall back to a mixed transcript.

The sidebar can display private paths, titles, and messages. Check what is visible before sharing a screenshot or your screen.

## Validate a checkout

```sh
orca plugin validate . --json
orca plugin check . --json
```

For TypeScript checks, run `orca plugin types . --json` to generate the local declarations, then run `tsc -p .`. The HTML panel needs a separate visual check in Orca.

## License

[MIT](LICENSE)
