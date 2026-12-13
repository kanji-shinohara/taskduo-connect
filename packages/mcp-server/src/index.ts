/**
 * @taskduo/mcp-server
 * Official Model Context Protocol (MCP) server for TaskDuo
 * Copyright 2026 TaskDuo Authors
 * Licensed under the Apache License, Version 2.0
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { TaskDuoClient, type TaskDoD, type TaskStatus } from "@taskduo/sdk";
import { z } from "zod";

export const taskStatusSchema = z.enum([
  "ai_todo",
  "ai_in_progress",
  "ai_pending",
  "ai_confirming",
  "ai_error",
  "ai_interrupted",
  "ai_done",
  "ai_unnecessary",
  "human_todo",
  "human_pending",
  "human_in_progress",
  "human_confirming",
  "human_done",
  "human_unnecessary",
  "cicd_running",
  "cicd_failed",
  "cicd_success",
] as const satisfies readonly TaskStatus[]);

export async function startServer(): Promise<void> {
  const client = new TaskDuoClient();

  const server = new McpServer({
    name: "TaskDuo",
    version: "1.0.0",
  });

  // ── task_list ───────────────────────────────────────────────────────────
  server.tool(
    "task_list",
    "List tasks from TaskDuo with optional filtering by status and project.",
    {
      status: taskStatusSchema.optional().describe("Filter by task status"),
      project: z.string().optional().describe("Filter by project name or ID"),
      projectId: z.string().optional().describe("Filter by project ID"),
      label: z.string().optional().describe("Filter tasks by label name"),
      limit: z.number().optional().describe("Limit number of tasks returned"),
    },
    async (args) => {
      try {
        const tasks = await client.listTasks(args);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(tasks, null, 2),
            },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to list tasks: ${err.message}` }],
        };
      }
    }
  );

  // ── task_get ────────────────────────────────────────────────────────────
  server.tool(
    "task_get",
    "Get detailed information of a specific task by its ID.",
    {
      id: z.string().describe("Task UUID"),
    },
    async (args) => {
      try {
        const task = await client.getTask(args.id);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(task, null, 2),
            },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to get task ${args.id}: ${err.message}` }],
        };
      }
    }
  );

  // ── task_create ─────────────────────────────────────────────────────────
  server.tool(
    "task_create",
    "Create a new task in TaskDuo. Detailed content (Markdown) and Definition of Done (DoD) are required.",
    {
      title: z.string().describe("Task title"),
      content: z.string().trim().min(1).describe("Detailed markdown description (Required)"),
      timeoutMinutes: z.number().int().min(1).max(240).nullable().optional(),
      priority: z.enum(["low", "medium", "high", "urgent"]).default("medium"),
      project: z.string().optional().describe("Project name or UUID"),
      projectId: z.string().optional().describe("Project UUID"),
      category: z.string().optional().describe("Category name or ID"),
      labels: z.array(z.string()).optional().describe("Labels/tags to attach to the task"),
      status: z.enum(["ai_todo", "human_todo"]).optional().describe("Initial task status"),
      dods: z.array(
        z.object({
          text: z.string().describe("Definition of done criteria"),
          completed: z.boolean().default(false),
        })
      ).describe("Structured Definition of Done criteria"),
    },
    async (args) => {
      try {
        const task = await client.createTask({
          title: args.title,
          content: args.content,
          timeoutMinutes: args.timeoutMinutes,
          priority: args.priority,
          project: args.project || args.projectId,
          projectId: args.projectId,
          category: args.category,
          labels: args.labels,
          status: args.status || "ai_todo",
          dods: args.dods,
        });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(task, null, 2),
            },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to create task: ${err.message}` }],
        };
      }
    }
  );

  // ── task_start ──────────────────────────────────────────────────────────
  server.tool(
    "task_start",
    "Declare starting work on a task. Transitions status to 'ai_in_progress' and records execution plan.",
    {
      id: z.string().describe("Task UUID"),
      summary: z.string().describe("Summary of the implementation plan before starting work"),
    },
    async (args) => {
      try {
        const task = await client.startTask(args.id, args.summary);
        return {
          content: [
            {
              type: "text",
              text: `Task marked as 'ai_in_progress'. You may now proceed with work.\n\n${JSON.stringify(task, null, 2)}`,
            },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to start task: ${err.message}` }],
        };
      }
    }
  );

  // ── task_complete ───────────────────────────────────────────────────────
  server.tool(
    "task_complete",
    "Declare completion of a task. Sets status to 'ai_confirming' when requiresHumanReview is true or 'ai_done' otherwise. Updates DoD items only when 'dods' is provided.",
    {
      id: z.string().describe("Task UUID"),
      summary: z.string().describe("Brief summary of accomplishments and verification"),
      result: z.string().optional().describe("Detailed execution result markdown"),
      requiresHumanReview: z.boolean().optional().describe("Set to true when the task produced deliverables (UI, images, reports, docs) requiring human completion review ('ai_confirming'). Defaults to false ('ai_done')."),
      dods: z.array(
        z.object({
          text: z.string(),
          completed: z.boolean(),
        })
      ).optional().describe("Explicit replacement DoD list, including each item's completion state"),
    },
    async (args) => {
      try {
        const resultText = args.result || args.summary;
        const task = await client.completeTask(args.id, resultText, args.dods, {
          requiresHumanReview: args.requiresHumanReview,
        });
        return {
          content: [
            {
              type: "text",
              text: `Task successfully marked as '${task.status}'.\n\n${JSON.stringify(task, null, 2)}`,
            },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to complete task: ${err.message}` }],
        };
      }
    }
  );

  // ── task_update ─────────────────────────────────────────────────────────
  server.tool(
    "task_update",
    "Update an existing task in TaskDuo.",
    {
      id: z.string().describe("Task UUID"),
      title: z.string().optional(),
      content: z.string().optional(),
      timeoutMinutes: z.number().int().min(1).max(240).nullable().optional(),
      status: taskStatusSchema.optional(),
      priority: z.enum(["low", "medium", "high", "urgent"]).optional(),
      labels: z.array(z.string()).optional().describe("Labels/tags to attach to the task"),
      result: z.string().optional(),
      humanConfirmations: z.array(z.any()).optional(),
      dods: z.array(
        z.object({
          text: z.string(),
          completed: z.boolean(),
        })
      ).optional(),
    },
    async (args) => {
      try {
        const { id, ...updateData } = args;
        const task = await client.updateTask(id, updateData);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(task, null, 2),
            },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to update task: ${err.message}` }],
        };
      }
    }
  );

  // ── task_delete ─────────────────────────────────────────────────────────
  server.tool(
    "task_delete",
    "Delete a task by ID.",
    {
      id: z.string().describe("Task UUID"),
    },
    async (args) => {
      try {
        await client.deleteTask(args.id);
        return {
          content: [{ type: "text", text: `Task ${args.id} deleted successfully.` }],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to delete task: ${err.message}` }],
        };
      }
    }
  );

  // ── project_list ────────────────────────────────────────────────────────
  server.tool(
    "project_list",
    "List all accessible projects in TaskDuo.",
    {},
    async () => {
      try {
        const projects = await client.listProjects();
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(projects, null, 2),
            },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [{ type: "text", text: `Failed to list projects: ${err.message}` }],
        };
      }
    }
  );

  // ── role_models_get ─────────────────────────────────────────────────────
  server.tool(
    "role_models_get",
    "Get resolved AI agent and model assignments for the 9 specialized subagent roles within the specified project's allowed AI agents.",
    {
      project: z
        .string()
        .optional()
        .describe("Optional project name or UUID"),
    },
    async (args) => {
      try {
        const mappings = await client.getRoleMappings(args.project);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(mappings, null, 2),
            },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to get role mappings: ${err.message}`,
            },
          ],
        };
      }
    }
  );

  // ── subagent_run ────────────────────────────────────────────────────────
  server.tool(
    "subagent_run",
    "Delegate a bounded subtask (implementation, bugfix_debug, test_tdd, refactoring, planning_design, exploration, code_review, security_audit, research_docs) to the optimal AI agent and model strictly within the project's allowed AI agents.",
    {
      role: z
        .string()
        .describe(
          "Subagent role key: implementation | bugfix_debug | test_tdd | refactoring | planning_design | exploration | code_review | security_audit | research_docs"
        ),
      prompt: z.string().min(1).describe("Actionable prompt for the subagent"),
      project: z.string().optional().describe("Project name or UUID"),
      projectId: z.string().optional().describe("Project UUID"),
      taskId: z
        .string()
        .optional()
        .describe("Optional Task UUID to inherit project scope and working directory"),
      cwd: z.string().optional().describe("Optional working directory"),
      agentOverride: z
        .string()
        .optional()
        .describe("Optional explicit AI agent ID (must be permitted by project allowedAgents)"),
      modelOverride: z
        .string()
        .optional()
        .describe("Optional explicit AI model override"),
      timeoutSec: z
        .number()
        .min(10)
        .max(900)
        .optional()
        .describe("Execution timeout in seconds (10-900, default 300)"),
    },
    async (args) => {
      try {
        const res = await client.runSubagent(args);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify(res, null, 2),
            },
          ],
        };
      } catch (err: any) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Failed to run subagent: ${err.message}`,
            },
          ],
        };
      }
    }
  );

  // ── Start Transport ─────────────────────────────────────────────────────
  const transport = new StdioServerTransport();
  await server.connect(transport);
}
