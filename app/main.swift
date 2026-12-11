// Slack Backlinks menu bar app: launches and supervises the Node injector (which launches Slack),
// and shows its status. No Dock icon (LSUIElement).
import AppKit
import ServiceManagement

let dataDir = FileManager.default.homeDirectoryForCurrentUser
    .appendingPathComponent("Library/Application Support/SlackBacklinks")
let logsDir = dataDir.appendingPathComponent("logs")
let injectorScript = Bundle.main.resourceURL!.appendingPathComponent("injector/main.mjs")

enum Health { case ok, busy, warn }

struct Problem: Error { let message: String }

final class AppDelegate: NSObject, NSApplicationDelegate {
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    private let menu = NSMenu()
    private let stateLine = NSMenuItem(title: "Starting…", action: nil, keyEquivalent: "")
    private let crawlLine = NSMenuItem(title: "Crawl: –", action: nil, keyEquivalent: "")
    private let dbLine = NSMenuItem(title: "DB: –", action: nil, keyEquivalent: "")
    private let startItem = NSMenuItem(title: "Restart Slack with backlinks", action: #selector(restart), keyEquivalent: "r")
    private let crawlItem = NSMenuItem(title: "Crawl now", action: #selector(crawlNow), keyEquivalent: "")
    private let loginItem = NSMenuItem(title: "Open at Login", action: #selector(toggleLogin), keyEquivalent: "")

    private var proc: Process?
    private var stdinPipe: Pipe?
    private var status: [String: Any] = [:]
    private var problem: String?          // app-level problem (node missing, crash loop)
    private var stopping = false
    private var crashes: [Date] = []
    private var lineBuffer = Data()
    private var sigterm: DispatchSourceSignal?

    func applicationDidFinishLaunching(_ note: Notification) {
        for item in [stateLine, crawlLine, dbLine] { item.isEnabled = false; menu.addItem(item) }
        menu.addItem(.separator())
        for item in [crawlItem, startItem] { item.target = self; menu.addItem(item) }
        menu.addItem(withTitle: "Open DB Folder", action: #selector(openFolder), keyEquivalent: "").target = self
        menu.addItem(withTitle: "Open Log", action: #selector(openLog), keyEquivalent: "l").target = self
        menu.addItem(.separator())
        loginItem.target = self
        menu.addItem(loginItem)
        menu.addItem(withTitle: "Quit (stops Slack)", action: #selector(quit), keyEquivalent: "q").target = self
        statusItem.menu = menu
        render()
        start()
        // SIGTERM (e.g. pkill, logout) must stop the injector, which stops Slack.
        signal(SIGTERM, SIG_IGN)
        let src = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        src.setEventHandler { [weak self] in self?.stopSync(); exit(0) }
        src.resume()
        sigterm = src
    }

    func applicationWillTerminate(_ note: Notification) { stopSync() }

    // MARK: process supervision

    private func start() {
        problem = nil
        status = [:]
        render()
        DispatchQueue.global().async {
            let result = Self.resolveNode()
            DispatchQueue.main.async {
                switch result {
                case .failure(let p): self.problem = p.message; self.render()
                case .success(let node): self.launch(node: node)
                }
            }
        }
    }

    // nvm is set up in ~/.zshrc, so ask an interactive login shell.
    static func resolveNode() -> Result<String, Problem> {
        guard let out = run("/bin/zsh", ["-ilc", "command -v node"]),
              let path = out.split(separator: "\n").last.map(String.init),
              path.hasPrefix("/"), FileManager.default.isExecutableFile(atPath: path) else {
            return .failure(Problem(message: "Node not found"))
        }
        let ok = run(path, ["-e", "const [a,b]=process.versions.node.split('.').map(Number);process.stdout.write(a>22||(a===22&&b>=5)?'ok':'old')"])
        return ok == "ok" ? .success(path) : .failure(Problem(message: "Node < 22.5 (no sqlite)"))
    }

    static func run(_ exe: String, _ args: [String]) -> String? {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: exe)
        p.arguments = args
        let out = Pipe()
        p.standardOutput = out
        p.standardError = FileHandle.nullDevice
        p.standardInput = FileHandle.nullDevice
        do { try p.run() } catch { return nil }
        let data = out.fileHandleForReading.readDataToEndOfFile()
        p.waitUntilExit()
        return String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func launch(node: String) {
        try? FileManager.default.createDirectory(at: logsDir, withIntermediateDirectories: true,
                                                 attributes: [.posixPermissions: 0o700])
        let p = Process()
        p.executableURL = URL(fileURLWithPath: node)
        p.arguments = ["--no-warnings", injectorScript.path]
        let out = Pipe(), input = Pipe()
        p.standardOutput = out
        p.standardInput = input
        let errLog = logsDir.appendingPathComponent("injector-stderr.log")
        if !FileManager.default.fileExists(atPath: errLog.path) {
            FileManager.default.createFile(atPath: errLog.path, contents: nil, attributes: [.posixPermissions: 0o600])
        }
        if let h = try? FileHandle(forWritingTo: errLog) { h.seekToEndOfFile(); p.standardError = h }
        out.fileHandleForReading.readabilityHandler = { [weak self] h in
            let data = h.availableData
            DispatchQueue.main.async { self?.consume(data) }
        }
        p.terminationHandler = { [weak self] proc in
            DispatchQueue.main.async { self?.exited(code: proc.terminationStatus) }
        }
        do {
            try p.run()
            proc = p
            stdinPipe = input
        } catch {
            problem = "Could not start injector: \(error.localizedDescription)"
        }
        render()
    }

    private func consume(_ data: Data) {
        lineBuffer.append(data)
        while let nl = lineBuffer.firstIndex(of: 0x0A) {
            let line = lineBuffer.subdata(in: lineBuffer.startIndex..<nl)
            lineBuffer.removeSubrange(lineBuffer.startIndex...nl)
            if let obj = try? JSONSerialization.jsonObject(with: line) as? [String: Any], obj["type"] as? String == "status" {
                status = obj
            }
        }
        render()
    }

    private func exited(code: Int32) {
        proc = nil
        stdinPipe = nil
        if stopping { return }
        if code == 0 {
            status["slack"] = "not_running"
            status["injected"] = false
        } else {
            // Crash: restart, unless it keeps crashing.
            crashes = crashes.filter { $0.timeIntervalSinceNow > -300 } + [Date()]
            if crashes.count > 4 {
                problem = "Injector keeps crashing; see log"
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 3) { self.start() }
            }
        }
        render()
    }

    private func stopSync() {
        guard let p = proc, p.isRunning else { return }
        stopping = true
        p.terminate()
        let deadline = Date().addingTimeInterval(5)
        while p.isRunning && Date() < deadline { RunLoop.current.run(until: Date().addingTimeInterval(0.1)) }
        if p.isRunning { kill(p.processIdentifier, SIGKILL) }
        proc = nil
        stopping = false
    }

    // MARK: menu actions

    @objc private func restart() { stopSync(); crashes = []; start() }

    @objc private func crawlNow() {
        stdinPipe?.fileHandleForWriting.write("{\"cmd\":\"crawl\"}\n".data(using: .utf8)!)
    }

    @objc private func openFolder() { NSWorkspace.shared.open(dataDir) }

    @objc private func openLog() { NSWorkspace.shared.open(logsDir.appendingPathComponent("injector.log")) }

    @objc private func toggleLogin() {
        let svc = SMAppService.mainApp
        do {
            if svc.status == .enabled { try svc.unregister() } else { try svc.register() }
        } catch {
            let alert = NSAlert()
            alert.messageText = "Could not change login item"
            alert.informativeText = "\(error.localizedDescription)\nAdd it in System Settings → General → Login Items instead."
            alert.runModal()
        }
        render()
    }

    @objc private func quit() { stopSync(); NSApp.terminate(nil) }

    // MARK: rendering

    private func render() {
        let slack = status["slack"] as? String
        let injected = status["injected"] as? Bool ?? false
        let uiHook = status["uiHook"] as? String
        let version = status["slackVersion"] as? String ?? "?"
        let crawl = status["crawl"] as? [String: Any] ?? [:]
        let crawlState = crawl["state"] as? String ?? "idle"
        let crawlError = crawl["error"] as? String
        let db = status["db"] as? [String: Any] ?? [:]

        var health = Health.ok
        var stateText: String
        if let problem {
            health = .warn; stateText = "⚠️ \(problem)"
        } else if proc == nil && slack == "not_running" {
            health = .warn; stateText = "Slack not running"
        } else if slack == nil || slack == "starting" {
            health = .busy; stateText = "Starting Slack…"
        } else if !injected {
            health = .warn; stateText = "Slack running, not injected yet"
        } else if uiHook == "broken" {
            health = .warn; stateText = "⚠️ UI hook broken (Slack \(version))"
        } else {
            stateText = "Injected ✓ (Slack \(version))"
        }
        if let err = status["error"] as? String, !err.isEmpty, problem == nil { health = .warn; stateText += " · \(err)" }

        var crawlText: String
        switch crawlState {
        case "backfill":
            crawlText = "Backfill \(fmt(crawl["done"])) / ~\(fmt(crawl["total"])) msgs"
            if let at = crawl["at"] as? String { crawlText += " (at \(at))" }
            if health == .ok { health = .busy }
        case "incremental":
            crawlText = "Crawling new messages…"
            if health == .ok { health = .busy }
        default:
            if let at = crawl["lastAt"] as? Double {
                let t = DateFormatter.localizedString(from: Date(timeIntervalSince1970: at), dateStyle: .none, timeStyle: .short)
                crawlText = "Last crawl \(t), +\(fmt(crawl["lastAdded"])) links"
            } else {
                crawlText = "Crawl: waiting for Slack"
            }
        }
        if let crawlError, !crawlError.isEmpty {
            crawlText = "Crawl error: \(crawlError.split(separator: "\n").first ?? "")"
            health = .warn
        }

        stateLine.title = stateText
        crawlLine.title = crawlText
        dbLine.title = "DB: \(fmt(db["backlinks"])) backlinks · \(fmt(db["threads"])) threads"
        startItem.title = proc == nil ? "Start Slack with backlinks" : "Restart Slack with backlinks"
        crawlItem.isEnabled = injected
        loginItem.state = SMAppService.mainApp.status == .enabled ? .on : .off
        statusItem.button?.image = icon(health)
        statusItem.button?.toolTip = "Slack Backlinks: \(stateText)"
    }

    private func fmt(_ v: Any?) -> String {
        guard let n = (v as? NSNumber)?.intValue else { return "–" }
        let f = NumberFormatter()
        f.numberStyle = .decimal
        return f.string(from: NSNumber(value: n)) ?? "\(n)"
    }

    private func icon(_ health: Health) -> NSImage {
        let name = health == .warn ? "exclamationmark.triangle" : "link"
        let base = NSImage(systemSymbolName: name, accessibilityDescription: "Slack Backlinks")!
            .withSymbolConfiguration(.init(pointSize: 14, weight: .regular))!
        guard health == .busy else { base.isTemplate = true; return base }
        // Busy: the link glyph with a small dot.
        let size = NSSize(width: base.size.width + 5, height: base.size.height)
        let img = NSImage(size: size, flipped: false) { rect in
            base.draw(in: NSRect(x: 0, y: 0, width: base.size.width, height: base.size.height))
            NSColor.black.setFill()
            NSBezierPath(ovalIn: NSRect(x: size.width - 5, y: size.height - 5, width: 5, height: 5)).fill()
            return true
        }
        img.isTemplate = true
        return img
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
