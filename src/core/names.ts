// The assistant's and the owner's display names. Every prompt, transcript label
// and wake phrase reads them from here, so nothing else hard-codes a persona.
// loadPersona sets them from the profile; ATTACHE_ASSISTANT_NAME and
// ATTACHE_OWNER_NAME override the defaults when no profile has been loaded.

export const defaultAssistantName = "Attaché"
export const defaultOwnerName = "Owner"

let names: { assistant?: string; owner?: string } = {}

export function setNames(next: { assistant?: string; owner?: string }) {
  names = {
    assistant: next.assistant?.trim() || undefined,
    owner: next.owner?.trim() || undefined,
  }
}

export function assistantName() {
  return names.assistant ?? (process.env.ATTACHE_ASSISTANT_NAME?.trim() || defaultAssistantName)
}

export function ownerName() {
  return names.owner ?? (process.env.ATTACHE_OWNER_NAME?.trim() || defaultOwnerName)
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")

// A regular-expression source that matches the name with or without accents:
// "Attaché" matches "attache" and "attaché".
export function namePattern(name: string) {
  return [...name.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()]
    .map((c) => {
      const accented = [...new Set([c, ...accents(c)])]
      return accented.length > 1 ? "[" + accented.map(escape).join("") + "]" : escape(c)
    })
    .join("")
}

function accents(c: string) {
  const table: Record<string, string> = {
    a: "àáâäãå",
    e: "èéêë",
    i: "ìíîï",
    o: "òóôöõ",
    u: "ùúûü",
    n: "ñ",
    c: "ç",
  }
  return [...(table[c] ?? "")]
}

// An optional leading "hey <assistant>," addressed to the assistant, for
// stripping a wake phrase off the front of a request. Case-insensitive.
export function wakePrefix() {
  return new RegExp("^(?:(?:hey )?" + namePattern(assistantName()) + ",? )?", "i")
}
