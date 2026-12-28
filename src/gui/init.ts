import plugin from "@opencode/plugin"
import { load } from "./load"
import type { Scope, Screen } from "./model/contract"
import { currentScreen, projectPath } from "./model/progress"
import { PanelSession } from "./model/session"
import { panel } from "./panel"

export default plugin.defineWindow(ctx => {
  const layout = ctx.GetService("Layout")
  const sessions = ctx.GetService("Sessions")
  const server = ctx.GetService("Server")
  const workspace = ctx.GetService("Workspace")
  const i18n = ctx.GetService("I18n")
  const changed = ctx.CreateSignal()
  let active: PanelSession | undefined

  function routed(): Scope | undefined {
    const session = sessions.Routed()
    if (!session) return
    return { server: session.serverId, directory: session.directory, sessionID: session.id }
  }

  function current(page: PanelSession) {
    const scope = routed()
    return active === page && scope && page.matches(scope)
  }

  function close() {
    active?.close()
    active = undefined
  }

  function open(props: PanelProps) {
    const scope = routed()
    if (!scope || props.directory !== scope.directory || props.sessionId !== scope.sessionID) return
    if (active?.matches(scope)) return active
    close()
    const page = new PanelSession(scope, () => load(server, scope), () => {
      if (page.data?.state === "goal") page.screen = currentScreen(page.data.goal, page.screen)
      changed.Fire()
    })
    active = page
    task.defer(() => page.refresh())
    return page
  }

  function refresh(page: PanelSession) {
    if (current(page)) task.spawn(() => page.refresh())
  }

  function navigate(page: PanelSession, screen: Screen, focus?: string) {
    if (!current(page)) return
    if (page.data?.state !== "goal") return
    page.screen = currentScreen(page.data.goal, screen)
    page.error = ""
    changed.Fire()
    if (focus) task.defer(() => {
      if (current(page) && page.screen === screen) layout.Focus(focus)
    })
  }

  async function openFile(page: PanelSession, path: string) {
    const screen = page.screen
    if (!current(page) || !("file" in screen) || screen.file !== path || !projectPath(path)) return
    const stat = await workspace.StatAsync(path).catch(() => null)
    if (!current(page) || page.screen !== screen) return
    if (stat?.exists && !stat.isDir) {
      workspace.OpenFile(page.scope.sessionID, path)
      return
    }
    page.error = "This file is missing or inaccessible in the current workspace."
    changed.Fire()
  }

  const button = ctx.AddTitlebarItem({
    id: "show", alwaysInTitlebar: true,
    show: () => sessions.Routed() ? { label: "Goal", title: "Open Goal Lite", icon: "checklist" } : null,
    run: () => layout.OpenPanel("goal"),
  })
  ctx.AddCommand({ id: "open", title: "Goal Lite: Open panel", run: () => layout.OpenPanel("goal") })
  sessions.RoutedChanged.Connect(() => {
    if (active && !current(active)) close()
    button.Refresh()
    changed.Fire()
  })
  server.OnEvent<{ sessionID: string }>("rpc.goal-lite.changed").Connect(event => {
    const page = active
    if (page && event.serverId === page.scope.server && (!event.directory || event.directory === page.scope.directory) &&
      event.data?.sessionID === page.scope.sessionID) refresh(page)
  })
  server.Connected.Connect(connected => {
    if (connected && active) refresh(active)
    else if (!connected) active?.disconnect()
  })
  ctx.Disposing.Connect(close)
  ctx.AddPanel({
    id: "goal", title: "Goal Lite", icon: "checklist", width: 424,
    description: "Inspect criteria, evidence and review history",
    mobile: { title: "Goal Lite", kind: "tab", icon: "checklist", order: 60 },
    onFocus: props => {
      const previous = active
      const page = open(props)
      if (page && page === previous && !page.loading) refresh(page)
    },
    onClose: props => {
      if (props.sessionId === active?.scope.sessionID && props.directory === active.scope.directory) close()
    },
    render(view, props) {
      if (!props.active && props.placement !== "mobile") return null
      const page = open(props)
      if (!page) return null
      const version = [JSON.stringify(page.scope), props.width, props.height, view.dark, changed.Version()].join(":")
      return view.Memo("goal", version, () => panel(page, view, props, {
        date: at => i18n.Date(at, "monthDayYearTime"),
        refresh: () => refresh(page),
        navigate: (screen, focus) => navigate(page, screen, focus),
        openFile: path => { task.spawn(() => openFile(page, path)) },
      }))
    },
  })
})
