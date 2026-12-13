/**
 * The tools an agent has for the board: they are on the sessions of agents in a conversation and
 * on no other, they act as the agent, in its conversation, and a refusal comes back as a tool
 * error the model can read.
 */
import type {
  BoardTaskDetail,
  BoardTaskView,
  TaskActivityView,
  TaskCardData,
} from "@eta/client-contracts";
import type { KernelTool } from "@eta/core";
import { execFileSync } from "node:child_process";
import process from "node:process";
import { describe, expect, it } from "vitest";
import { taskKey } from "../src/session-owner";
import { SettingStore } from "../src/settings/store";
import { TaskDraftExpirer } from "../src/tasks/draft-timeout";
import { until } from "./support/client";
import { tempDir } from "./support/host";
import { call, say, scriptedModels } from "./support/models";
import { world } from "./support/world";

const TOOLS = [
  "draft_task",
  "edit_draft_task",
  "list_tasks",
  "get_task",
  "create_task",
  "update_task",
  "comment_task",
];

/** An agent that makes the calls it is given, one per model request, and then says it is done. */
function script(calls: ReturnType<typeof call>[]) {
  const results: string[] = [];
  const { models, requests } = scriptedModels((request) => {
    if (request.lastRole === "toolResult") results.push(request.last);
    return calls[results.length] ?? say("done");
  });
  return { models, requests, results };
}

describe("the task tools", () => {
  it("are offered to an agent in a conversation, and to a bare session not at all", async () => {
    const { models, requests } = scriptedModels(() => say("ok"));
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id]);
    await w.watch(group.id);
    const sent = await w.send(group.id, "hi");
    await w.settled(group.id, sent.replies[0]!.id);
    expect(requests[0]!.tools).toEqual(expect.arrayContaining(TOOLS));

    const { session } = (await w.client.call("sessions", "create", {
      cwd: project.path,
    })) as { session: string };
    await w.client.call("sessions", "prompt", { session, text: "hello" });
    await until(() => requests.length === 2);
    expect(requests[1]!.tools).not.toContain("create_task");
    expect(requests[1]!.tools).not.toContain("draft_task");
    expect(requests[1]!.tools).not.toContain("edit_draft_task");
  });

  it("make, read, change and comment on tasks as the agent, in its conversation", async () => {
    const { models, results } = script([
      call("create_task", {
        title: "Write the docs",
        description: "The README",
        workspace: "local",
      }),
      call("list_tasks", {}),
      call("update_task", { task: "#1", status: "in_review" }),
      call("comment_task", { task: "1", body: "ready for you" }),
      call("get_task", { task: "1" }),
      call("list_tasks", { status: "done" }),
    ]);
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id]);
    await w.watch(group.id);
    w.client.subscribe("tasks");

    const sent = await w.send(group.id, "please track the docs");
    const reply = await w.settled(group.id, sent.replies[0]!.id);
    expect(reply.text).toBe("done");
    expect(results).toHaveLength(6);

    expect(results[0]).toBe('Created task #1 "Write the docs".');
    expect(results[1]).toBe(
      "#1 [todo] Write the docs — never run, created by Ada",
    );
    expect(results[2]).toBe('#1 is now [in_review] "Write the docs".');
    expect(results[3]).toBe("Commented on #1. It goes to Ada (the executor).");
    // The task in full: its line, its description, and a timeline an agent can read.
    expect(results[4]).toContain(
      "#1 [in_review] Write the docs — never run, created by Ada",
    );
    expect(results[4]).toContain("The README");
    expect(results[4]).toMatch(/\[created\] Ada/);
    expect(results[4]).toMatch(/\[status\] Ada: todo -> in_review/);
    expect(results[4]).toMatch(/\[comment\] Ada: ready for you/);
    expect(results[5]).toBe("The board has no such tasks.");

    await until(
      () =>
        (w.client.section<BoardTaskView[]>("tasks", "list") ?? []).length === 1,
    );
    expect(
      w.client.section<BoardTaskView[]>("tasks", "list")![0],
    ).toMatchObject({
      number: 1,
      status: "in_review",
      comments: 1,
      // It is linked to the conversation the agent made it in, and credited to the agent.
      conversationId: group.id,
      createdBy: { kind: "agent", agentId: ada.id },
    });
    const task = w.host.db
      .query<{ id: string }, []>("SELECT id FROM task")
      .get()!;
    w.client.subscribe(`tasks.${task.id}`);
    await until(
      () => w.client.section(`tasks.${task.id}`, "activity") !== undefined,
    );
    const activity = w.client.section<TaskActivityView[]>(
      `tasks.${task.id}`,
      "activity",
    )!;
    expect(activity.map((entry) => entry.kind)).toEqual([
      "created",
      "status",
      "comment",
    ]);
    expect(activity.every((entry) => entry.actor.agentId === ada.id)).toBe(
      true,
    );
    // A task an agent made is not a draft: no card is put in the timeline.
    expect(w.rows(group.id).some((row) => row.kind === "task_card")).toBe(
      false,
    );
  });

  it("say a dependency's history in words a model reads, though the host writes only its data", async () => {
    const { models, results } = script([
      call("create_task", { title: "A" }),
      call("create_task", {
        title: "B",
        dependsOn: [{ task: "#1", requireDone: true }],
      }),
      call("update_task", { task: "#2", removeDependencies: ["#1"] }),
      call("get_task", { task: "2" }),
    ]);
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id]);
    await w.watch(group.id);
    const sent = await w.send(group.id, "go");
    await w.settled(group.id, sent.replies[0]!.id);

    const stored = w.host.db
      .query<{ body: string | null }, []>(
        "SELECT body FROM task_activity WHERE kind = 'dependency'",
      )
      .all();
    expect(stored.map((row) => row.body)).toEqual([null, null]);
    expect(results[3]).toMatch(
      /\[dependency\] Ada: Waits for #1 "A" \(only done resolves it\)\./,
    );
    expect(results[3]).toMatch(
      /\[dependency\] Ada: No longer waits for #1 "A"\./,
    );
  });

  it("report what the board refuses as an error the model reads", async () => {
    const { models, results } = script([
      call("create_task", { title: "x", status: "finished" }),
      call("get_task", { task: "99" }),
      call("update_task", { task: "99", title: "y" }),
      call("comment_task", { task: "99", body: "z" }),
      call("draft_task", { title: " ", goal: "g", acceptance: "a" }),
    ]);
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id]);
    await w.watch(group.id);
    const sent = await w.send(group.id, "go");
    await w.settled(group.id, sent.replies[0]!.id);

    expect(results[0]).toMatch(/status must be one of/);
    expect(results[1]).toBe("no such task: 99");
    expect(results[2]).toBe("no such task: 99");
    expect(results[3]).toBe("no such task: 99");
    expect(results[4]).toBe("a task needs a title");
    expect(w.host.db.query("SELECT COUNT(*) AS n FROM task").get()).toEqual({
      n: 0,
    });
  });

  it("tell an agent a task is archived, write on it as asked, and say in the result that it brought it back", async () => {
    // One list of calls per message the agent is sent.
    const phases = [
      [
        call("create_task", { title: "Kept" }),
        call("create_task", { title: "Away" }),
        call("create_task", { title: "Also away" }),
      ],
      [
        call("list_tasks", { archived: "include" }),
        call("get_task", { task: "2" }),
        call("update_task", { task: "#2", title: "Renamed" }),
        call("comment_task", { task: "3", body: "one more thing" }),
        call("get_task", { task: "2" }),
        call("update_task", { task: "#1", title: "Kept still" }),
        call("comment_task", { task: "1", body: "fine" }),
      ],
    ];
    const results: string[] = [];
    let phase = -1;
    let step = 0;
    const { models } = scriptedModels((request) => {
      if (request.lastRole === "toolResult") results.push(request.last);
      else {
        phase += 1;
        step = 0;
      }
      return phases[phase]?.[step++] ?? say("done");
    });
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id]);
    await w.watch(group.id);
    const first = await w.send(group.id, "make them");
    await w.settled(group.id, first.replies[0]!.id);
    const away = w.host.product.board.find("2")!;
    const alsoAway = w.host.product.board.find("3")!;
    // The user puts #2 and #3 away by hand, the way the board's Archive does.
    await w.client.call("tasks", "archive", { taskId: away.id });
    await w.client.call("tasks", "archive", { taskId: alsoAway.id });

    const second = await w.send(group.id, "go on");
    await w.settled(group.id, second.replies[0]!.id);
    const [
      listed,
      read,
      updated,
      commented,
      reread,
      plainUpdate,
      plainComment,
    ] = results.slice(3);

    // The reading tools say it is archived, by whom and when.
    expect(listed).toMatch(
      /#2 \[todo\] \[archived\] Away — .*; archived: the user archived it by hand at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC: they put it away on purpose/,
    );
    expect(listed).toMatch(/^#1 \[todo\] Kept — never run, created by Ada$/m);
    expect(read).toMatch(
      /\nArchived: the user archived it by hand at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC.*Changing or commenting on it brings it back onto the board\./,
    );

    // Without any confirmation, the change is made, and the result says it undid the user's archive.
    expect(updated).toMatch(
      /^#2 is now \[todo\] "Renamed"\.\n\nNote: #2 was archived: the user archived it by hand at \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC: they put it away on purpose\. This change brought it back onto the board; tell the user\.$/,
    );
    expect(commented).toMatch(
      /^Commented on #3\. It goes to Ada \(the executor\)\.\n\nNote: #3 was archived: the user archived it by hand at .*This change brought it back onto the board; tell the user\.$/,
    );
    expect(reread).toMatch(
      /^#2 \[todo\] Renamed — never run, created by Ada\nWorks in/,
    );
    expect(w.host.product.board.find(away.id)!.archivedAt).toBeNull();
    expect(w.host.product.board.find(alsoAway.id)!.archivedAt).toBeNull();
    const comments = w.host.db
      .query<{ body: string }, [string]>(
        "SELECT body FROM task_activity WHERE task_id = ? AND kind = 'comment'",
      )
      .all(alsoAway.id);
    expect(comments.map((row) => row.body)).toEqual(["one more thing"]);

    // A task that is not archived gets no note.
    expect(plainUpdate).toBe('#1 is now [todo] "Kept still".');
    expect(plainComment).toBe(
      "Commented on #1. It goes to Ada (the executor).",
    );
  });

  it("let an agent hand a drafted task to the user, who confirms it and sees a card the agent keeps current", async () => {
    // Ada drafts; later, in the same conversation, she moves the task the user confirmed.
    let step = 0;
    const { models } = scriptedModels((request) => {
      if (request.lastRole === "toolResult") return say("ok");
      step += 1;
      return step === 1
        ? call("draft_task", {
            title: "Add tests",
            goal: "Cover the board",
            acceptance: "They pass",
            source: "第 1 条",
          })
        : call("update_task", { task: "1", status: "done" });
    });
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id]);
    await w.watch(group.id);

    const first = await w.send(group.id, "tests?");
    await w.settled(group.id, first.replies[0]!.id);
    const draft = w.rows(group.id).find((row) => row.kind === "task_draft")!;
    // What the agent said about where it came from is kept.
    expect(String(draft.data.description)).toContain("第 1 条.");
    await w.client.call("tasks", "confirmDraft", {
      conversationId: group.id,
      messageId: draft.id,
    });

    const second = await w.send(group.id, "all done?");
    await w.settled(group.id, second.replies[0]!.id);
    await until(
      () =>
        (w.row(group.id, draft.id)?.data as unknown as TaskCardData).status ===
        "done",
    );
    expect(w.row(group.id, draft.id)?.kind).toBe("task_card");
  });

  it("surfaces task ownership in create_task, list_tasks, and get_task responses", async () => {
    const { models, results } = script([
      call("create_task", {
        title: "For Bola",
        description: "Delegated task",
        workspace: "local",
        assignee: "Bola",
      }),
      call("create_task", {
        title: "For self",
        description: "Creator executes",
        workspace: "local",
      }),
      call("create_task", {
        title: "Blank assignee",
        description: "Normalized to creator",
        workspace: "local",
        assignee: "   ",
      }),
      call("list_tasks", {}),
      call("get_task", { task: "1" }),
      call("get_task", { task: "2" }),
      call("get_task", { task: "4" }),
    ]);
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const bola = await w.agent("Bola");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id, bola.id]);
    await w.watch(group.id);

    const first = await w.send(group.id, "create the tasks");
    await w.settled(group.id, first.replies[0]!.id);

    // Also verify a user-created task (`tasks.create`) shows its assignee in list/get.
    await w.client.call("tasks", "create", {
      conversationId: group.id,
      workspace: "local",
      tasks: [{ title: "User made", assignee: bola.id }],
    });
    const tools = new Map(
      w.host.product.sessionHooks
        .sessionTools({
          meta: {
            id: "conv-session",
            createdAt: 0,
            cwd: project.path,
            agentId: ada.id,
            conversationId: group.id,
          },
          session: undefined as never,
        })
        .map((tool) => [tool.name, tool] as const),
    );
    const listAfterUserCreate = (await tools.get("list_tasks")!.execute(
      {},
      {
        turn: 1,
        toolCallId: "list-after",
        signal: new AbortController().signal,
        toolContext: {},
      },
    )) as { content: { text: string }[] };
    const getAfterUserCreate = (await tools.get("get_task")!.execute(
      { task: "4" },
      {
        turn: 1,
        toolCallId: "get-after",
        signal: new AbortController().signal,
        toolContext: {},
      },
    )) as { content: { text: string }[] };

    expect(results[0]).toBe('Created task #1 "For Bola", executed by Bola.');
    expect(results[1]).toBe('Created task #2 "For self".');
    expect(results[2]).toBe('Created task #3 "Blank assignee".');

    expect(results[3]).toContain(
      "#1 [todo] For Bola — never run, created by Ada, assigned to Bola",
    );
    expect(results[3]).toMatch(
      /^#2 \[todo\] For self — never run, created by Ada$/m,
    );
    expect(results[3]).toMatch(
      /^#3 \[todo\] Blank assignee — never run, created by Ada$/m,
    );

    expect(results[4]).toMatch(
      /^#1 \[todo\] For Bola — never run, created by Ada, assigned to Bola\nWorks in/,
    );
    expect(results[5]).toMatch(
      /^#2 \[todo\] For self — never run, created by Ada\nWorks in/,
    );
    expect(results[6]).toBe("no such task: 4");

    const listedText = listAfterUserCreate.content.map((b) => b.text).join("");
    const userTaskText = getAfterUserCreate.content.map((b) => b.text).join("");
    expect(listedText).toContain(
      "#4 [todo] User made — never run, created by the user, assigned to Bola",
    );
    expect(userTaskText).toMatch(
      /^#4 \[todo\] User made — never run, created by the user, assigned to Bola\nWorks in/,
    );
  });

  it("refuses assignee and unknown fields on conversation update_task without mutating the board or recording activity", async () => {
    const { models } = scriptedModels(() => say("ok"));
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const bola = await w.agent("Bola");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id, bola.id]);

    const parent = w.host.product.board.create(
      {
        title: "Parent",
        conversationId: group.id,
        workspace: "local",
        status: "backlog",
      },
      { kind: "agent", agentId: ada.id },
    );
    const dep = w.host.product.board.create(
      {
        title: "Dependency",
        conversationId: group.id,
        workspace: "local",
      },
      { kind: "agent", agentId: ada.id },
    );
    const target = w.host.product.board.create(
      {
        title: "Target",
        description: "Initial",
        conversationId: group.id,
        workspace: "local",
      },
      { kind: "agent", agentId: ada.id },
    );
    const withDep = w.host.product.board.create(
      {
        title: "With dep",
        conversationId: group.id,
        workspace: "local",
        dependsOn: [{ task: dep.id }],
      },
      { kind: "agent", agentId: ada.id },
    );

    const tools = new Map(
      w.host.product.sessionHooks
        .sessionTools({
          meta: {
            id: "conv-session",
            createdAt: 0,
            cwd: project.path,
            agentId: ada.id,
            conversationId: group.id,
          },
          session: undefined as never,
        })
        .map((tool) => [tool.name, tool] as const),
    );
    const callUpdate = async (args: Record<string, unknown>) => {
      const tool: KernelTool = tools.get("update_task")!;
      const result = (await tool.execute(args, {
        turn: 1,
        toolCallId: "t1",
        signal: new AbortController().signal,
        toolContext: {},
      })) as { content: { text: string }[]; isError?: boolean };
      return {
        text: result.content.map((block) => block.text).join(""),
        isError: result.isError === true,
      };
    };

    const targetActivityCount = w.host.product.board.activity(target.id).length;
    const withDepActivityCount = w.host.product.board.activity(
      withDep.id,
    ).length;

    const badAssignee = await callUpdate({
      task: `#${target.number}`,
      title: "Changed",
      status: "in_progress",
      parent: parent.id,
      addDependencies: [{ task: dep.id }],
      assignee: "zzz-not-an-agent",
    });
    expect(badAssignee.isError).toBe(true);
    expect(badAssignee.text).toMatch(
      /invalid arguments for update_task:.*\/assignee.*must not have additional properties/,
    );

    const realIdAssignee = await callUpdate({
      task: target.id,
      assignee: bola.id,
    });
    expect(realIdAssignee.isError).toBe(true);
    expect(realIdAssignee.text).toMatch(
      /invalid arguments for update_task:.*\/assignee.*must not have additional properties/,
    );

    const realNameAssignee = await callUpdate({
      task: `#${withDep.number}`,
      removeDependencies: [dep.id],
      assignee: "Bola",
    });
    expect(realNameAssignee.isError).toBe(true);
    expect(realNameAssignee.text).toMatch(
      /invalid arguments for update_task:.*\/assignee.*must not have additional properties/,
    );

    const unknownFields = await callUpdate({
      task: `#${target.number}`,
      title: "Changed",
      parent: parent.id,
      addDependencies: [{ task: dep.id }],
      foo: "bar",
      priority: "high",
    });
    expect(unknownFields.isError).toBe(true);
    expect(unknownFields.text).toMatch(
      /invalid arguments for update_task:.*\/foo.*\/priority.*must not have additional properties/,
    );

    // No DB, parent, dependency, or activity changes occurred.
    expect(w.host.product.board.detail(target.id)).toMatchObject({
      title: "Target",
      description: "Initial",
      status: "todo",
      parentId: null,
      assigneeAgentId: null,
      dependsOn: [],
    });
    expect(w.host.product.board.activity(target.id)).toHaveLength(
      targetActivityCount,
    );
    expect(w.host.product.board.detail(withDep.id)!.dependsOn).toHaveLength(1);
    expect(w.host.product.board.activity(withDep.id)).toHaveLength(
      withDepActivityCount,
    );

    const allowed = await callUpdate({
      task: `#${target.number}`,
      title: "Updated cleanly",
    });
    expect(allowed).toEqual({
      isError: false,
      text: `#${target.number} is now [todo] "Updated cleanly".`,
    });
    expect(w.host.product.board.detail(target.id)!.title).toBe(
      "Updated cleanly",
    );
  });

  it("refuses assignee and unknown fields on run update_task without mutating the task or recording activity", async () => {
    const { models } = scriptedModels(() => say("ok"));
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const bola = await w.agent("Bola");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id, bola.id]);

    const task = w.host.product.board.create(
      {
        title: "Run task",
        description: "Original",
        conversationId: group.id,
        workspace: "local",
        assignee: bola.id,
      },
      { kind: "agent", agentId: ada.id },
    );

    const tools = new Map(
      w.host.product.sessionHooks
        .sessionTools({
          meta: {
            id: "run-session",
            createdAt: 0,
            cwd: project.path,
            agentId: bola.id,
            conversationId: taskKey(task.id),
          },
          session: undefined as never,
        })
        .map((tool) => [tool.name, tool] as const),
    );
    const callUpdate = async (args: Record<string, unknown>) => {
      const tool: KernelTool = tools.get("update_task")!;
      const result = (await tool.execute(args, {
        turn: 1,
        toolCallId: "t1",
        signal: new AbortController().signal,
        toolContext: {},
      })) as { content: { text: string }[]; isError?: boolean };
      return {
        text: result.content.map((block) => block.text).join(""),
        isError: result.isError === true,
      };
    };

    const beforeActivityCount = w.host.product.board.activity(task.id).length;

    const badAssignee = await callUpdate({
      title: "Changed",
      status: "blocked",
      assignee: "zzz-not-an-agent",
    });
    expect(badAssignee.isError).toBe(true);
    expect(badAssignee.text).toMatch(
      /invalid arguments for update_task:.*\/assignee.*must not have additional properties/,
    );

    const realAssignee = await callUpdate({
      assignee: ada.id,
    });
    expect(realAssignee.isError).toBe(true);
    expect(realAssignee.text).toMatch(
      /invalid arguments for update_task:.*\/assignee.*must not have additional properties/,
    );

    const unknownFields = await callUpdate({
      parent: "#1",
      extra: true,
      status: "done",
    });
    expect(unknownFields.isError).toBe(true);
    expect(unknownFields.text).toMatch(
      /invalid arguments for update_task:.*\/parent.*\/extra.*must not have additional properties/,
    );

    expect(w.host.product.board.detail(task.id)).toMatchObject({
      title: "Run task",
      description: "Original",
      status: "todo",
      assigneeAgentId: bola.id,
    });
    expect(w.host.product.board.activity(task.id)).toHaveLength(
      beforeActivityCount,
    );

    const allowed = await callUpdate({
      title: "Run updated",
    });
    expect(allowed).toEqual({
      isError: false,
      text: `#${task.number} is now [todo] "Run updated".`,
    });
    expect(w.host.product.board.detail(task.id)!.title).toBe("Run updated");
  });

  it("lets group agents assign create_task, draft_task, and create_subtask to group members while refusing non-members and Captain", async () => {
    const { models } = scriptedModels(() => say("ok"));
    const w = await world({ captain: true, models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const bola = await w.agent("Bola");
    const outsider = await w.agent("Outsider");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id, bola.id]);
    const captainId = w.host.product.captain.identity()!.agentId;

    const tools = new Map(
      w.host.product.sessionHooks
        .sessionTools({
          meta: {
            id: "conv-session",
            createdAt: 0,
            cwd: project.path,
            agentId: ada.id,
            conversationId: group.id,
          },
          session: undefined as never,
        })
        .map((tool) => [tool.name, tool] as const),
    );
    const callTool = async (
      map: Map<string, KernelTool>,
      name: string,
      args: Record<string, unknown>,
    ) => {
      const result = (await map.get(name)!.execute(args, {
        turn: 1,
        toolCallId: `${name}-1`,
        signal: new AbortController().signal,
        toolContext: {},
      })) as { content: { text: string }[]; isError?: boolean };
      return {
        text: result.content.map((block) => block.text).join(""),
        isError: result.isError === true,
      };
    };

    const okCreate = await callTool(tools, "create_task", {
      title: "Member task",
      workspace: "local",
      assignee: "Bola",
    });
    expect(okCreate).toEqual({
      isError: false,
      text: 'Created task #1 "Member task", executed by Bola.',
    });

    const okDraft = await callTool(tools, "draft_task", {
      title: "Member draft",
      goal: "Check group draft",
      acceptance: "Works",
      workspace: "local",
      assignee: bola.id,
    });
    expect(okDraft.isError).toBe(false);
    expect(okDraft.text).toContain("executed by Bola");

    for (const target of [outsider.id, "Outsider", captainId, "Captain"]) {
      const badCreate = await callTool(tools, "create_task", {
        title: "Refused create",
        workspace: "local",
        assignee: target,
      });
      expect(badCreate.isError).toBe(true);
      const badDraft = await callTool(tools, "draft_task", {
        title: "Refused draft",
        goal: "Should fail",
        acceptance: "Never",
        workspace: "local",
        assignee: target,
      });
      expect(badDraft.isError).toBe(true);
    }

    const parentTask = w.host.product.board.find("1")!;
    w.host.db
      .query(
        `INSERT INTO task_run (id, task_id, status, session_key, created_at)
         VALUES ('run-sub', ?, 'running', ?, 0)`,
      )
      .run(parentTask.id, taskKey(parentTask.id));
    const runToolMap = new Map(
      w.host.product.sessionHooks
        .sessionTools({
          meta: {
            id: "run-sub",
            createdAt: 0,
            cwd: project.path,
            agentId: bola.id,
            conversationId: taskKey(parentTask.id),
          },
          session: undefined as never,
        })
        .map((tool) => [tool.name, tool] as const),
    );
    const badSubOut = await callTool(runToolMap, "create_subtask", {
      title: "Bad sub",
      description: "Outside",
      assignee: outsider.id,
    });
    expect(badSubOut.isError).toBe(true);
    expect(badSubOut.text).toMatch(/not a member/);

    const badSubCap = await callTool(runToolMap, "create_subtask", {
      title: "Bad sub cap",
      description: "Captain",
      assignee: "Captain",
    });
    expect(badSubCap.isError).toBe(true);
    expect(badSubCap.text).toMatch(/Captain cannot be assigned/);

    const okSub = await callTool(runToolMap, "create_subtask", {
      title: "For Ada",
      description: "Inside group",
      assignee: ada.id,
    });
    expect(okSub).toEqual({
      isError: false,
      text: 'Created subtask #2 "For Ada" of #1, executed by Ada; it starts now.',
    });
  });

  it("documents parallel per-agent execution and fit-based assignment on draft_task, create_task, and create_subtask assignee schemas", async () => {
    const { models } = scriptedModels(() => say("ok"));
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id]);

    const convTools = new Map(
      w.host.product.sessionHooks
        .sessionTools({
          meta: {
            id: "conv-schema-session",
            createdAt: 0,
            cwd: project.path,
            agentId: ada.id,
            conversationId: group.id,
          },
          session: undefined as never,
        })
        .map((tool) => [tool.name, tool] as const),
    );

    const parentTask = w.host.product.board.create(
      {
        title: "Schema parent",
        workspace: "local",
        conversationId: group.id,
      },
      { kind: "agent", agentId: ada.id },
    );
    w.host.db
      .query(
        `INSERT INTO task_run (id, task_id, status, session_key, created_at)
         VALUES ('run-schema', ?, 'running', ?, 0)`,
      )
      .run(parentTask.id, taskKey(parentTask.id));
    const runTools = new Map(
      w.host.product.sessionHooks
        .sessionTools({
          meta: {
            id: "run-schema",
            createdAt: 0,
            cwd: project.path,
            agentId: ada.id,
            conversationId: taskKey(parentTask.id),
          },
          session: undefined as never,
        })
        .map((tool) => [tool.name, tool] as const),
    );

    const assigneeDescription = (
      map: Map<string, KernelTool>,
      name: string,
    ): string => {
      const tool = map.get(name) as
        | {
            parameters?: {
              properties?: { assignee?: { description?: string } };
            };
          }
        | undefined;
      return tool?.parameters?.properties?.assignee?.description ?? "";
    };

    for (const [map, name] of [
      [convTools, "draft_task"],
      [convTools, "create_task"],
      [runTools, "create_subtask"],
    ] as const) {
      const description = assigneeDescription(map, name);
      expect(description).toContain(
        "run multiple tasks concurrently in parallel",
      );
      expect(description).toContain("isolated session and worktree");
      expect(description).toContain(
        "capability/role/model fit rather than load-balancing or round-robining",
      );
    }
  });

  it("lets a second agent edit a pending draft in-place before user confirmation, without creating a task", async () => {
    const { models } = scriptedModels(() => say("ok"));
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const bola = await w.agent("Bola");
    const outsider = await w.agent("Outsider");
    const repoDir = await tempDir("eta-tools-repo-");
    const jj = (...args: string[]) =>
      execFileSync("jj", ["--no-pager", "--color=never", ...args], {
        cwd: repoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    jj("git", "init", "--colocate", ".");
    jj("config", "set", "--repo", "user.name", "Test");
    jj("config", "set", "--repo", "user.email", "test@example.com");
    jj("commit", "-m", "init");
    const project = await w.project({ path: repoDir });
    const group = await w.group(project.id, [ada.id, bola.id], "review-flow");
    await w.watch(group.id);

    const toolsFor = (agentId: string, conversationId = group.id) =>
      new Map(
        w.host.product.sessionHooks
          .sessionTools({
            meta: {
              id: `conv-${agentId}-${conversationId}`,
              createdAt: 0,
              cwd: project.path,
              agentId,
              conversationId,
            },
            session: undefined as never,
          })
          .map((tool) => [tool.name, tool] as const),
      );
    const callTool = async (
      map: Map<string, KernelTool>,
      name: string,
      args: Record<string, unknown>,
    ) => {
      const result = (await map.get(name)!.execute(args, {
        turn: 1,
        toolCallId: `${name}-1`,
        signal: new AbortController().signal,
        toolContext: {},
      })) as {
        content: { text: string }[];
        details?: Record<string, unknown>;
        isError?: boolean;
      };
      return {
        text: result.content.map((block) => block.text).join(""),
        details: result.details,
        isError: result.isError === true,
      };
    };

    const adaTools = toolsFor(ada.id);
    const bolaTools = toolsFor(bola.id);

    // Seed tasks #1 (parent) and #2 (dependency) to validate parent/dependsOn on edit.
    const parentTask = w.host.product.board.create(
      {
        title: "Stage 1",
        status: "backlog",
        workspace: "local",
        conversationId: group.id,
      },
      { kind: "agent", agentId: ada.id },
    );
    const depTask = w.host.product.board.create(
      { title: "Prereq", workspace: "local", conversationId: group.id },
      { kind: "agent", agentId: ada.id },
    );

    // 1. Agent A (Ada) creates a draft; draftId is returned in text and details.
    const drafted = await callTool(adaTools, "draft_task", {
      title: "Initial title",
      goal: "Initial goal",
      decided: "Initial decided",
      acceptance: "Initial acceptance",
      workspace: "local",
    });
    expect(drafted.isError).toBe(false);
    const draftId = String(drafted.details?.draftId ?? "");
    expect(draftId).not.toBe("");
    expect(drafted.text).toContain(`draftId: ${draftId}`);

    await until(() => w.rows(group.id).some((r) => r.id === draftId));
    const beforeRow = w.rows(group.id).find((r) => r.id === draftId)!;
    expect(beforeRow.kind).toBe("task_draft");

    // 2. Agent B (Bola) edits the single pending draft omitting draftId.
    const editedOmitted = await callTool(bolaTools, "edit_draft_task", {
      title: "Reviewed title",
      goal: "Reviewed goal",
    });
    expect(editedOmitted.isError).toBe(false);
    expect(editedOmitted.text).toContain(`draftId: ${draftId}`);

    // No board task was created by editing.
    expect(w.host.product.board.list()).toHaveLength(2);

    // 3. Agent B edits with explicit draftId, updating remaining fields & resolving assignee/parent/dependsOn.
    const editedExplicit = await callTool(bolaTools, "edit_draft_task", {
      draftId,
      acceptance: "Reviewed acceptance",
      assignee: "Bola",
      status: "backlog",
      workspace: "worktree",
      base: "release/1.2",
      branch: "feat/reviewed-draft",
      parent: `#${parentTask.number}`,
      dependsOn: [{ task: `#${depTask.number}`, requireDone: true }],
    });
    expect(editedExplicit.isError).toBe(false);
    expect(editedExplicit.text).toContain("executed by Bola");
    expect(editedExplicit.text).toContain("isolated jj workspace");
    expect(editedExplicit.text).toContain(
      "suggested remote bookmark feat/reviewed-draft",
    );
    expect(editedExplicit.text).toContain("no local branch created");

    // Invalid assignee (non-member) is refused.
    const badAssignee = await callTool(bolaTools, "edit_draft_task", {
      draftId,
      assignee: outsider.name,
    });
    expect(badAssignee.isError).toBe(true);
    expect(badAssignee.text).toContain("not a member");

    // The draft row was updated in-place and bumped revision for connected clients.
    await until(
      () =>
        (w.rows(group.id).find((r) => r.id === draftId)?.revision ?? 0) ===
        beforeRow.revision + 2,
    );
    const afterRow = w.rows(group.id).find((r) => r.id === draftId)!;
    expect(afterRow.kind).toBe("task_draft");
    expect(afterRow.revision).toBe(beforeRow.revision + 2);
    expect(afterRow.data).toMatchObject({
      title: "Reviewed title",
      status: "backlog",
      assignee: bola.id,
      workspace: "worktree",
      base: "release/1.2",
      branch: "feat/reviewed-draft",
      parentId: parentTask.id,
      dependsOn: [{ taskId: depTask.id, requireDone: true }],
    });
    expect(String(afterRow.data.description)).toContain(
      "## Goal\n\nReviewed goal",
    );
    expect(String(afterRow.data.description)).toContain(
      "## Decided\n\nInitial decided",
    );
    expect(String(afterRow.data.description)).toContain(
      "## Acceptance criteria\n\nReviewed acceptance",
    );

    // 4. User confirms the edited draft -> creates task with Agent B's updated fields.
    const confirmed = (await w.client.call("tasks", "confirmDraft", {
      conversationId: group.id,
      messageId: draftId,
    })) as { task: BoardTaskDetail };
    expect(confirmed.task).toMatchObject({
      title: "Reviewed title",
      status: "backlog",
      assigneeAgentId: bola.id,
      parentId: parentTask.id,
      workspace: {
        mode: "worktree",
        base: "release/1.2",
        branch: "feat/reviewed-draft",
      },
    });
    const inspected = await callTool(adaTools, "get_task", {
      task: `#${confirmed.task.number}`,
    });
    expect(inspected.isError).toBe(false);
    expect(inspected.text).toContain("isolated jj workspace");
    expect(inspected.text).toContain(
      "suggested remote bookmark: feat/reviewed-draft",
    );
    expect(inspected.text).toContain("no local branch created");
    expect(confirmed.task.description).toContain("## Goal\n\nReviewed goal");
    expect(confirmed.task.description).toContain(
      "## Acceptance criteria\n\nReviewed acceptance",
    );
  });

  it("requires explicit draftId when multiple pending drafts exist and rejects non-pending or cross-conversation drafts", async () => {
    const { models } = scriptedModels(() => say("ok"));
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const bola = await w.agent("Bola");
    const project = await w.project();
    const group1 = await w.group(project.id, [ada.id, bola.id], "g1");
    const group2 = await w.group(project.id, [ada.id, bola.id], "g2");

    const toolsFor = (agentId: string, conversationId: string) =>
      new Map(
        w.host.product.sessionHooks
          .sessionTools({
            meta: {
              id: `conv-${agentId}-${conversationId}`,
              createdAt: 0,
              cwd: project.path,
              agentId,
              conversationId,
            },
            session: undefined as never,
          })
          .map((tool) => [tool.name, tool] as const),
      );
    const callTool = async (
      map: Map<string, KernelTool>,
      name: string,
      args: Record<string, unknown>,
    ) => {
      const result = (await map.get(name)!.execute(args, {
        turn: 1,
        toolCallId: `${name}-1`,
        signal: new AbortController().signal,
        toolContext: {},
      })) as {
        content: { text: string }[];
        details?: Record<string, unknown>;
        isError?: boolean;
      };
      return {
        text: result.content.map((block) => block.text).join(""),
        details: result.details,
        isError: result.isError === true,
      };
    };

    const adaG1 = toolsFor(ada.id, group1.id);
    const bolaG1 = toolsFor(bola.id, group1.id);
    const bolaG2 = toolsFor(bola.id, group2.id);

    const d1 = await callTool(adaG1, "draft_task", {
      title: "First draft",
      goal: "g1",
      acceptance: "a1",
      workspace: "local",
    });
    const d2 = await callTool(adaG1, "draft_task", {
      title: "Second draft",
      goal: "g2",
      acceptance: "a2",
      workspace: "local",
    });
    const id1 = String(d1.details?.draftId ?? "");
    const id2 = String(d2.details?.draftId ?? "");

    // Multiple pending drafts -> omitting draftId returns an error listing both IDs & titles.
    const ambiguous = await callTool(bolaG1, "edit_draft_task", {
      title: "Ambiguous",
    });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toContain(id1);
    expect(ambiguous.text).toContain("First draft");
    expect(ambiguous.text).toContain(id2);
    expect(ambiguous.text).toContain("Second draft");

    // Cross-conversation edit is rejected.
    const crossConv = await callTool(bolaG2, "edit_draft_task", {
      draftId: id1,
      title: "Wrong conv",
    });
    expect(crossConv.isError).toBe(true);
    expect(crossConv.text).toContain("no such task draft");

    // Confirmed draft cannot be edited.
    await w.client.call("tasks", "confirmDraft", {
      conversationId: group1.id,
      messageId: id1,
    });
    const confirmedEdit = await callTool(bolaG1, "edit_draft_task", {
      draftId: id1,
      title: "After confirm",
    });
    expect(confirmedEdit.isError).toBe(true);
    expect(confirmedEdit.text).toContain("already confirmed");

    // Discarded draft cannot be edited.
    await w.client.call("tasks", "discardDraft", {
      conversationId: group1.id,
      messageId: id2,
    });
    const discardedEdit = await callTool(bolaG1, "edit_draft_task", {
      draftId: id2,
      title: "After discard",
    });
    expect(discardedEdit.isError).toBe(true);
    expect(discardedEdit.text).toContain("already discarded");

    // Expired draft cannot be edited.
    const d3 = await callTool(adaG1, "draft_task", {
      title: "Expiring draft",
      goal: "g3",
      acceptance: "a3",
      workspace: "local",
    });
    const id3 = String(d3.details?.draftId ?? "");
    const row3 = w.host.product.board
      .pendingDrafts()
      .find((d) => d.id === id3)!;
    await w.client.call("tasks", "setSettings", {
      draftTimeout: { enabled: true, minutes: 5, action: "discard" },
    });
    const expirer = new TaskDraftExpirer({
      board: w.host.product.board,
      settings: new SettingStore(w.host.db),
      timer: false,
      now: () => row3.createdAt + 10 * 60 * 1000,
    });
    expect(expirer.sweep()).toEqual([id3]);
    const expiredEdit = await callTool(bolaG1, "edit_draft_task", {
      draftId: id3,
      title: "After expiry",
    });
    expect(expiredEdit.isError).toBe(true);
    expect(expiredEdit.text).toContain("expired");
  });

  it("documents cross-scope self-wake in conversation comment_task and keeps own-comment rule in task scope", async () => {
    const { models } = scriptedModels(() => say("ok"));
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id]);
    const task = w.host.product.board.create(
      {
        title: "Scoped description",
        conversationId: group.id,
        workspace: "local",
      },
      { kind: "agent", agentId: ada.id },
    );

    const convComment = w.host.product.sessionHooks
      .sessionTools({
        meta: {
          id: "conv-desc-session",
          createdAt: 0,
          cwd: project.path,
          agentId: ada.id,
          conversationId: group.id,
        },
        session: undefined as never,
      })
      .find((tool) => tool.name === "comment_task")!;
    const runComment = w.host.product.sessionHooks
      .sessionTools({
        meta: {
          id: "run-desc-session",
          createdAt: 0,
          cwd: project.path,
          agentId: ada.id,
          conversationId: taskKey(task.id),
        },
        session: undefined as never,
      })
      .find((tool) => tool.name === "comment_task")!;

    expect(convComment.description).not.toContain(
      "Your own comment never wakes you",
    );
    expect(convComment.description).toContain(
      "still wakes that task's isolated executor session",
    );
    expect(convComment.description).toContain("wake: false");
    expect(runComment.description).toContain(
      "Your own comment never wakes you.",
    );
  });

  it("updates removeDependencies and addDependencies atomically so a waiting run is not released mid-update", async () => {
    const { models } = scriptedModels(() => say("ok"));
    const w = await world({ models });
    const ada = await w.agent("Ada");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id]);
    const actor = { kind: "agent", agentId: ada.id } as const;
    const make = (
      title: string,
      extra: {
        status?: string;
        dependsOn?: { task: string; requireDone?: boolean }[];
      } = {},
    ) =>
      w.host.product.board.create(
        {
          title,
          description: title,
          status: "backlog",
          conversationId: group.id,
          workspace: "local",
          ...extra,
        },
        actor,
      );
    const runsOf = (id: string) => w.host.product.board.detail(id)!.runs;
    const tools = new Map(
      w.host.product.sessionHooks
        .sessionTools({
          meta: {
            id: "atomic-update",
            createdAt: 0,
            cwd: project.path,
            agentId: ada.id,
            conversationId: group.id,
          },
          session: undefined as never,
        })
        .map((tool) => [tool.name, tool] as const),
    );
    const update = async (args: Record<string, unknown>) => {
      const tool: KernelTool = tools.get("update_task")!;
      const result = (await tool.execute(args, {
        turn: 1,
        toolCallId: "atomic-update",
        signal: new AbortController().signal,
        toolContext: {},
      })) as { content: { text: string }[]; isError?: boolean };
      return {
        text: result.content.map((block) => block.text).join(""),
        isError: result.isError === true,
      };
    };

    const a = make("A");
    const c = make("C");
    const b = make("B", {
      status: "todo",
      dependsOn: [{ task: a.id }],
    });
    await until(() => runsOf(b.id).at(-1)?.queueReason === "waiting_deps");

    // Removing A and adding C in one call must not open a moment where B waits for nothing.
    const swapped = await update({
      task: `#${b.number}`,
      removeDependencies: [a.id],
      addDependencies: [{ task: c.id }],
    });
    expect(swapped.isError).toBe(false);
    expect(w.host.product.board.detail(b.id)!.dependsOn).toEqual([
      expect.objectContaining({ number: c.number, state: "waiting" }),
    ]);
    expect(runsOf(b.id)).toHaveLength(1);
    expect(runsOf(b.id).at(-1)).toMatchObject({
      status: "queued",
      queueReason: "waiting_deps",
    });

    // When the final dependency is resolved, the same atomic swap does release the run.
    const e = make("E");
    w.host.product.board.update(e.id, { status: "in_review" }, actor);
    const d = make("D", {
      status: "todo",
      dependsOn: [{ task: a.id }],
    });
    await until(() => runsOf(d.id).at(-1)?.queueReason === "waiting_deps");
    const released = await update({
      task: `#${d.number}`,
      removeDependencies: [a.id],
      addDependencies: [{ task: e.id }],
    });
    expect(released.isError).toBe(false);
    expect(w.host.product.board.detail(d.id)!.dependsOn).toEqual([
      expect.objectContaining({ number: e.number, state: "resolved" }),
    ]);
    await until(() => runsOf(d.id).at(-1)?.status !== "queued");
  });

  it("rolls back the whole dependency batch when any edge is refused", async () => {
    const { models } = scriptedModels(() => say("ok"));
    const w = await world({ models });
    const ada = await w.agent("Ada");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id]);
    const actor = { kind: "agent", agentId: ada.id } as const;
    const make = (
      title: string,
      extra: {
        status?: string;
        dependsOn?: { task: string; requireDone?: boolean }[];
      } = {},
    ) =>
      w.host.product.board.create(
        {
          title,
          description: title,
          status: "backlog",
          conversationId: group.id,
          workspace: "local",
          ...extra,
        },
        actor,
      );
    const runsOf = (id: string) => w.host.product.board.detail(id)!.runs;
    const tools = new Map(
      w.host.product.sessionHooks
        .sessionTools({
          meta: {
            id: "rollback-update",
            createdAt: 0,
            cwd: project.path,
            agentId: ada.id,
            conversationId: group.id,
          },
          session: undefined as never,
        })
        .map((tool) => [tool.name, tool] as const),
    );
    const update = async (args: Record<string, unknown>) => {
      const tool: KernelTool = tools.get("update_task")!;
      const result = (await tool.execute(args, {
        turn: 1,
        toolCallId: "rollback-update",
        signal: new AbortController().signal,
        toolContext: {},
      })) as { content: { text: string }[]; isError?: boolean };
      return {
        text: result.content.map((block) => block.text).join(""),
        isError: result.isError === true,
      };
    };

    const a = make("A");
    const c = make("C");
    const e = make("E");
    const cancelled = make("Cancelled");
    w.host.product.board.update(cancelled.id, { status: "cancelled" }, actor);
    const b = make("B", {
      status: "todo",
      dependsOn: [{ task: a.id }],
    });
    // C waits for B, so adding B -> C would close a cycle.
    w.host.product.board.addDependency(c.id, b.id, {}, actor);
    await until(() => runsOf(b.id).at(-1)?.queueReason === "waiting_deps");
    const before = w.host.product.board.activity(b.id).length;

    const missingTask = await update({
      task: `#${b.number}`,
      removeDependencies: [a.id],
      addDependencies: [{ task: "#99" }],
    });
    expect(missingTask.isError).toBe(true);
    expect(missingTask.text).toMatch(/no such task/);

    const cycle = await update({
      task: `#${b.number}`,
      removeDependencies: [a.id],
      addDependencies: [{ task: c.id }],
    });
    expect(cycle.isError).toBe(true);
    expect(cycle.text).toMatch(/cycle/);

    const missingEdge = await update({
      task: `#${b.number}`,
      removeDependencies: [e.id],
      addDependencies: [{ task: e.id }],
    });
    expect(missingEdge.isError).toBe(true);
    expect(missingEdge.text).toMatch(/does not wait for/);

    const toCancelled = await update({
      task: `#${b.number}`,
      removeDependencies: [a.id],
      addDependencies: [{ task: cancelled.id }],
    });
    expect(toCancelled.isError).toBe(true);
    expect(toCancelled.text).toMatch(/cancelled/);

    // Nothing of any refused batch survived: A is still B's only dependency and the run still waits.
    expect(w.host.product.board.detail(b.id)!.dependsOn).toEqual([
      expect.objectContaining({ number: a.number, state: "waiting" }),
    ]);
    expect(w.host.product.board.activity(b.id)).toHaveLength(before);
    expect(runsOf(b.id)).toHaveLength(1);
    expect(runsOf(b.id).at(-1)).toMatchObject({
      status: "queued",
      queueReason: "waiting_deps",
    });
  });

  it("documents requireDone, addDependencies and status/start guardrails in the tool schema", async () => {
    const { models } = scriptedModels(() => say("ok"));
    const w = await world({ models, tasks: { runs: false } });
    const ada = await w.agent("Ada");
    const project = await w.project();
    const group = await w.group(project.id, [ada.id]);
    const tools = new Map(
      w.host.product.sessionHooks
        .sessionTools({
          meta: {
            id: "schema-guardrails",
            createdAt: 0,
            cwd: project.path,
            agentId: ada.id,
            conversationId: group.id,
          },
          session: undefined as never,
        })
        .map((tool) => [tool.name, tool] as const),
    );
    type JsonSchema = {
      description?: string;
      properties?: Record<string, JsonSchema>;
      items?: JsonSchema;
    };
    const schemaOf = (name: string): JsonSchema =>
      (tools.get(name) as unknown as { parameters?: JsonSchema } | undefined)
        ?.parameters ?? {};

    const update = schemaOf("update_task");
    const requireDone =
      update.properties?.addDependencies?.items?.properties?.requireDone
        ?.description ?? "";
    expect(requireDone).toContain("Defaults to false");
    expect(requireDone).toContain("leave unset");
    expect(requireDone).toContain("JJ concurrent");
    expect(requireDone).toContain(
      "foundation, contract or high-risk gate tasks",
    );

    const addDependencies =
      update.properties?.addDependencies?.description ?? "";
    expect(addDependencies).toContain("updates `requireDone` in place");
    expect(addDependencies).toContain("no need to remove it first");

    const status = update.properties?.status?.description ?? "";
    expect(status).toContain(
      "Moving backlog to todo does not create or queue a run",
    );
    expect(status).toContain("start: true");

    const start = update.properties?.start?.description ?? "";
    expect(start).toContain("Pass start: true");

    const createRequireDone =
      schemaOf("create_task").properties?.dependsOn?.items?.properties
        ?.requireDone?.description ?? "";
    expect(createRequireDone).toContain("Defaults to false");
    expect(createRequireDone).toContain(
      "foundation, contract or high-risk gate tasks",
    );
  });
});
