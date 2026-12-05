import AppKit
let app = NSApplication.shared
app.setActivationPolicy(.regular)
let frame = NSRect(x: 120, y: 120, width: 420, height: 300)
func show(_ title: String, _ color: NSColor) -> NSWindow {
    let window = NSWindow(contentRect: frame, styleMask: [.titled], backing: .buffered, defer: false)
    window.title = title
    window.backgroundColor = color
    window.orderFrontRegardless()
    return window
}
let target = show("Recordly isolation red", .red)
let cover = show("Recordly isolation green", .green)
cover.level = .screenSaver
cover.orderFrontRegardless()
app.run()
