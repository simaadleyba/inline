// Inline for macOS: a small AppKit shell around the local Inline server.
//
// It starts `node server.js` (bundled in Contents/Helpers + Contents/Resources/app,
// or the repo's own server in dev mode), shows it in a WKWebView, and keeps the
// server running while the window is closed so a browser tab keeps working.
//
// Build: bin/build-app.sh (swiftc, no Xcode project).

import Cocoa
import WebKit
import UniformTypeIdentifiers

let kBundleID = "app.inline.Inline"
let kDefaultPort = 8110
let kFallbackPort = 8111
let kExitLocked: Int32 = 3   // server.js: another live Inline holds data/server.lock

// MARK: - Configuration

struct Config {
    enum Mode: String { case packaged, dev }
    let mode: Mode
    let serverDir: URL      // folder containing server.js
    let homeDir: URL        // INLINE_HOME: where settings, data and notes live
    let nodePath: String?   // nil = not found
    var port: Int

    static func load() -> Config {
        let env = ProcessInfo.processInfo.environment
        let defaults = UserDefaults.standard
        let fm = FileManager.default
        let expand = { (p: String) in URL(fileURLWithPath: (p as NSString).expandingTildeInPath) }

        var port = kDefaultPort
        if let p = env["INLINE_PORT"].flatMap(Int.init) { port = p }
        else if defaults.integer(forKey: "Port") > 0 { port = defaults.integer(forKey: "Port") }

        // Dev mode: `defaults write app.inline.Inline ServerDir <repo>` runs that repo's server.
        // Only a dev build (bin/build-app.sh --dev) honors it: a release app installed later
        // must not keep running a repo's server or data. The defaults themselves are left alone.
        if isDevBuild, let dir = defaults.string(forKey: "ServerDir"), !dir.isEmpty {
            let server = expand(dir)
            let home = defaults.string(forKey: "HomeDir").map(expand) ?? server
            return Config(mode: .dev, serverDir: server, homeDir: home, nodePath: findSystemNode(), port: port)
        }

        let res = Bundle.main.resourceURL ?? Bundle.main.bundleURL
        let bundledNode = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/node").path
        var home = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
            .appendingPathComponent("Inline", isDirectory: true)
        // Hidden override, for testing a build against a throwaway data folder.
        if let h = env["INLINE_HOME_OVERRIDE"], !h.isEmpty { home = expand(h) }
        else if isDevBuild, let h = defaults.string(forKey: "HomeDir"), !h.isEmpty { home = expand(h) }
        return Config(mode: .packaged,
                      serverDir: res.appendingPathComponent("app", isDirectory: true),
                      homeDir: home,
                      nodePath: fm.isExecutableFile(atPath: bundledNode) ? bundledNode : nil,
                      port: port)
    }

    var url: URL { URL(string: "http://localhost:\(port)/")! }

    /// Built with `bin/build-app.sh --dev`: marked in Info.plist. Older dev builds carry no
    /// bundled Node, which a release build always has.
    static var isDevBuild: Bool {
        if let flag = Bundle.main.object(forInfoDictionaryKey: "InlineDevBuild") as? Bool { return flag }
        let node = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/node").path
        return !FileManager.default.isExecutableFile(atPath: node)
    }
}

/// Finds a system Node for dev mode. GUI apps get a minimal PATH, so look in the usual places.
func findSystemNode() -> String? {
    let fm = FileManager.default
    let env = ProcessInfo.processInfo.environment
    let home = fm.homeDirectoryForCurrentUser.path
    if let p = env["INLINE_NODE"], fm.isExecutableFile(atPath: p) { return p }
    var candidates = [
        "/opt/homebrew/bin/node", "/usr/local/bin/node",
        "\(home)/.volta/bin/node", "\(home)/.local/bin/node",
        "\(home)/.local/share/mise/shims/node", "\(home)/.asdf/shims/node",
    ]
    // nvm / fnm: newest version first.
    for base in ["\(home)/.nvm/versions/node", "\(home)/.local/share/fnm/node-versions", "\(home)/Library/Application Support/fnm/node-versions"] {
        if let vs = try? fm.contentsOfDirectory(atPath: base) {
            for v in vs.sorted(by: { $0.compare($1, options: .numeric) == .orderedDescending }) {
                candidates.append("\(base)/\(v)/bin/node")
                candidates.append("\(base)/\(v)/installation/bin/node")
            }
        }
    }
    if let found = candidates.first(where: { fm.isExecutableFile(atPath: $0) }) { return found }
    // Last resort: ask a login shell.
    let p = Process()
    p.executableURL = URL(fileURLWithPath: "/bin/zsh")
    p.arguments = ["-ilc", "command -v node"]
    let out = Pipe()
    p.standardOutput = out
    p.standardError = FileHandle.nullDevice
    do { try p.run() } catch { return nil }
    let deadline = Date().addingTimeInterval(5)
    while p.isRunning && Date() < deadline { usleep(50_000) }
    if p.isRunning { p.terminate(); return nil }
    let s = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?
        .split(separator: "\n").last.map { String($0).trimmingCharacters(in: .whitespaces) }
    return s.flatMap { fm.isExecutableFile(atPath: $0) ? $0 : nil }
}

// MARK: - Ping / port helpers

enum PingResult {
    case none                                  // nothing answered
    case inline(home: String?, pid: Int?, version: String?) // an Inline server (home nil = old server without details)
    case other                                 // something else answered
}

func ping(port: Int, timeout: TimeInterval = 1.0) -> PingResult {
    var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/api/ping")!)
    req.timeoutInterval = timeout
    req.cachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    let sem = DispatchSemaphore(value: 0)
    var result = PingResult.none
    let cfg = URLSessionConfiguration.ephemeral
    cfg.timeoutIntervalForRequest = timeout
    cfg.connectionProxyDictionary = [:]
    let session = URLSession(configuration: cfg)
    session.dataTask(with: req) { data, resp, err in
        defer { sem.signal() }
        if err != nil { result = .none; return }
        guard let http = resp as? HTTPURLResponse else { result = .other; return }
        guard http.statusCode == 200, let data = data,
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              obj["ok"] as? Bool == true else { result = .other; return }
        if let app = obj["app"] as? String {
            result = app == "inline" ? .inline(home: obj["home"] as? String, pid: obj["pid"] as? Int, version: obj["version"] as? String) : .other
        } else {
            result = .inline(home: nil, pid: nil, version: nil) // pre-0.2 server: { ok: true }
        }
    }.resume()
    _ = sem.wait(timeout: .now() + timeout + 0.5)
    session.invalidateAndCancel()
    return result
}

/// True when nothing is listening on 127.0.0.1:port (we could bind it).
func portIsFree(_ port: Int) -> Bool {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    if fd < 0 { return false }
    defer { close(fd) }
    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = in_port_t(UInt16(port).bigEndian)
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    let rc = withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    return rc == 0
}

func samePath(_ a: String?, _ b: URL) -> Bool {
    guard let a = a else { return false }
    let norm = { (p: String) in URL(fileURLWithPath: p).resolvingSymlinksInPath().standardizedFileURL.path }
    return norm(a) == norm(b.path)
}

func jsonLiteral(_ v: Any) -> String {
    guard let d = try? JSONSerialization.data(withJSONObject: v, options: [.fragmentsAllowed]),
          let s = String(data: d, encoding: .utf8) else { return "null" }
    return s
}

// MARK: - Starting view

final class StartingView: NSView {
    let label = NSTextField(labelWithString: "Starting Inline…")
    let spinner = NSProgressIndicator()

    override init(frame: NSRect) {
        super.init(frame: frame)
        wantsLayer = true
        layer?.backgroundColor = NSColor(srgbRed: 0.039, green: 0.039, blue: 0.043, alpha: 1).cgColor
        label.textColor = NSColor(srgbRed: 0.725, green: 0.722, blue: 0.694, alpha: 1)
        label.font = .systemFont(ofSize: 14, weight: .medium)
        spinner.style = .spinning
        spinner.controlSize = .small
        spinner.appearance = NSAppearance(named: .darkAqua)
        spinner.startAnimation(nil)
        let row = NSStackView(views: [spinner, label])
        row.orientation = .horizontal
        row.spacing = 10
        let logo = NSImageView(image: NSApp.applicationIconImage ?? NSImage())
        logo.imageScaling = .scaleProportionallyUpOrDown
        logo.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([logo.widthAnchor.constraint(equalToConstant: 84), logo.heightAnchor.constraint(equalToConstant: 84)])
        let stack = NSStackView(views: [logo, row])
        stack.orientation = .vertical
        stack.alignment = .centerX
        stack.spacing = 14
        stack.translatesAutoresizingMaskIntoConstraints = false
        addSubview(stack)
        NSLayoutConstraint.activate([
            stack.centerXAnchor.constraint(equalTo: centerXAnchor),
            stack.centerYAnchor.constraint(equalTo: centerYAnchor),
        ])
    }
    required init?(coder: NSCoder) { fatalError() }

    func showError(_ text: String) {
        spinner.stopAnimation(nil)
        spinner.isHidden = true
        label.stringValue = text
    }
}

// MARK: - App

final class AppDelegate: NSObject, NSApplicationDelegate, NSWindowDelegate,
                         WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler, WKDownloadDelegate {
    var config = Config.load()
    var window: NSWindow!
    var webView: WKWebView!
    var startingView: StartingView!

    var server: Process?            // our node child (nil when reusing another Inline)
    var serverReady = false
    var quitting = false
    var launchedByURL = false       // opened via inline://start: no window
    var previousApp: NSRunningApplication?
    var healthTimer: Timer?
    var logHandle: FileHandle?
    var downloads: [WKDownload: URL] = [:]

    // MARK: lifecycle

    func applicationWillFinishLaunching(_ notification: Notification) {
        previousApp = NSWorkspace.shared.frontmostApplication
        NSAppleEventManager.shared().setEventHandler(
            self, andSelector: #selector(handleGetURL(_:withReply:)),
            forEventClass: AEEventClass(kInternetEventClass), andEventID: AEEventID(kAEGetURL))
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        buildMenu()
        buildWindow()
        if checkTranslocation() { return }
        if !launchedByURL { showWindow() } else { returnFocus() }
        DispatchQueue.global(qos: .userInitiated).async { self.startServer() }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        showWindow()
        return true
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }
    func applicationSupportsSecureRestorableState(_ app: NSApplication) -> Bool { true }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        quitting = true
        healthTimer?.invalidate()
        guard let p = server, p.isRunning else { return .terminateNow }
        p.terminate() // SIGTERM: the server saves and exits
        DispatchQueue.global().async {
            let deadline = Date().addingTimeInterval(2)
            while p.isRunning && Date() < deadline { usleep(50_000) }
            if p.isRunning { kill(p.processIdentifier, SIGKILL) }
            DispatchQueue.main.async { NSApp.reply(toApplicationShouldTerminate: true) }
        }
        return .terminateLater
    }

    @objc func handleGetURL(_ event: NSAppleEventDescriptor, withReply reply: NSAppleEventDescriptor) {
        guard let s = event.paramDescriptor(forKeyword: keyDirectObject)?.stringValue,
              let url = URL(string: s), url.scheme?.lowercased() == "inline" else { return }
        handleInlineURL(url)
    }

    /// inline://start (from the browser's offline page): make sure the server runs,
    /// without opening a window or stealing focus from the browser.
    func handleInlineURL(_ url: URL) {
        if window == nil {
            // Launched by the URL: applicationDidFinishLaunching starts the server.
            launchedByURL = true
            return
        }
        let host = (url.host ?? "").lowercased()
        if host == "open" || host == "show" { showWindow(); return }
        if let front = NSWorkspace.shared.frontmostApplication, front.bundleIdentifier != kBundleID { previousApp = front }
        if !NSApp.isActive || window?.isVisible != true { returnFocus() }
    }

    func returnFocus() {
        guard let prev = previousApp, prev.bundleIdentifier != kBundleID else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
            prev.activate()
        }
    }

    /// Running from the disk image or a quarantined folder: macOS runs a randomized
    /// read-only copy, so settings and updates won't stick. Ask to move it first.
    func checkTranslocation() -> Bool {
        let path = Bundle.main.bundlePath
        guard path.contains("/AppTranslocation/") || path.hasPrefix("/Volumes/") else { return false }
        let a = NSAlert()
        a.messageText = "Move Inline to your Applications folder"
        a.informativeText = "Inline is running from the disk image or Downloads, where macOS won't let it work properly. Quit, drag Inline into Applications, and open it from there."
        a.addButton(withTitle: "Quit")
        a.addButton(withTitle: "Open Anyway")
        NSApp.activate(ignoringOtherApps: true)
        if a.runModal() == .alertFirstButtonReturn {
            NSApp.terminate(nil)
            return true
        }
        return false
    }

    // MARK: server

    func startServer() {
        // 1. Reuse an Inline that already runs with our data folder.
        var port = config.port
        switch ping(port: port, timeout: 2.0) {
        case .inline(let home, let pid, let version):
            if samePath(home, config.homeDir) || (home == nil && config.mode == .dev) {
                // An older (or newer) Inline left running after an update: replace it, so
                // the code that runs is the one that was just installed.
                if config.mode == .packaged, let v = version, v != appVersion {
                    if !replaceRunning(port: port, pid: pid) {
                        return fail("An older Inline (\(v)) is still running and didn't stop. Quit it from Activity Monitor (it shows as “node”) and open Inline again.")
                    }
                    if !portIsFree(port) { port = config.port == kDefaultPort ? kFallbackPort : config.port + 1 }
                    break
                }
                return attach(port: port, owned: false)
            }
            return DispatchQueue.main.async { self.otherInlineRunning(port: port, home: home) }
        case .other:
            port = config.port == kDefaultPort ? kFallbackPort : config.port + 1
        case .none:
            if !portIsFree(port) { port = config.port == kDefaultPort ? kFallbackPort : config.port + 1 }
        }
        if port != config.port {
            switch ping(port: port) {
            case .inline(let home, _, _) where samePath(home, config.homeDir):
                return attach(port: port, owned: false)
            case .none where portIsFree(port):
                break
            default:
                return fail("Ports \(config.port) and \(port) are both in use by other programs. Quit whatever is using them and open Inline again.")
            }
        }

        // 2. Start our own server.
        guard let node = config.nodePath else {
            return fail(config.mode == .dev
                ? "Couldn't find Node.js. Install it (nodejs.org or Homebrew) or set INLINE_NODE."
                : "This copy of Inline is missing its bundled Node.js. Download Inline again.")
        }
        let script = config.serverDir.appendingPathComponent("server.js")
        guard FileManager.default.fileExists(atPath: script.path) else {
            return fail("Couldn't find the Inline server at \(script.path).")
        }
        let fm = FileManager.default
        let dataDir = config.homeDir.appendingPathComponent("data", isDirectory: true)
        try? fm.createDirectory(at: dataDir, withIntermediateDirectories: true)
        let logURL = dataDir.appendingPathComponent("server.log")
        if !fm.fileExists(atPath: logURL.path) { fm.createFile(atPath: logURL.path, contents: nil) }
        logHandle = try? FileHandle(forWritingTo: logURL)
        logHandle?.seekToEndOfFile()
        logHandle?.write("\n--- Inline app \(appVersion) starting \(Date()) (\(config.mode.rawValue), port \(port))\n".data(using: .utf8)!)

        var env = ProcessInfo.processInfo.environment
        let home = fm.homeDirectoryForCurrentUser.path
        let nodeDir = (node as NSString).deletingLastPathComponent
        let extra = [nodeDir, "\(home)/.local/bin", "\(home)/.claude/local", "/opt/homebrew/bin", "/usr/local/bin", "\(home)/.volta/bin", "\(home)/.bun/bin"]
        env["PATH"] = (extra + [env["PATH"] ?? "/usr/bin:/bin:/usr/sbin:/sbin"]).joined(separator: ":")
        env["INLINE_HOME"] = config.homeDir.path
        env["INLINE_MODE"] = config.mode.rawValue
        env["PORT"] = String(port)
        env["INLINE_PARENT_PID"] = String(ProcessInfo.processInfo.processIdentifier)
        env.removeValue(forKey: "INLINE_HOME_OVERRIDE")
        env.removeValue(forKey: "INLINE_PORT")

        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = [script.path]
        p.currentDirectoryURL = config.serverDir
        p.environment = env
        p.standardInput = FileHandle.nullDevice
        p.standardOutput = logHandle ?? FileHandle.nullDevice
        p.standardError = logHandle ?? FileHandle.nullDevice
        p.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async { self?.serverExited(code: proc.terminationStatus) }
        }
        do { try p.run() } catch {
            return fail("Couldn't start the Inline server: \(error.localizedDescription)")
        }
        server = p

        // 3. Wait for it to answer.
        let deadline = Date().addingTimeInterval(30)
        while Date() < deadline {
            if !p.isRunning { return } // serverExited reports it
            if case .inline = ping(port: port, timeout: 0.5) { return attach(port: port, owned: true) }
            usleep(150_000)
        }
        fail("The Inline server didn't start in time. See \(logURL.path).")
    }

    func attach(port: Int, owned: Bool) {
        DispatchQueue.main.async {
            self.config.port = port
            self.serverReady = true
            self.webView.load(URLRequest(url: self.config.url))
            if self.launchedByURL && self.window.isVisible == false { self.returnFocus() }
            if !owned {
                // Someone else owns this server (e.g. `npm start`): if it stops, so do we.
                var misses = 0
                self.healthTimer = Timer.scheduledTimer(withTimeInterval: 2, repeats: true) { _ in
                    DispatchQueue.global().async {
                        let alive: Bool
                        if case .inline = ping(port: port) { alive = true } else { alive = false }
                        DispatchQueue.main.async {
                            misses = alive ? 0 : misses + 1
                            if misses >= 3, !self.quitting { NSApp.terminate(nil) }
                        }
                    }
                }
            }
        }
    }

    func serverExited(code: Int32) {
        if quitting { return }
        if !serverReady && code == kExitLocked {
            // Another Inline already writes to this data folder (it may have been too busy
            // to answer the first ping). Use that one instead of failing.
            DispatchQueue.global(qos: .userInitiated).async { self.attachToLockHolder() }
            return
        }
        if serverReady {
            // Quit from inside the app (or the server stopped): the app goes too.
            NSApp.terminate(nil)
        } else {
            fail("The Inline server stopped while starting (exit code \(code)).\n\n\(logTail())")
        }
    }

    /// Asks a running Inline on our data folder to quit, then waits for it to be gone.
    func replaceRunning(port: Int, pid: Int?) -> Bool {
        var req = URLRequest(url: URL(string: "http://127.0.0.1:\(port)/api/quit")!)
        req.httpMethod = "POST"
        req.timeoutInterval = 3
        let sem = DispatchSemaphore(value: 0)
        URLSession(configuration: .ephemeral).dataTask(with: req) { _, _, _ in sem.signal() }.resume()
        _ = sem.wait(timeout: .now() + 4)
        let gone = { () -> Bool in
            if case .inline = ping(port: port, timeout: 0.5) { return false }
            if let pid = pid, kill(pid_t(pid), 0) == 0 { return false }
            return true
        }
        let deadline = Date().addingTimeInterval(8)
        while Date() < deadline { if gone() { return true }; usleep(200_000) }
        // Still there: SIGTERM saves and exits too.
        if let pid = pid, pid > 0 { kill(pid_t(pid), SIGTERM) }
        let deadline2 = Date().addingTimeInterval(4)
        while Date() < deadline2 { if gone() { return true }; usleep(200_000) }
        return false
    }

    /// Our server exited because data/server.lock belongs to another live Inline: attach to it.
    func attachToLockHolder() {
        let lock = config.homeDir.appendingPathComponent("data/server.lock")
        var port: Int?
        if let d = try? Data(contentsOf: lock),
           let obj = try? JSONSerialization.jsonObject(with: d) as? [String: Any] { port = obj["port"] as? Int }
        guard let p = port, p > 0 else {
            return fail("Another Inline is already using this data folder (\(config.homeDir.path)) but isn't answering. Quit it and open Inline again.")
        }
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline {
            if case .inline(let home, _, _) = ping(port: p, timeout: 2.0), samePath(home, config.homeDir) {
                return attach(port: p, owned: false)
            }
            usleep(500_000)
        }
        fail("Another Inline is already using this data folder (\(config.homeDir.path)) but isn't answering. Quit it and open Inline again.")
    }

    func logTail() -> String {
        let url = config.homeDir.appendingPathComponent("data/server.log")
        guard let s = try? String(contentsOf: url, encoding: .utf8) else { return "" }
        return s.split(separator: "\n", omittingEmptySubsequences: false).suffix(12).joined(separator: "\n")
    }

    func fail(_ message: String) {
        DispatchQueue.main.async {
            self.startingView.showError("Inline couldn't start.")
            self.showWindow()
            let a = NSAlert()
            a.alertStyle = .critical
            a.messageText = "Inline couldn't start"
            a.informativeText = message
            a.addButton(withTitle: "Quit")
            a.runModal()
            NSApp.terminate(nil)
        }
    }

    func otherInlineRunning(port: Int, home: String?) {
        showWindow()
        let a = NSAlert()
        a.messageText = "Another copy of Inline is already running"
        a.informativeText = "It is using port \(port)" + (home.map { " with its data in \($0)" } ?? "") +
            ". Quit that copy first to use this one, or open the one that is running."
        a.addButton(withTitle: "Open It")
        a.addButton(withTitle: "Quit")
        if a.runModal() == .alertFirstButtonReturn { attach(port: port, owned: false) }
        else { NSApp.terminate(nil) }
    }

    var appVersion: String { Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev" }

    // MARK: window

    func buildWindow() {
        let cfg = WKWebViewConfiguration()
        cfg.websiteDataStore = .default()
        let ucc = WKUserContentController()
        ucc.add(self, name: "inline")
        let info: [String: Any] = ["app": "inline", "platform": "mac", "version": appVersion, "mode": config.mode.rawValue]
        ucc.addUserScript(WKUserScript(source: "window.inlineNativeInfo = \(jsonLiteral(info));",
                                       injectionTime: .atDocumentStart, forMainFrameOnly: true))
        cfg.userContentController = ucc
        cfg.preferences.javaScriptCanOpenWindowsAutomatically = true
        cfg.preferences.isElementFullscreenEnabled = true

        webView = WKWebView(frame: .zero, configuration: cfg)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsMagnification = true
        webView.allowsBackForwardNavigationGestures = false
        if #available(macOS 13.3, *) { webView.isInspectable = true }
        webView.setValue(false, forKey: "drawsBackground") // no white flash before the page paints

        let container = NSView()
        container.wantsLayer = true
        container.layer?.backgroundColor = NSColor(srgbRed: 0.039, green: 0.039, blue: 0.043, alpha: 1).cgColor
        startingView = StartingView(frame: .zero)
        for v in [webView!, startingView!] as [NSView] {
            v.translatesAutoresizingMaskIntoConstraints = false
            container.addSubview(v)
            NSLayoutConstraint.activate([
                v.leadingAnchor.constraint(equalTo: container.leadingAnchor),
                v.trailingAnchor.constraint(equalTo: container.trailingAnchor),
                v.topAnchor.constraint(equalTo: container.topAnchor),
                v.bottomAnchor.constraint(equalTo: container.bottomAnchor),
            ])
        }

        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1320, height: 880),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable],
                          backing: .buffered, defer: false)
        window.title = "Inline"
        window.minSize = NSSize(width: 720, height: 480)
        window.contentView = container
        window.isReleasedWhenClosed = false
        window.delegate = self
        window.appearance = NSAppearance(named: .darkAqua)
        window.backgroundColor = NSColor(srgbRed: 0.039, green: 0.039, blue: 0.043, alpha: 1)
        window.tabbingMode = .disallowed
        window.center()
        window.setFrameAutosaveName("InlineMainWindow")
    }

    @objc func showWindow() {
        if window == nil { return }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    // Closing the window keeps the app and server running (a browser tab may use it).
    func windowShouldClose(_ sender: NSWindow) -> Bool {
        sender.orderOut(nil)
        return false
    }

    // MARK: menu

    func buildMenu() {
        let main = NSMenu()

        let appItem = NSMenuItem()
        let appMenu = NSMenu(title: "Inline")
        appMenu.addItem(withTitle: "About Inline", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(item("Settings…", #selector(openSettings), ","))
        appMenu.addItem(.separator())
        let services = NSMenuItem(title: "Services", action: nil, keyEquivalent: "")
        services.submenu = NSMenu(title: "Services")
        NSApp.servicesMenu = services.submenu
        appMenu.addItem(services)
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide Inline", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        let hideOthers = appMenu.addItem(withTitle: "Hide Others", action: #selector(NSApplication.hideOtherApplications(_:)), keyEquivalent: "h")
        hideOthers.keyEquivalentModifierMask = [.command, .option]
        appMenu.addItem(withTitle: "Show All", action: #selector(NSApplication.unhideAllApplications(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Quit Inline", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        main.addItem(appItem)

        // Standard editing via the responder chain. ⌘F / ⌘G / ⌘= / ⌘- / ⌘0 are left to the page.
        let editItem = NSMenuItem()
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redo = edit.addItem(withTitle: "Redo", action: Selector(("redo:")), keyEquivalent: "z")
        redo.keyEquivalentModifierMask = [.command, .shift]
        edit.addItem(.separator())
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        let pms = edit.addItem(withTitle: "Paste and Match Style", action: #selector(NSTextView.pasteAsPlainText(_:)), keyEquivalent: "v")
        pms.keyEquivalentModifierMask = [.command, .option, .shift]
        edit.addItem(withTitle: "Delete", action: #selector(NSText.delete(_:)), keyEquivalent: "")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        main.addItem(editItem)

        let viewItem = NSMenuItem()
        let view = NSMenu(title: "View")
        let browser = item("Open in Browser", #selector(openInBrowser), "b")
        browser.keyEquivalentModifierMask = [.command, .shift]
        view.addItem(browser)
        view.addItem(item("Copy Browser Link", #selector(copyBrowserLink), ""))
        view.addItem(.separator())
        view.addItem(item("Reload Page", #selector(reloadPage), "r"))
        view.addItem(.separator())
        let fs = view.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
        fs.keyEquivalentModifierMask = [.command, .control]
        viewItem.submenu = view
        main.addItem(viewItem)

        let windowItem = NSMenuItem()
        let win = NSMenu(title: "Window")
        win.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        win.addItem(withTitle: "Zoom", action: #selector(NSWindow.performZoom(_:)), keyEquivalent: "")
        win.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        win.addItem(.separator())
        win.addItem(item("Inline", #selector(showWindow), ""))
        win.addItem(.separator())
        win.addItem(withTitle: "Bring All to Front", action: #selector(NSApplication.arrangeInFront(_:)), keyEquivalent: "")
        windowItem.submenu = win
        main.addItem(windowItem)
        NSApp.windowsMenu = win

        NSApp.mainMenu = main
    }

    func item(_ title: String, _ action: Selector, _ key: String) -> NSMenuItem {
        let i = NSMenuItem(title: title, action: action, keyEquivalent: key)
        i.target = self
        return i
    }

    @objc func openSettings() {
        showWindow()
        webView.evaluateJavaScript("window.inlineOpenSettings ? (window.inlineOpenSettings(), true) : false", completionHandler: nil)
    }

    @objc func openInBrowser() { NSWorkspace.shared.open(config.url) }

    @objc func copyBrowserLink() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(config.url.absoluteString, forType: .string)
    }

    @objc func reloadPage() {
        if serverReady { webView.reload() }
    }

    // MARK: native bridge (window.webkit.messageHandlers.inline)

    func userContentController(_ ucc: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, isAppURL(message.frameInfo.request.url),
              let body = message.body as? [String: Any], let cmd = body["cmd"] as? String else { return }
        let id = body["id"] ?? NSNull()
        let reply = { (result: [String: Any]) in
            self.webView.evaluateJavaScript("window.inlineNativeReply && window.inlineNativeReply(\(jsonLiteral(id)), \(jsonLiteral(result)))", completionHandler: nil)
        }
        switch cmd {
        case "pickFolder":
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.canCreateDirectories = true
            panel.allowsMultipleSelection = false
            panel.prompt = "Choose"
            if let msg = body["prompt"] as? String { panel.message = msg }
            if let d = body["defaultPath"] as? String, !d.isEmpty {
                panel.directoryURL = URL(fileURLWithPath: (d as NSString).expandingTildeInPath)
            }
            showWindow()
            panel.beginSheetModal(for: window) { resp in
                if resp == .OK, let url = panel.url { reply(["path": url.path]) }
                else { reply(["cancelled": true]) }
            }
        case "openInBrowser":
            var url = config.url
            if let s = body["url"] as? String, let u = URL(string: s), isAppURL(u) { url = u }
            NSWorkspace.shared.open(url)
            reply(["ok": true])
        case "copyBrowserLink":
            copyBrowserLink()
            reply(["ok": true])
        default:
            reply(["error": "unknown_command"])
        }
    }

    // MARK: navigation

    func isAppURL(_ url: URL?) -> Bool {
        guard let url = url, url.scheme == "http", let host = url.host?.lowercased() else { return false }
        return (host == "localhost" || host == "127.0.0.1") && url.port == config.port
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url else { return decisionHandler(.cancel) }
        let scheme = url.scheme?.lowercased() ?? ""
        if scheme == "inline" {
            if url.host?.lowercased() == "open" { showWindow() }
            return decisionHandler(.cancel) // the server is already running
        }
        if action.shouldPerformDownload { return decisionHandler(.download) }
        if isAppURL(url) {
            // target=_blank to our own pages still opens in the app window.
            if action.targetFrame == nil { webView.load(action.request); return decisionHandler(.cancel) }
            return decisionHandler(.allow)
        }
        if ["about", "blob", "data"].contains(scheme) && action.targetFrame != nil {
            return decisionHandler(.allow)
        }
        // Everything else (papers, DOIs, zotero://, mailto:) goes to the default app.
        NSWorkspace.shared.open(url)
        decisionHandler(.cancel)
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        decisionHandler(response.canShowMIMEType ? .allow : .download)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if serverReady && !startingView.isHidden {
            startingView.isHidden = true
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        retryLoadIfNeeded(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        retryLoadIfNeeded(error)
    }

    func retryLoadIfNeeded(_ error: Error) {
        let e = error as NSError
        if e.domain == NSURLErrorDomain && e.code == NSURLErrorCancelled { return }
        if e.domain == "WebKitErrorDomain" && e.code == 102 { return } // frame load interrupted (download)
        guard serverReady, !quitting else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 1) { self.webView.load(URLRequest(url: self.config.url)) }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        if serverReady { webView.reload() }
    }

    // MARK: downloads

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String,
                  completionHandler: @escaping (URL?) -> Void) {
        let dir = FileManager.default.urls(for: .downloadsDirectory, in: .userDomainMask).first!
        let base = (suggestedFilename as NSString).deletingPathExtension
        let ext = (suggestedFilename as NSString).pathExtension
        var dest = dir.appendingPathComponent(suggestedFilename)
        var n = 2
        while FileManager.default.fileExists(atPath: dest.path) {
            dest = dir.appendingPathComponent(ext.isEmpty ? "\(base) \(n)" : "\(base) \(n).\(ext)")
            n += 1
        }
        downloads[download] = dest
        completionHandler(dest)
    }

    func downloadDidFinish(_ download: WKDownload) {
        if let dest = downloads.removeValue(forKey: download) {
            NSWorkspace.shared.activateFileViewerSelecting([dest])
        }
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: download)
    }

    // MARK: UI delegate

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        if let url = action.request.url {
            if isAppURL(url) { webView.load(action.request) } else if url.scheme != "about" { NSWorkspace.shared.open(url) }
        }
        return nil
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canChooseFiles = true
        panel.allowedContentTypes = [.pdf]
        panel.beginSheetModal(for: window) { resp in
            completionHandler(resp == .OK ? panel.urls : nil)
        }
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.addButton(withTitle: "OK")
        a.beginSheetModal(for: window) { _ in completionHandler() }
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let a = NSAlert()
        a.messageText = message
        a.addButton(withTitle: "OK")
        a.addButton(withTitle: "Cancel")
        a.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (String?) -> Void) {
        let a = NSAlert()
        a.messageText = prompt
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
        field.stringValue = defaultText ?? ""
        a.accessoryView = field
        a.addButton(withTitle: "OK")
        a.addButton(withTitle: "Cancel")
        a.window.initialFirstResponder = field
        a.beginSheetModal(for: window) { completionHandler($0 == .alertFirstButtonReturn ? field.stringValue : nil) }
    }
}

// MARK: - main

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
