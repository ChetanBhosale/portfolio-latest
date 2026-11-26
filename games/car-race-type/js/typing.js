// Monkeytype style text box: correct letters light up, a wrong key flags the letter and must be fixed.
export class Typer {
  constructor({ root, wordsEl, inputEl, onCorrect, onWrong, onDone }) {
    Object.assign(this, { root, wordsEl, inputEl, onCorrect, onWrong, onDone })
    this.enabled = false
    this.stalledUntil = 0
    inputEl.addEventListener("input", () => {
      const v = inputEl.value
      inputEl.value = ""
      for (const ch of v) this.key(ch)
    })
    inputEl.addEventListener("keydown", (e) => {
      if (e.key === "Tab" || e.key === "Enter") e.preventDefault()
    })
    root.addEventListener("pointerdown", () => this.focus())
  }

  load(text) {
    this.text = text
    this.i = 0
    this.errors = 0
    this.correct = 0
    this.stalledUntil = 0
    this.inner = document.createElement("div")
    this.inner.className = "inner"
    this.chars = []
    const words = text.split(" ")
    words.forEach((w, wi) => {
      const span = document.createElement("span")
      span.className = "word"
      const letters = wi < words.length - 1 ? w + " " : w
      for (const ch of letters) {
        const c = document.createElement("span")
        c.className = "ch"
        c.textContent = ch
        span.appendChild(c)
        this.chars.push(c)
      }
      this.inner.appendChild(span)
    })
    this.wordsEl.replaceChildren(this.inner)
    this.chars[0]?.classList.add("cur")
    this.inner.style.transform = "translateY(0)"
  }

  focus() {
    this.inputEl.focus({ preventScroll: true })
  }

  enable(on) {
    this.enabled = on
    if (on) this.focus()
  }

  stall(ms) {
    this.stalledUntil = performance.now() + ms
    this.root.classList.remove("stalled")
    void this.root.offsetWidth
    this.root.classList.add("stalled")
  }

  get stalled() {
    return performance.now() < this.stalledUntil
  }

  key(ch) {
    if (!this.enabled || this.i >= this.text.length || this.stalled) return
    const cur = this.chars[this.i]
    this.root.classList.add("typing")
    clearTimeout(this.typingTimer)
    this.typingTimer = setTimeout(() => this.root.classList.remove("typing"), 600)
    if (ch === this.text[this.i]) {
      cur.classList.remove("cur", "bad")
      cur.classList.add("ok")
      this.i++
      this.correct++
      this.chars[this.i]?.classList.add("cur")
      this.scroll()
      this.onCorrect?.(this.i)
      if (this.i === this.text.length) {
        this.enabled = false
        this.onDone?.()
      }
    } else {
      this.errors++
      cur.classList.add("bad")
      this.onWrong?.(this.i)
    }
  }

  scroll() {
    const cur = this.chars[this.i]
    if (!cur) return
    const lh = parseFloat(getComputedStyle(this.wordsEl).lineHeight) || 40
    const top = cur.offsetTop
    const shift = Math.max(0, top - lh)
    this.inner.style.transform = `translateY(${-shift}px)`
  }

  get accuracy() {
    const total = this.correct + this.errors
    return total ? (this.correct / total) * 100 : 100
  }
}
