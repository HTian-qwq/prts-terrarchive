/**
 * DSH 0.2.3 replaced the tool executor with root registries: `ctx.tools.getAll()` needs a selected
 * root, and `schemas()` is gone. These helpers keep the fixtures working on both generations.
 */
import type { Context } from '@deepseek-ai/cordis'

/** Select the native root registry on Hosts that require one; earlier Hosts need nothing. */
export async function selectNativeToolRoot(root: Context): Promise<void> {
  const pipeline = await import('@deepseek-ai/dsh-tools/pipeline') as { NativeToolRegistry?: new () => unknown }
  const Registry = pipeline.NativeToolRegistry
  if (Registry === undefined) return
  // The tools service starts once its own dependencies (system prompt, session projections) are up.
  await new Promise<void>((resolve) => {
    root.inject(['tools'], (ctx) => {
      (ctx.tools as unknown as { setRoot: (registry: unknown) => () => void }).setRoot(new Registry())
      resolve()
    })
  })
}

/** The tool definitions a scope sees, under either API generation. */
export function toolList(root: Context, scope?: object): readonly { name: string }[] {
  const tools = root.tools as unknown as { schemas?: (scope?: object) => { name: string }[]; getAll: (scope?: object) => { name: string }[] }
  return typeof tools.schemas === 'function' ? tools.schemas(scope) : tools.getAll(scope)
}

/** Run one tool call; DSH 0.2.x executes batches of model tool-call blocks and returns per-call results. */
export async function executeTool(root: Context, input: { agent?: object; name: string; arguments: object; callId: string; signal: AbortSignal }): Promise<any> {
  const tools = root.tools as unknown as { execute: (input: object) => Promise<any> }
  const batch = await tools.execute({ agent: input.agent, signal: input.signal,
    calls: [{ type: 'tool-call', id: input.callId, name: input.name, arguments: JSON.stringify(input.arguments) }] })
  if (!Array.isArray(batch?.results)) return batch
  return batch.results.find((row: { callId: string }) => row.callId === input.callId)?.result
}
