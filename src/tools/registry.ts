import { z } from "zod"
import {
  bounded,
  day,
  excerpt,
  failure,
  hour,
  key,
  redact,
  requireThat,
  sensitive,
  type Failure,
} from "../core/util.ts"
import type { Context } from "../core/runtime.ts"
import type { Capability, Surface } from "../core/types.ts"
import type { Model } from "../core/settings.ts"
import type { Store } from "../core/store.ts"
import { verifiedAction, type VerifiedAction } from "../providers/claims.ts"
import type { Committer, Operation } from "../work/authority.ts"
import type { ToolSchema } from "../providers/context.ts"

export type ToolResult = {
  state: "success" | "empty" | Failure
  observation: string
  refs: string[]
  spill?: string
  verified?: VerifiedAction
}
type ToolBase<I, R> = {
  name: string
  version: number
  description: string
  input: z.ZodType<I>
  result: z.ZodType<R>
  surfaces: Surface[]
  permission: string
  credential?: string
  deadline: number
  delegate?: boolean
  private?: boolean
  verify: (result: R, input: I) => string[] | undefined
}
export type Tool<I, R> = ToolBase<I, R> &
  (
    | {
        effect: "read" | "prepare"
        idempotency: "pure"
        execute: (input: I, ctx: Context) => Promise<R>
      }
    | {
        effect: Exclude<Capability, "read" | "prepare">
        idempotency: "reconcile"
        operation: (input: I) => Operation
        adapter: Committer
        receipt: (ref: string, signal: AbortSignal) => Promise<R>
      }
  )
type Bound = {
  schema: ToolSchema
  version: number
  deadline: number
  delegate: boolean
  private: boolean
  surfaces: Surface[]
  permission: string
  effect: Capability
  call: (
    value: unknown,
    ctx: Context,
    grant?: string,
  ) => Promise<{ data: unknown; refs: string[]; verified?: VerifiedAction }>
}
export type ToolScope = { allowed: Set<string>; model: Model; surface: Surface; audience: string }
export class Registry {
  store: Store
  entries = new Map<string, Bound>()
  constructor(store: Store) {
    this.store = store
  }
  register<I, R>(tool: Tool<I, R>) {
    requireThat(
      /^[a-z][a-z0-9_]{1,62}$/.test(tool.name) &&
        tool.version > 0 &&
        tool.deadline > 0 &&
        !this.entries.has(tool.name),
    )
    const params = z.toJSONSchema(tool.input, { target: "draft-7" })
    delete params.$schema
    const schema: ToolSchema = {
      type: "function",
      function: { name: tool.name, description: tool.description, parameters: params },
    }
    const call = async (value: unknown, ctx: Context, grant?: string) => {
      const parsed = tool.input.safeParse(value)
      requireThat(parsed.success, "bad-input")
      requireThat(ctx.runtime.inbox.current(ctx.fence) && !ctx.signal.aborted, "cancelled")
      const input = parsed.data
      let result: R, verified: VerifiedAction | undefined
      if (tool.idempotency === "pure") result = await tool.execute(input, ctx)
      else {
        requireThat(grant, "auth")
        const op = tool.operation(input)
        requireThat(op.capability === tool.effect, "conflict")
        const e = await ctx.runtime.authority.execute(
          ctx.fence,
          op,
          grant,
          tool.adapter,
          ctx.signal,
          tool.name,
        )
        requireThat(e.state === "verified" && e.proof, "unknown")
        result = await tool.receipt(e.proof.ref, ctx.signal)
        verified = verifiedAction(op, e.proof.state)
      }
      const checked = tool.result.safeParse(result)
      requireThat(checked.success, "partial")
      const refs = tool.verify(checked.data, input)
      requireThat(
        refs && (!verified || refs.length > 0) && refs.every((x) => !!x && !sensitive(x)),
        "partial",
      )
      return { data: checked.data, refs, verified }
    }
    this.entries.set(tool.name, {
      schema,
      call,
      version: tool.version,
      deadline: tool.deadline,
      delegate: !!tool.delegate,
      private: !!tool.private,
      permission: tool.permission,
      surfaces: tool.surfaces,
      effect: tool.effect,
    })
  }
  allowed(name: string, scope: ToolScope) {
    const t = this.entries.get(name)
    return t &&
      scope.model !== "fallback" &&
      t.surfaces.includes(scope.surface) &&
      scope.allowed.has(t.permission) &&
      (!t.private || scope.audience === "owner") &&
      (!t.delegate || scope.model !== "luna") &&
      !this.store.get("disabled-tool", name)
      ? t
      : undefined
  }
  schemas(scope: ToolScope, names?: string[]) {
    return (names ?? [...this.entries.keys()]).flatMap((n) => {
      const e = this.allowed(n, scope)
      return e ? [e.schema] : []
    })
  }
  async dispatch(
    name: string,
    args: unknown,
    ctx: Context,
    scope: ToolScope,
    grant?: string,
  ): Promise<ToolResult> {
    const start = performance.now()
    let state: ToolResult["state"] = "unavailable"
    const id = key(ctx.run.id, ctx.run.revision, name, args)
    try {
      const entry = this.allowed(name, scope)
      requireThat(
        entry && scope.audience === ctx.turn.audience && scope.surface === ctx.turn.source,
        "missing-capability",
      )
      requireThat(!sensitive(JSON.stringify(args)), "auth")
      requireThat((this.store.get<number>("tool-errors", id) ?? 0) < 2, "conflict", "Repeated error")
      const { data, refs, verified } = await bounded(
        entry.deadline,
        (signal) => entry.call(args, { ...ctx, signal }, grant),
        ctx.signal,
      )
      const content = redact(JSON.stringify(data))
      const observation = excerpt(content, 12_000)
      let spill: string | undefined
      if (content.length > observation.length) {
        spill = key(ctx.run.session, id, content)
        const live = ctx.runtime.inbox.current(ctx.fence)
        requireThat(live && !ctx.signal.aborted, "cancelled")
        const until = Number(live.payload?.readingUntil ?? this.store.clock.now() + hour)
        this.store.put(
          "spill",
          spill,
          {
            content,
            refs,
            offset: observation.length,
            request: ctx.run.id,
            session: ctx.run.session,
            onlyRevision: live.payload?.privateReading ? live.revision : undefined,
          },
          { group: ctx.run.session, due: until },
        )
      }
      state = data == null || (Array.isArray(data) && !data.length) ? "empty" : "success"
      this.store.remove("tool-errors", id)
      return { state, observation, refs, spill, ...(verified ? { verified } : {}) }
    } catch (err) {
      state = failure(err)
      this.store.put("tool-errors", id, (this.store.get<number>("tool-errors", id) ?? 0) + 1, {
        due: this.store.clock.now() + day,
      })
      return { state, observation: state, refs: [] }
    } finally {
      this.store.metric(ctx.run.id, "tool", {
        tool: this.entries.has(name) ? name : "unknown",
        elapsed: performance.now() - start,
        state,
        version: this.entries.get(name)?.version ?? 0,
      })
    }
  }
  spill(ref: string, session: string, offset: number, request?: string, revision?: number) {
    const row = this.store
      .rows<{ content: string; refs: string[]; request: string; onlyRevision?: number }>("spill", {
        group: session,
      })
      .find((r) => r.id === ref)
    requireThat(
      row && (row.due ?? 0) > this.store.clock.now() && Number.isSafeInteger(offset) && offset >= 0,
      "auth",
    )
    requireThat(
      !row.data.onlyRevision || (row.data.request === request && row.data.onlyRevision === revision),
      "auth",
    )
    return { text: excerpt(row.data.content.slice(offset), 12_000), refs: row.data.refs }
  }
  reliability(name: string) {
    const attempts = this.store
      .rows<{ name: string; tool: string; state: string }>("metric")
      .filter(
        (x) =>
          x.updated >= this.store.clock.now() - 7 * day && x.data.name === "tool" && x.data.tool === name,
      )
    const n = attempts.length,
      success = attempts.filter((x) => ["success", "empty"].includes(x.data.state)).length
    return { attempts: n, rate: n ? success / n : null, investigate: n >= 20 && success / n < 0.9 }
  }
}
