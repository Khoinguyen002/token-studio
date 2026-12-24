import { z } from "zod";

export const TodoStatusSchema = z.enum([
  "pending",
  "in_progress",
  "done",
  "blocked",
  "cancelled",
]);
export type TodoStatus = z.infer<typeof TodoStatusSchema>;

export const SessionTodoItemSchema = z.object({
  id: z.string().trim().min(1).max(64),
  content: z.string().trim().min(1).max(500),
  status: TodoStatusSchema,
  note: z.string().trim().max(500).optional(),
  position: z.number().int().nonnegative(),
  sourceTurnSeq: z.number().int().positive().nullable().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type SessionTodoItem = z.infer<typeof SessionTodoItemSchema>;

export const TodoWriteModeSchema = z.enum([
  "merge",
  "replace",
  "clear_completed",
  "clear_all",
]);
export type TodoWriteMode = z.infer<typeof TodoWriteModeSchema>;

export const ReplaceSessionTodosBodySchema = z.object({
  items: z
    .array(
      z.object({
        id: z.string().trim().min(1).max(64).optional(),
        content: z.string().trim().min(1).max(500),
        status: TodoStatusSchema.default("pending"),
        note: z.string().trim().max(500).nullable().optional(),
      }),
    )
    .max(100),
});

export const CreateSessionTodoBodySchema = z.object({
  content: z.string().trim().min(1).max(500),
  status: TodoStatusSchema.default("pending"),
  note: z.string().trim().max(500).optional(),
});

export const UpdateSessionTodoBodySchema = z.object({
  content: z.string().trim().min(1).max(500).optional(),
  status: TodoStatusSchema.optional(),
  note: z.string().trim().max(500).nullable().optional(),
  position: z.number().int().nonnegative().optional(),
});
