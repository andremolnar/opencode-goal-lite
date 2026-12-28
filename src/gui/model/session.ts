import type { Inspection, Scope, Screen } from "./contract"

export class PanelSession {
  readonly scope: Scope
  readonly read: () => Promise<Inspection>
  readonly redraw: () => void
  private attempt = 0
  private closed = false
  data: Inspection | undefined
  loading = false
  screen: Screen = { tab: "Criteria" }
  error = ""

  constructor(scope: Scope, read: () => Promise<Inspection>, redraw: () => void) {
    this.scope = scope
    this.read = read
    this.redraw = redraw
  }

  matches(scope: Scope) {
    return !this.closed && this.scope.server === scope.server &&
      this.scope.sessionID === scope.sessionID && this.scope.directory === scope.directory
  }

  async refresh() {
    if (this.closed) return
    const attempt = ++this.attempt
    this.loading = true
    this.redraw()
    const data = await this.read()
    if (this.closed || attempt !== this.attempt) return
    this.data = data.sessionID === this.scope.sessionID ? data : { state: "unavailable", sessionID: this.scope.sessionID }
    if (this.data.state !== "goal") this.screen = { tab: "Criteria" }
    this.loading = false
    this.error = ""
    this.redraw()
  }

  disconnect() {
    this.attempt++
    this.loading = false
    this.screen = { tab: "Criteria" }
    this.data = { state: "unavailable", sessionID: this.scope.sessionID }
    this.redraw()
  }

  close() {
    this.closed = true
    this.data = undefined
  }
}
