// WebSocket client for the race server, with a simple clock offset estimate.
export function connect(handlers) {
  const proto = location.protocol === "https:" ? "wss:" : "ws:"
  const ws = new WebSocket(`${proto}//${location.host}/games/ws`)
  const queue = []
  const net = {
    offset: 0, // server time minus local time
    rtt: Infinity,
    open: false,
    send(msg) {
      const s = JSON.stringify(msg)
      if (net.open) ws.send(s)
      else queue.push(s)
    },
    close() {
      net.closedByUs = true
      ws.close()
    },
    serverToLocal(ms) {
      return ms - net.offset
    },
  }
  let pingAt = 0
  const ping = () => {
    pingAt = Date.now()
    net.send({ t: "ping" })
  }
  ws.addEventListener("open", () => {
    net.open = true
    for (const s of queue.splice(0)) ws.send(s)
    ping()
    setTimeout(ping, 400)
    setTimeout(ping, 900)
  })
  ws.addEventListener("message", (e) => {
    let msg
    try {
      msg = JSON.parse(e.data)
    } catch {
      return
    }
    if (msg.t === "pong") {
      const now = Date.now()
      const rtt = now - pingAt
      if (rtt < net.rtt) {
        net.rtt = rtt
        net.offset = msg.now - (pingAt + rtt / 2)
      }
      return
    }
    if (msg.t === "countdown" && net.rtt === Infinity) net.offset = msg.now - Date.now()
    handlers[msg.t]?.(msg)
  })
  ws.addEventListener("close", () => {
    net.open = false
    if (!net.closedByUs) handlers.disconnect?.()
  })
  ws.addEventListener("error", () => handlers.error?.({ msg: "Could not reach the race server." }))
  return net
}
