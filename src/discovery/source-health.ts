import type { Store } from "../core/store.ts"

export type SourceHealth = {
  binding: string
  checked: number
  until: number
  through?: number
  version?: number
  digest?: string
  cursor?: string
  failure?: string
}

// Only a previously declared pull source needs a fresh read receipt. Keeping
// the marker on retirement prevents old rows becoming trusted push inputs.
export function sourceAvailable(store: Store, source: string) {
  const receipt = store.get<SourceHealth>("radar-link", source)
  if (!receipt) return true
  const now = store.clock.now()
  return !receipt.failure && receipt.checked <= now && now < receipt.until
}
