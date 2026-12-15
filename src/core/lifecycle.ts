import type { Server } from "node:http"
import { bounded, requireThat } from "./util.ts"
import type { Runtime } from "./runtime.ts"

export async function lifecycle(options: {
  server?: Server
  port: number
  runtime: Runtime
  poll: (boot?: boolean) => Promise<void>
  stop?: () => void
  close: () => void
  renew?: () => void
  start?: () => Promise<void>
  reload?: (signal: AbortSignal) => Promise<"unchanged" | "activated">
}) {
  let pending: Promise<void> | undefined,
    closing = false
  const { server, port, runtime } = options
  let updating: Promise<void> | undefined,
    queued = false
  const controller = new AbortController()
  const reload = () => {
    if (closing || !options.reload) return
    queued = true
    if (updating) return
    updating = (async () => {
      while (queued && !closing) {
        queued = false
        try {
          const status = await options.reload!(controller.signal)
          process.stderr.write("Operator update " + status + ".\n")
        } catch {
          if (!closing) {
            process.stderr.write("Operator update rejected. Retaining the active version.\n")
            runtime.store.metric("operator", "update-rejected")
          }
        }
      }
    })().finally(() => {
      updating = undefined
    })
  }
  const tick = (boot = false) => {
    if (pending || closing) return
    pending = options
      .poll(boot)
      .catch(() => {
        runtime.store.metric("maintenance", "retry")
      })
      .finally(() => {
        pending = undefined
      })
  }
  let timer: NodeJS.Timeout, lease: NodeJS.Timeout
  const shutdown = async () => {
    if (closing) return
    closing = true
    runtime.open = false
    controller.abort()
    process.off("SIGHUP", reload)
    process.off("SIGTERM", exit)
    process.off("SIGINT", exit)
    clearInterval(timer)
    clearInterval(lease)
    options.stop?.()
    const closed = new Promise<void>((r) => {
      if (server?.listening) server.close(() => r())
      else r()
    })
    server?.closeIdleConnections()
    const drained = await bounded(20_000, async () => {
      await Promise.all([closed, runtime.drain(), pending, updating])
      return true
    }).catch(() => false)
    if (!drained) {
      server?.closeAllConnections()
      // A pending request may still own a durable lease. Leave its recovery
      // evidence intact and let a process supervisor restart from that state.
      process.stderr.write("Drain deadline reached. Recovery is pending.\n")
      process.exitCode = 2
      return false
    }
    options.close()
    return true
  }
  const exit = () => {
    void shutdown().then((clean) => {
      if (!clean) process.exit(2)
    })
  }
  try {
    options.renew?.()
    if (options.renew)
      lease = setInterval(() => {
        if (closing) return
        try {
          options.renew?.()
        } catch {
          process.stderr.write("Writer lease expired. Closing admissions.\n")
          exit()
        }
      }, 4000)
    if (server) {
      requireThat(Number.isSafeInteger(port) && port > 0 && port < 65536)
      await new Promise<void>((resolve, reject) => {
        const error = (e: Error) => reject(e)
        server.once("error", error)
        server.listen(port, "127.0.0.1", () => {
          server.off("error", error)
          resolve()
        })
      })
    }
    await options.start?.()
    tick(true)
    timer = setInterval(() => tick(), 1000)
    process.once("SIGINT", exit)
    process.once("SIGTERM", exit)
    process.on("SIGHUP", reload)
    return { shutdown, tick, active: () => !closing }
  } catch (e) {
    await shutdown()
    throw e
  }
}
