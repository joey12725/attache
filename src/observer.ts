// Off-host entrypoint. No model, profile, integration or message store.
import { readPrivate } from "./core/files.ts"
import { join, resolve } from "node:path"
import { Store } from "./core/store.ts"
import { failure, requireThat } from "./core/util.ts"
import { fileSecrets } from "./adapters/http.ts"
import { Sentinel } from "./ops/sentinel.ts"
import { alertRoute, checkObserverCredentials, observer, observerConfig } from "./ops/observer.ts"

process.umask(0o077)
async function main() {
  const configPath = process.env.ATTACHE_OBSERVER_FILE
  requireThat(configPath, "missing-capability")
  const config = observerConfig.parse(readPrivate(resolve(configPath)))
  const mode = process.argv[2] ?? "--serve"
  requireThat(["--validate", "--serve"].includes(mode) && process.argv.length <= 3, "bad-input")
  if (mode === "--validate") {
    console.log("Observer configuration validated offline. No keys read or signals sent.")
    return
  }
  const secrets = fileSecrets(config.tokens)
  await checkObserverCredentials(secrets, [
    ...config.guards,
    ...(config.alert ? ["alert"] : []),
    ...(config.maintenance ? ["maintenance"] : []),
  ])
  const store = new Store(
    join(resolve(process.env.ATTACHE_OBSERVER_HOME ?? ".state/observer"), "sentinel.sqlite"),
  )
  const sentinel = new Sentinel(store, config.guards)
  const server = observer(sentinel, secrets)
  const pager = config.alert ? alertRoute(config.alert, secrets) : undefined
  const maintenance = config.maintenance ? alertRoute(config.maintenance, secrets, "maintenance") : undefined
  let pending: Promise<void> | undefined,
    stopping = false
  const evaluate = () => {
    if (stopping || pending) return
    pending = (async () => {
      const status = pager ? await sentinel.deliver(undefined, pager) : sentinel.status()
      if (maintenance) await sentinel.maintain(maintenance)
      store.put("sentinel", "last-check", {
        at: store.clock.now(),
        ...status,
        pager: !!pager,
        maintenance: !!maintenance,
      })
    })()
      .catch(() => {
        process.stderr.write("Unable to evaluate heartbeat state.\n")
      })
      .finally(() => {
        pending = undefined
      })
  }
  evaluate()
  const timer = setInterval(evaluate, 15000)
  const close = async () => {
    if (stopping) return
    stopping = true
    clearInterval(timer)
    await new Promise<void>((r) => server.close(() => r()))
    await pending
    store.close()
  }
  process.once("SIGINT", () => void close())
  process.once("SIGTERM", () => void close())
  server.listen(config.port, "127.0.0.1", () =>
    process.stderr.write(
      "Local observer listening. " +
        (pager ? "Independent delivery configured." : "Observation only. Urgent delivery is unbound.") +
        "\n",
    ),
  )
}
main().catch((e) => {
  process.stderr.write(
    "Observer startup failed (" +
      failure(e, "bad-input") +
      "). Check ATTACHE_OBSERVER_FILE and token files.\n",
  )
  process.exitCode = 1
})
