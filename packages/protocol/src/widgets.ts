import { z } from "zod";

export const TurnWidgetOptionItemSchema = z.object({
  id: z.string().optional(),
  label: z.string().min(1),
  prompt: z.string().min(1).optional(),
});

export const TurnOptionsWidgetSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("options"),
  prompt: z.string().optional(),
  options: z.array(TurnWidgetOptionItemSchema).min(1),
});

export const TurnCardWidgetSchema = z.object({
  id: z.string().min(1),
  kind: z.literal("card"),
  cardKind: z.string().optional(),
  title: z.string().min(1),
  subtitle: z.string().optional(),
  url: z.string().optional(),
  status: z.string().optional(),
});

export const TurnWidgetSchema = z.discriminatedUnion("kind", [
  TurnOptionsWidgetSchema,
  TurnCardWidgetSchema,
]);

export type TurnWidgetOptionItem = z.infer<typeof TurnWidgetOptionItemSchema>;
export type TurnOptionsWidget = z.infer<typeof TurnOptionsWidgetSchema>;
export type TurnCardWidget = z.infer<typeof TurnCardWidgetSchema>;
export type TurnWidget = z.infer<typeof TurnWidgetSchema>;
