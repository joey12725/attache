import type { BriefItem } from "../../spec/contracts.ts"
import type { Pose } from "./stage.ts"
import { assistantName } from "../core/names.ts"
import { html } from "../core/util.ts"

const symbols = {
  sun: '<circle cx="33" cy="32" r="14" fill="#ffd793"/><path d="M33 3v7m0 44v7M4 32h7m44 0h7M13 12l5 5m30 30 5 5M53 12l-5 5M18 47l-5 5"/>',
  rain: '<path d="M16 39C1 39 2 19 16 19c3-16 30-18 34 1 16 0 17 19 2 19z" fill="#b5a9ff"/><path d="m20 46-4 8m18-8-5 12m19-12-4 8" stroke="#70f3ff"/>',
  time: '<circle cx="32" cy="35" r="22"/><path d="M32 20v15l10 7M7 13l9-6m41 6-9-6M15 53l-4 5m38-5 4 5"/>',
  book: '<path d="M5 13q13-5 27 5 14-10 27-5v39q-14-5-27 4-13-9-27-4zM32 18v38m-20-33q7-2 13 2m-13 8q7-2 13 2m14-10q6-4 13-2m-13 12q6-4 13-2"/>',
  heart:
    '<path d="M32 56S4 40 4 22C4 7 22 1 32 17 42 1 60 7 60 22c0 18-28 34-28 34Z" fill="#e778b4"/><path d="M13 23q0-6 6-7" stroke="white"/>',
  music:
    '<path d="M23 46V14l32-7v34M23 23l32-7"/><g fill="currentColor"><ellipse cx="15" cy="49" rx="8" ry="6"/><ellipse cx="47" cy="43" rx="8" ry="6"/></g>',
  mail: '<rect x="5" y="13" width="54" height="39" rx="6"/><path d="M7 17l21 16q4 3 8 0l21-16M7 48l15-15m35 15L42 33"/>',
  news: '<path d="M13 53h36q8 0 8-8V18H47M7 43V9h40v36q0 8 5 8M13 53q-6 0-6-9"/><path d="M16 20h21M16 29h12v13H16zm19 0h4m-4 7h4m-4 6h4"/>',
  gift: '<path d="M10 30v25h44V30M5 20h54v11H5zM32 55V20c4-20 26-17 19-5q-3 5-19 5C28 0 6 3 13 15q3 5 19 5Z"/>',
  date: '<rect x="7" y="12" width="50" height="44" rx="8"/><path d="M7 25h50M20 6v12M44 6v12M21 39l7 7 13-13"/>',
  task: '<path d="M21 11H10v47h44V11H43M21 6h22v11H21zM19 35l9 9 17-17"/>',
  service:
    '<rect x="6" y="8" width="52" height="19" rx="6"/><rect x="6" y="37" width="52" height="19" rx="6"/><path d="M16 17h1m-1 29h1m19-29h10M36 46h10"/>',
  star: '<path d="M28 6c4 16 8 21 25 26-17 4-21 9-25 26C24 41 20 36 4 32 20 27 24 22 28 6ZM52 5v14m-7-7h14M53 48v9m-5-5h10"/>',
  flag: '<path d="M12 58V10q10-5 20 0t21 0v29q-10 5-21 0t-20 0"/>',
}
const icons: Record<BriefItem["section"], keyof typeof symbols> = {
  headline: "star",
  today: "date",
  "loose-ends": "task",
  news: "news",
  events: "date",
  "reach-out": "heart",
  made: "gift",
  odds: "star",
  skipped: "flag",
  jobs: "service",
}
const props: Partial<Record<Pose, keyof typeof symbols>> = {
  sunny_shades: "sun",
  umbrella: "rain",
  alarm_clock: "time",
  tapping_watch: "time",
  headphones_vibe: "music",
  book_stack: "book",
  envelope_mail: "mail",
  phone_reading: "mail",
  warning_sign: "flag",
  reassuring: "heart",
}
export function topic(section: BriefItem["section"], pose: Pose) {
  return (
    '<svg aria-hidden="true" viewBox="0 0 64 64" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" fill="none">' +
    symbols[props[pose] ?? icons[section]] +
    "</svg>"
  )
}

export const star =
  '<svg viewBox="0 0 42 46" fill="currentColor" aria-hidden="true"><path d="M21 0Q23 19 42 23 23 26 21 46 18 26 0 23 18 19 21 0"/></svg>'
export function signature() {
  return `<div class="signature" aria-label="Morning with ${html(assistantName())}">
  <div class="brand" aria-hidden="true"><span>Morning <i>with</i></span><b>${html(assistantName())}</b>
  <svg class="flourish" viewBox="0 0 510 84" fill="none" aria-hidden="true">
    <path d="M36 60Q111 18 270 26 350 28 428 19" stroke="#241345" stroke-width="21" stroke-linecap="round"/>
    <path d="M29 58Q112 17 267 23 349 25 428 16Q326 39 251 38 112 33 29 66Z" fill="#ff87d1"/>
    <path d="M85 70Q161 43 295 48" stroke="#8ef8ff" stroke-width="7" stroke-linecap="round"/>
  </svg><div class="star s1">${star}</div><div class="star s2">${star}</div><div class="star s3">${star}</div></div></div>`
}
export function meter(count: number, here: number) {
  const size = Math.min(22, count)
  const current = Math.round(((here - 1) * (size - 1)) / Math.max(1, count - 1))
  return (
    '<div class="scale" aria-hidden="true">' +
    Array.from(
      { length: size },
      (_, k) => '<i class="' + (k === current ? "here" : k < current ? "done" : "") + '"></i>',
    ).join("") +
    "</div>"
  )
}
