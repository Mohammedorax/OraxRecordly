import AppKit
import AVFoundation

let application = NSApplication.shared
application.setActivationPolicy(.regular)
guard let screen = NSScreen.main else { exit(2) }
let window = NSWindow(contentRect: screen.frame, styleMask: .borderless, backing: .buffered, defer: false)
window.level = .screenSaver
let player = AVPlayer(url: URL(fileURLWithPath: CommandLine.arguments[1]))
let layer = AVPlayerLayer(player: player)
layer.videoGravity = .resizeAspect
layer.frame = window.contentView!.bounds
window.contentView!.wantsLayer = true
window.contentView!.layer!.addSublayer(layer)
window.makeKeyAndOrderFront(nil)
application.activate(ignoringOtherApps: true)
let token = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: player.currentItem, queue: .main) { _ in application.terminate(nil) }
player.play()
application.run()
