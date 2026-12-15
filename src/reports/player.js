;(() => {
  const panels = Array.from(document.querySelectorAll("article")),
    audio = document.querySelector("audio")
  const { times, track } = JSON.parse(document.querySelector("#cues").textContent)
  const prev = document.querySelector("#back"),
    next = document.querySelector("#forward"),
    cast = document.querySelector(".cast")
  const images = new Map(
    Array.from(cast.querySelectorAll("img"), (img) => [img.dataset.actor + "/" + img.dataset.face, img]),
  )
  const source = document.getElementById("source")
  const stage = document.querySelector(".stage")
  const warmed = new Set()
  function warm(actor) {
    if (!actor || warmed.has(actor)) return
    warmed.add(actor)
    for (const expression of ["a", "t", "b", "tb"]) {
      const img = images.get(actor + "/" + expression)
      if (!img) continue
      img.loading = "eager"
      img.decode?.().catch(() => {})
    }
  }
  const reduce = matchMedia("(prefers-reduced-motion: reduce)")
  let active = 0,
    face = cast.querySelector("img:not([hidden])"),
    timer = 0
  function fit(panel) {
    const paragraph = panel.querySelector("p"),
      box = panel.querySelector(".text")
    paragraph.style.removeProperty("font-size")
    if (innerWidth <= 800 && !document.body.classList.contains("still")) return
    const fitBelow =
      box.getBoundingClientRect().bottom - parseFloat(getComputedStyle(box).paddingBottom) + 0.2
    const lower = panel.querySelector("footer")
    let size = parseFloat(getComputedStyle(paragraph).fontSize)
    const min = panel.clientWidth * 0.015
    while (size > min && lower.getBoundingClientRect().bottom > fitBelow) {
      size = Math.max(min, size - 1)
      paragraph.style.fontSize = size + "px"
    }
  }
  function pose(id, index, y = 0) {
    const img = images.get(id + "/" + ["a", "t", "b", "tb"][index]) ?? images.get(id + "/a")
    // Retain the visible pose until a manually skipped-to story is ready.
    if (img && !img.complete) {
      img.onload = draw
      img.loading = "eager"
    }
    if (img && img !== face && img.complete && img.naturalWidth) {
      face.hidden = true
      img.hidden = false
      face = img
    }
    const shift = y ? "translateY(" + ((100 * y) / 1326).toFixed(3) + "%)" : "none"
    if (cast.style.transform !== shift) cast.style.transform = shift
  }
  function draw() {
    clearTimeout(timer)
    if (document.body.classList.contains("still")) return
    const playing = audio && !audio.paused && !audio.ended
    const time = audio?.currentTime ?? 0,
      frame = track ? Math.floor(time * track.rate) : 0
    const animate = !!(track && playing && !reduce.matches)
    const opening = animate && time < track.intro
    document.body.classList.toggle("intro", opening)
    const id = opening
      ? "wave_hello"
      : animate && time >= track.signoff
        ? "sign_off_wink"
        : panels[active].dataset.pose
    const idle = performance.now() % 4900
    const rest = !reduce.matches && !playing && idle >= 4760 ? 2 : 0
    warm(id)
    pose(id, animate ? Number(track.faces[frame] ?? 0) : rest, animate ? track.offsets[frame] : 0)
    if (document.hidden || reduce.matches) return
    // A paused reader wakes only to blink. During playback follow the media
    // clock, avoiding layout reads and drift on high refresh rate displays.
    if (!playing) timer = setTimeout(draw, Math.ceil((rest ? 4900 : 4760) - idle))
    else if (track && !audio.seeking) {
      const nextFrame = (((frame + 1) / track.rate - time) * 1000) / Math.max(0.1, audio.playbackRate)
      timer = setTimeout(sync, Math.max(12, Math.ceil(nextFrame)))
    }
  }
  function show(n, seek = true) {
    if (n < 0 || n >= panels.length) return
    panels[active].hidden = true
    active = n
    panels[n].hidden = false
    if (!document.body.classList.contains("still")) {
      warm(panels[n].dataset.pose)
      warm(panels[n + 1]?.dataset.pose ?? (track ? "sign_off_wink" : undefined))
    }
    fit(panels[n])
    prev.disabled = n === 0
    next.disabled = n === panels.length - 1
    if (seek && audio && times[n]) audio.currentTime = times[n].start
    draw()
  }
  function sync() {
    if (audio && !audio.seeking) {
      const n = times.findLastIndex((t) => t.start <= audio.currentTime + 0.001)
      if (n >= 0 && n !== active) {
        show(n, false)
        return
      }
    }
    draw()
  }
  prev.onclick = () => show(active - 1)
  next.onclick = () => show(active + 1)
  document.querySelector("#all").onclick = () => {
    audio?.pause()
    document.getElementById("notes").scrollIntoView()
  }
  for (const link of document.querySelectorAll('.jump a[href^="#note-"]'))
    link.addEventListener("click", () => audio?.pause())
  // One deliberate horizontal gesture changes exactly one page. Leave
  // vertical reading, browser edge navigation and pinch-to-zoom alone.
  let swipe
  stage.addEventListener(
    "touchstart",
    (e) => {
      const p = e.touches[0]
      swipe =
        e.touches.length === 1 &&
        p.clientX > 24 &&
        p.clientX < innerWidth - 24 &&
        !e.target.closest("a,button")
          ? { x: p.clientX, y: p.clientY, index: active }
          : undefined
    },
    { passive: true },
  )
  stage.addEventListener("touchcancel", () => {
    swipe = undefined
  })
  stage.addEventListener(
    "touchend",
    (e) => {
      const start = swipe
      swipe = undefined
      if (!start || active !== start.index || e.touches.length || e.changedTouches.length !== 1) return
      const p = e.changedTouches[0],
        dx = p.clientX - start.x
      if (Math.abs(dx) >= 54 && Math.abs(dx) > Math.abs(p.clientY - start.y) * 1.8)
        (dx < 0 ? next : prev).click()
    },
    { passive: true },
  )
  if (source) {
    const samples = JSON.parse(document.getElementById("samples").textContent)
    const frames = new Map()
    let trigger
    for (const link of document.querySelectorAll("#notes a")) {
      const key = link.dataset.sample
      if (!Object.hasOwn(samples, key)) continue
      link.onclick = (e) => {
        e.preventDefault()
        audio?.pause()
        trigger = link
        let frame = frames.get(key)
        if (!frame) {
          frame = document.createElement("iframe")
          frame.title = "Sample source"
          frame.setAttribute("sandbox", "allow-scripts allow-modals")
          frame.srcdoc = samples[key]
          source.append(frame)
          frames.set(key, frame)
        }
        for (const child of frames.values()) child.hidden = child !== frame
        source.showModal()
      }
    }
    source.querySelector("button").onclick = () => source.close()
    source.onclose = () => {
      trigger?.focus({ preventScroll: true })
    }
  }
  document.addEventListener("keydown", (e) => {
    if (source?.open) return
    if (e.target === audio || e.altKey || e.metaKey || e.ctrlKey || e.defaultPrevented) return
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault()
      ;(e.key === "ArrowRight" ? next : prev).click()
    }
    if (e.code === "Space" && audio && e.target === document.body) {
      e.preventDefault()
      if (audio.paused) audio.play().catch(() => {})
      else audio.pause()
    }
  })
  for (const button of document.querySelectorAll("[data-n]"))
    button.onclick = () => {
      show(panels.findIndex((p) => p.dataset.item === button.dataset.n))
      scrollTo(0, 0)
      panels[active].focus({ preventScroll: true })
    }
  const refit = () => {
    fit(panels[active])
    draw()
  }
  if (audio)
    for (const name of ["playing", "timeupdate", "seeked", "pause", "ended", "ratechange"])
      audio.addEventListener(name, sync)
  document.addEventListener("visibilitychange", sync)
  reduce.addEventListener("change", draw)
  window.addEventListener("resize", refit)
  document.fonts.ready.then(refit)
  show(0, false)
})()
