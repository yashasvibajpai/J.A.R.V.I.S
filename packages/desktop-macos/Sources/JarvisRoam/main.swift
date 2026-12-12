import AppKit
import ApplicationServices
import CoreGraphics
import Foundation
import ScreenCaptureKit

// ─── JSON Stdio Helpers ──────────────────────────────────────────────────────

func writeJsonLine(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
          var line = String(data: data, encoding: .utf8) else { return }
    line.append("\n")
    if let outData = line.data(using: .utf8) {
        FileHandle.standardOutput.write(outData)
    }
}

func sendResponse(id: Any, result: [String: Any]) {
    writeJsonLine(["id": id, "result": result])
}

func sendError(id: Any, message: String) {
    writeJsonLine(["id": id, "error": ["message": message]])
}

func emitRoamEvent(_ name: String, extra: [String: Any] = [:]) {
    var payload = extra
    payload["event"] = name
    writeJsonLine(payload)
}

// ─── Coordinate Conversion (CG global top-left ↔ AppKit bottom-left) ─────────

func primaryScreenHeight() -> CGFloat {
    if let main = NSScreen.screens.first(where: { $0.frame.origin == .zero }) ?? NSScreen.main {
        return main.frame.height
    }
    return 1080
}

func cgRectToAppKit(_ rect: CGRect) -> NSRect {
    let h = primaryScreenHeight()
    return NSRect(
        x: rect.origin.x,
        y: h - rect.origin.y - rect.size.height,
        width: rect.size.width,
        height: rect.size.height
    )
}

func appKitPointToCG(_ pt: NSPoint) -> CGPoint {
    CGPoint(x: pt.x, y: primaryScreenHeight() - pt.y)
}

// ─── Accessibility (Read-Only Control Bounds) ────────────────────────────────

let allowedAxRoles: Set<String> = [
    "AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton",
    "AXTextField", "AXSearchField", "AXLink", "AXMenuItem",
    "AXTab", "AXSwitch", "AXSlider", "AXComboBox"
]

func readAxAttribute(_ element: AXUIElement, _ attr: String) -> AnyObject? {
    var value: AnyObject?
    let err = AXUIElementCopyAttributeValue(element, attr as CFString, &value)
    return err == .success ? value : nil
}

func readAxRect(_ element: AXUIElement) -> CGRect? {
    guard let posVal = readAxAttribute(element, kAXPositionAttribute),
          let sizeVal = readAxAttribute(element, kAXSizeAttribute),
          CFGetTypeID(posVal) == AXValueGetTypeID(),
          CFGetTypeID(sizeVal) == AXValueGetTypeID() else {
        return nil
    }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(posVal as! AXValue, .cgPoint, &point),
          AXValueGetValue(sizeVal as! AXValue, .cgSize, &size),
          size.width > 0, size.height > 0 else {
        return nil
    }
    return CGRect(origin: point, size: size)
}

func collectAxCandidates(pid: pid_t, scopeBounds: CGRect, maxCount: Int = 100) -> [[String: Any]] {
    guard pid > 0, AXIsProcessTrusted() else { return [] }
    let appElement = AXUIElementCreateApplication(pid)
    var queue: [AXUIElement] = []
    if let focusedWin = readAxAttribute(appElement, kAXFocusedWindowAttribute) {
        queue.append(focusedWin as! AXUIElement)
    } else if let windows = readAxAttribute(appElement, kAXWindowsAttribute) as? [AXUIElement], let first = windows.first {
        queue.append(first)
    } else {
        queue.append(appElement)
    }

    var results: [[String: Any]] = []
    var visited = 0
    let maxVisit = 1200

    while !queue.isEmpty && results.count < maxCount && visited < maxVisit {
        let el = queue.removeFirst()
        visited += 1

        let role = (readAxAttribute(el, kAXRoleAttribute) as? String) ?? ""
        if allowedAxRoles.contains(role), let bounds = readAxRect(el), bounds.intersects(scopeBounds) {
            let title = (readAxAttribute(el, kAXTitleAttribute) as? String)
                ?? (readAxAttribute(el, kAXDescriptionAttribute) as? String)
                ?? (readAxAttribute(el, kAXValueAttribute) as? String)
                ?? ""
            let cleanLabel = title
                .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !cleanLabel.isEmpty {
                results.append([
                    "id": "ax-\(results.count + 1)",
                    "role": role,
                    "label": String(cleanLabel.prefix(120)),
                    "bounds": [
                        "x": Int(bounds.origin.x.rounded()),
                        "y": Int(bounds.origin.y.rounded()),
                        "width": Int(bounds.size.width.rounded()),
                        "height": Int(bounds.size.height.rounded())
                    ]
                ])
            }
        }

        if let children = readAxAttribute(el, kAXChildrenAttribute) as? [AXUIElement] {
            queue.append(contentsOf: children.prefix(40))
        }
    }

    return results
}

// ─── 3D LED-Dot Sphere View (JARVIS Quantized LED Matrix) ─────────────────────

final class LedOrbView: NSView {
    private var t: Double = 0
    private var spin: Double = 0
    private var spinRate: Double = 0.32
    private var wavy: Double = 0.14
    private var mode: String = "idle"
    private var timer: Timer?

    var onLeftClick: (() -> Void)?
    var onRightClick: ((NSEvent) -> Void)?
    private var dragStartScreen: NSPoint?
    private var winStartOrigin: NSPoint?
    private var didDrag = false

    // 260-point golden-spiral sphere (clean-room Wave Sphere study)
    private let dots: [(x: Double, y: Double, z: Double)] = {
        var pts: [(Double, Double, Double)] = []
        let n = 260
        let goldenAngle = 2.39996322972865332
        for i in 0..<n {
            let y = 1.0 - (2.0 * (Double(i) + 0.5)) / Double(n)
            let r = sqrt(max(0.0, 1.0 - y * y))
            let a = Double(i) * goldenAngle
            pts.append((cos(a) * r, y, sin(a) * r))
        }
        return pts
    }()

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                let dt = 1.0 / 30.0
                self.t += dt
                self.spin += self.spinRate * dt
                self.needsDisplay = true
            }
        }
    }

    required init?(coder: NSCoder) { nil }

    override func mouseDown(with event: NSEvent) {
        dragStartScreen = NSEvent.mouseLocation
        winStartOrigin = window?.frame.origin
        didDrag = false
    }

    override func mouseDragged(with event: NSEvent) {
        guard let start = dragStartScreen, let winOrigin = winStartOrigin, let win = window else { return }
        let cur = NSEvent.mouseLocation
        let dx = cur.x - start.x
        let dy = cur.y - start.y
        if hypot(dx, dy) > 4 { didDrag = true }
        win.setFrameOrigin(NSPoint(x: winOrigin.x + dx, y: winOrigin.y + dy))
    }

    override func mouseUp(with event: NSEvent) {
        if !didDrag {
            onLeftClick?()
        }
        dragStartScreen = nil
        winStartOrigin = nil
    }

    override func rightMouseDown(with event: NSEvent) {
        onRightClick?(event)
    }

    func setVisualState(_ state: String) {
        mode = state
        switch state {
        case "thinking", "capturing":
            spinRate = 1.6
            wavy = 0.38
        case "done":
            spinRate = 0.45
            wavy = 0.22
        case "wait", "ask":
            spinRate = 0.85
            wavy = 0.52
        default:
            spinRate = 0.32
            wavy = 0.14
        }
        needsDisplay = true
    }

    private func palette(level: Int) -> NSColor {
        if mode == "thinking" || mode == "capturing" {
            switch level {
            case 1: return NSColor(calibratedRed: 0.36, green: 0.22, blue: 0.05, alpha: 0.72)
            case 2: return NSColor(calibratedRed: 0.65, green: 0.42, blue: 0.08, alpha: 0.88)
            case 3: return NSColor(calibratedRed: 0.98, green: 0.72, blue: 0.22, alpha: 0.96)
            case 4: return NSColor(calibratedRed: 1.00, green: 0.86, blue: 0.48, alpha: 1.00)
            default: return NSColor(calibratedRed: 1.00, green: 0.97, blue: 0.88, alpha: 1.00)
            }
        } else if mode == "done" {
            switch level {
            case 1: return NSColor(calibratedRed: 0.05, green: 0.30, blue: 0.20, alpha: 0.72)
            case 2: return NSColor(calibratedRed: 0.10, green: 0.55, blue: 0.36, alpha: 0.88)
            case 3: return NSColor(calibratedRed: 0.20, green: 0.85, blue: 0.55, alpha: 0.96)
            case 4: return NSColor(calibratedRed: 0.52, green: 0.95, blue: 0.75, alpha: 1.00)
            default: return NSColor(calibratedRed: 0.92, green: 1.00, blue: 0.96, alpha: 1.00)
            }
        } else {
            switch level {
            case 1: return NSColor(calibratedRed: 0.05, green: 0.29, blue: 0.35, alpha: 0.72)
            case 2: return NSColor(calibratedRed: 0.08, green: 0.51, blue: 0.59, alpha: 0.88)
            case 3: return NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 0.96)
            case 4: return NSColor(calibratedRed: 0.40, green: 0.91, blue: 0.98, alpha: 1.00)
            default: return NSColor(calibratedRed: 0.93, green: 0.99, blue: 1.00, alpha: 1.00)
            }
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.clear(bounds)

        let cellStep: CGFloat = 4.0
        let cellSize: CGFloat = 3.0
        let cols = max(1, Int(bounds.width / cellStep))
        let rows = max(1, Int(bounds.height / cellStep))
        var grid = [Int](repeating: 0, count: cols * rows)

        func put(_ fx: Double, _ fy: Double, _ lv: Int) {
            let gx = Int(fx.rounded())
            let gy = Int(fy.rounded())
            guard gx >= 0, gx < cols, gy >= 0, gy < rows else { return }
            let idx = gy * cols + gx
            if lv > grid[idx] { grid[idx] = lv }
        }

        let cx = Double(cols) * 0.5
        let cy = Double(rows) * 0.54
        let rad = min(Double(cols), Double(rows)) * 0.37

        let isBusy = mode == "wait" || mode == "ask" || mode == "thinking" || mode == "capturing"
        let voiceWave = isBusy
            ? min(1.0, max(0.0, 0.42 + 0.32 * abs(sin(t * 7.2)) * abs(sin(t * 2.3 + 1.0))))
            : 0.12 + 0.05 * sin(t * 1.4)
        let breath = 1.0 + 0.018 * sin(t * 1.4)
        let rippleAmp = isBusy ? max(wavy, voiceWave) : wavy
        let waveSpeed = isBusy ? 7.5 : 3.0

        let yaw = spin
        let pitch = -0.42
        let cyw = cos(yaw), syw = sin(yaw)
        let cp = cos(pitch), sp = sin(pitch)

        // 1. Project 3D golden-spiral LED dots onto the discrete cell grid
        for p in dots {
            let band = sin(p.y * 7.0 - t * waveSpeed) * 0.5 + sin(atan2(p.z, p.x) * 5.0 + t * 4.0) * 0.5
            let r = rad * breath * (1.0 + rippleAmp * 0.16 * band)

            let rx = p.x * cyw + p.z * syw
            let rz0 = -p.x * syw + p.z * cyw
            let ry = p.y * cp - rz0 * sp
            let rz = p.y * sp + rz0 * cp

            let px = cx + rx * r
            let py = cy + ry * r

            if rz < -0.15 {
                put(px, py, 1)
                continue
            }

            let lam = min(1.0, max(0.0, -rx * 0.45 + ry * 0.60 + rz * 0.66))
            let crest = max(0.0, band) * rippleAmp
            let lv = Int((1.0 + lam * 1.8 + crest * 1.6 + (rz > 0.7 ? 0.5 : 0.0)).rounded())
            put(px, py, min(4, max(1, lv)))
        }

        // 2. Quantized lit heart core in the center of the globe
        let hr = max(1.6, rad * (0.17 + voiceWave * 0.07))
        let hRange = Int(ceil(hr + 1.0))
        for dy in -hRange...hRange {
            for dx in -hRange...hRange {
                let d = hypot(Double(dx) / (hr + 0.4), Double(dy) / (hr + 0.4))
                if d > 1.3 { continue }
                let lv = d < 0.55 ? 5 : (d < 1.0 ? 4 : 2)
                put(cx + Double(dx), cy + Double(dy), lv)
            }
        }

        // 3. Two-row dim LED ground reflection/pedestal underneath the orb
        let shadowY = cy - rad - 2.3
        let shadowHalfW = max(2, Int((rad * 0.35).rounded()))
        for dx in -shadowHalfW...shadowHalfW {
            if abs(dx) % 2 == 0 {
                put(cx + Double(dx), shadowY, abs(dx) <= 1 ? 2 : 1)
            } else {
                put(cx + Double(dx), shadowY - 1.0, 1)
            }
        }

        // 4. Thinking / capturing: sweeping HUD scanner arc quantized to cells
        if mode == "thinking" || mode == "capturing" {
            for i in 0..<10 {
                let a = t * 3.4 - Double(i) * 0.08
                let ax = cx + cos(a) * (rad + 1.8)
                let ay = cy + sin(a) * (rad + 1.8) * 0.96
                let lv = i < 3 ? 5 : (i < 6 ? 4 : 2)
                put(ax, ay, lv)
            }
        }

        // 5. Render non-zero LED cells as crisp squares with 1pt dark gaps
        for row in 0..<rows {
            for col in 0..<cols {
                let lv = grid[row * cols + col]
                guard lv > 0 else { continue }
                ctx.setFillColor(palette(level: lv).cgColor)
                let rect = CGRect(
                    x: CGFloat(col) * cellStep,
                    y: CGFloat(row) * cellStep,
                    width: cellSize,
                    height: cellSize
                )
                ctx.fill(rect)
            }
        }
    }
}

// ─── Full-Screen Glowing Ink Canvas ("Shows You How" + "Explains Anything") ─

final class InkOverlayView: NSView {
    var highlightRect: CGRect?
    var highlightLabel: String?
    var annotations: [[String: Any]] = []
    var screenOrigin: CGPoint = .zero

    private func toLocalPoint(_ cgPt: CGPoint) -> CGPoint {
        let localX = cgPt.x - screenOrigin.x
        let localY = bounds.height - (cgPt.y - screenOrigin.y)
        return CGPoint(x: localX, y: localY)
    }

    private func toLocalRect(_ cgRect: CGRect) -> CGRect {
        let localX = cgRect.origin.x - screenOrigin.x
        let localY = bounds.height - (cgRect.origin.y - screenOrigin.y) - cgRect.height
        return CGRect(x: localX, y: localY, width: cgRect.width, height: cgRect.height)
    }

    private var pixelScale: CGFloat {
        max(1.0, window?.backingScaleFactor ?? NSScreen.main?.backingScaleFactor ?? 2.0)
    }

    private func snap(_ v: CGFloat) -> CGFloat {
        (v * pixelScale).rounded() / pixelScale
    }

    private func pixelAligned(_ rect: CGRect, strokeWidth: CGFloat = 0) -> CGRect {
        let x1 = snap(rect.minX)
        let y1 = snap(rect.minY)
        let x2 = snap(rect.maxX)
        let y2 = snap(rect.maxY)
        let aligned = CGRect(x: x1, y: y1, width: max(1, x2 - x1), height: max(1, y2 - y1))
        let half = strokeWidth > 0 ? snap(strokeWidth * 0.5) : 0
        return half > 0 ? aligned.insetBy(dx: half, dy: half) : aligned
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.clear(bounds)
        ctx.setShouldAntialias(true)

        let cyan = NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 1.0)
        let amber = NSColor(calibratedRed: 0.98, green: 0.72, blue: 0.22, alpha: 1.0)
        let halo = NSColor(calibratedRed: 0.01, green: 0.03, blue: 0.07, alpha: 0.72)

        // 1. Primary walkthrough highlight (box + corner reticle + pill label)
        if let hl = highlightRect {
            let r = pixelAligned(toLocalRect(hl).insetBy(dx: -4, dy: -4), strokeWidth: 2.0)
            let rounded = CGPath(roundedRect: r, cornerWidth: 8, cornerHeight: 8, transform: nil)
            ctx.setFillColor(cyan.withAlphaComponent(0.12).cgColor)
            ctx.addPath(rounded)
            ctx.fillPath()

            ctx.setStrokeColor(halo.cgColor)
            ctx.setLineWidth(4.0)
            ctx.addPath(rounded)
            ctx.strokePath()

            ctx.setStrokeColor(cyan.withAlphaComponent(0.85).cgColor)
            ctx.setLineWidth(2.0)
            ctx.addPath(rounded)
            ctx.strokePath()

            // Corner brackets
            let b = min(14.0, min(r.width, r.height) * 0.35)
            ctx.setLineCap(.round)
            let corners = CGMutablePath()
            corners.move(to: CGPoint(x: r.minX, y: r.minY + b)); corners.addLine(to: CGPoint(x: r.minX, y: r.minY)); corners.addLine(to: CGPoint(x: r.minX + b, y: r.minY))
            corners.move(to: CGPoint(x: r.maxX - b, y: r.minY)); corners.addLine(to: CGPoint(x: r.maxX, y: r.minY)); corners.addLine(to: CGPoint(x: r.maxX, y: r.minY + b))
            corners.move(to: CGPoint(x: r.minX, y: r.maxY - b)); corners.addLine(to: CGPoint(x: r.minX, y: r.maxY)); corners.addLine(to: CGPoint(x: r.minX + b, y: r.maxY))
            corners.move(to: CGPoint(x: r.maxX - b, y: r.maxY)); corners.addLine(to: CGPoint(x: r.maxX, y: r.maxY)); corners.addLine(to: CGPoint(x: r.maxX, y: r.maxY - b))
            ctx.setStrokeColor(halo.cgColor)
            ctx.setLineWidth(5.0)
            ctx.addPath(corners)
            ctx.strokePath()

            ctx.setStrokeColor(cyan.cgColor)
            ctx.setLineWidth(3.0)
            ctx.addPath(corners)
            ctx.strokePath()

            if let lbl = highlightLabel, !lbl.isEmpty {
                drawPillLabel("◎ \(lbl.uppercased())", at: CGPoint(x: r.minX, y: r.maxY + 4), bg: cyan)
            }
        }

        // 2. Rich visual ink annotations (boxes, rings, arrows, cards, badges)
        for ann in annotations {
            guard let kind = ann["kind"] as? String else { continue }
            if (kind == "box" || kind == "ring"), let sr = parseScreenRect(ann["screenRect"]) {
                let r = pixelAligned(toLocalRect(sr), strokeWidth: 2.5)
                if kind == "ring" {
                    let ringRect = pixelAligned(r.insetBy(dx: -6, dy: -6), strokeWidth: 2.5)
                    ctx.setFillColor(cyan.withAlphaComponent(0.10).cgColor)
                    ctx.fillEllipse(in: ringRect)
                    ctx.setStrokeColor(halo.cgColor)
                    ctx.setLineWidth(4.5)
                    ctx.strokeEllipse(in: ringRect)
                    ctx.setStrokeColor(cyan.cgColor)
                    ctx.setLineWidth(2.5)
                    ctx.strokeEllipse(in: ringRect)
                } else {
                    let p = CGPath(roundedRect: r, cornerWidth: 6, cornerHeight: 6, transform: nil)
                    ctx.setStrokeColor(halo.cgColor)
                    ctx.setLineWidth(4.5)
                    ctx.addPath(p)
                    ctx.strokePath()
                    ctx.setStrokeColor(cyan.cgColor)
                    ctx.setLineWidth(2.5)
                    ctx.addPath(p)
                    ctx.strokePath()
                }
                if let lbl = ann["label"] as? String, !lbl.isEmpty {
                    drawPillLabel(lbl, at: CGPoint(x: r.minX, y: r.maxY + 4), bg: cyan)
                }
            } else if kind == "arrow",
                      let fromDict = ann["from"] as? [String: Any],
                      let toDict = ann["to"] as? [String: Any],
                      let fx = fromDict["x"] as? Double, let fy = fromDict["y"] as? Double,
                      let tx = toDict["x"] as? Double, let ty = toDict["y"] as? Double {
                let p1 = toLocalPoint(CGPoint(x: fx, y: fy))
                let p2 = toLocalPoint(CGPoint(x: tx, y: ty))
                drawGlowingArrow(ctx: ctx, from: p1, to: p2, color: cyan)
            } else if kind == "card", let sr = parseScreenRect(ann["screenRect"]) {
                let r = toLocalRect(sr)
                let title = (ann["title"] as? String) ?? ""
                let body = (ann["body"] as? String) ?? ""
                let bullets = (ann["bullets"] as? [String]) ?? []
                drawExplanationCard(ctx: ctx, rect: r, title: title, body: body, bullets: bullets, accent: cyan)
            } else if kind == "badge", let sr = parseScreenRect(ann["screenRect"]) {
                let r = toLocalRect(sr)
                let num = (ann["number"] as? Int) ?? 1
                let badgeRect = CGRect(x: r.minX - 12, y: r.maxY - 12, width: 24, height: 24)
                ctx.setFillColor(amber.cgColor)
                ctx.fillEllipse(in: badgeRect)
                let str = NSAttributedString(string: "\(num)", attributes: [
                    .font: NSFont.monospacedSystemFont(ofSize: 12, weight: .bold),
                    .foregroundColor: NSColor.black
                ])
                let sz = str.size()
                str.draw(at: NSPoint(x: badgeRect.midX - sz.width / 2, y: badgeRect.midY - sz.height / 2))
            }
        }
    }

    private func parseScreenRect(_ val: Any?) -> CGRect? {
        guard let d = val as? [String: Any],
              let x = d["x"] as? Double,
              let y = d["y"] as? Double,
              let w = d["width"] as? Double,
              let h = d["height"] as? Double else { return nil }
        return CGRect(x: x, y: y, width: w, height: h)
    }

    private func drawPillLabel(_ text: String, at origin: CGPoint, bg: NSColor) {
        let attrs: [NSAttributedString.Key: Any] = [
            .font: NSFont.monospacedSystemFont(ofSize: 11, weight: .bold),
            .foregroundColor: NSColor(calibratedRed: 0.03, green: 0.07, blue: 0.12, alpha: 1.0)
        ]
        let str = NSAttributedString(string: " \(text) ", attributes: attrs)
        let sz = str.size()
        let bgRect = NSRect(x: origin.x, y: origin.y, width: sz.width + 6, height: sz.height + 4)
        let path = NSBezierPath(roundedRect: bgRect, xRadius: 4, yRadius: 4)
        bg.setFill()
        path.fill()
        str.draw(at: NSPoint(x: origin.x + 3, y: origin.y + 2))
    }

    private func drawGlowingArrow(ctx: CGContext, from p1: CGPoint, to p2: CGPoint, color: NSColor) {
        let mid = CGPoint(x: (p1.x + p2.x) * 0.5, y: max(p1.y, p2.y) + 28)
        ctx.saveGState()
        ctx.setStrokeColor(color.cgColor)
        ctx.setLineWidth(2.8)
        ctx.setLineCap(.round)
        ctx.move(to: p1)
        ctx.addQuadCurve(to: p2, control: mid)
        ctx.strokePath()

        let angle = atan2(p2.y - mid.y, p2.x - mid.x)
        let len: CGFloat = 11
        let a1 = CGPoint(x: p2.x - len * cos(angle - .pi / 6), y: p2.y - len * sin(angle - .pi / 6))
        let a2 = CGPoint(x: p2.x - len * cos(angle + .pi / 6), y: p2.y - len * sin(angle + .pi / 6))
        ctx.move(to: p2); ctx.addLine(to: a1)
        ctx.move(to: p2); ctx.addLine(to: a2)
        ctx.strokePath()
        ctx.restoreGState()
    }

    private func drawExplanationCard(ctx: CGContext, rect: CGRect, title: String, body: String, bullets: [String], accent: NSColor) {
        let cardRect = CGRect(x: rect.origin.x, y: rect.origin.y, width: max(220, rect.width), height: max(96, rect.height))
        let path = CGPath(roundedRect: cardRect, cornerWidth: 12, cornerHeight: 12, transform: nil)
        ctx.setFillColor(NSColor(calibratedRed: 0.04, green: 0.08, blue: 0.14, alpha: 0.90).cgColor)
        ctx.addPath(path)
        ctx.fillPath()

        ctx.setStrokeColor(accent.withAlphaComponent(0.75).cgColor)
        ctx.setLineWidth(1.5)
        ctx.addPath(path)
        ctx.strokePath()

        var cursorY = cardRect.maxY - 24
        if !title.isEmpty {
            let tStr = NSAttributedString(string: title, attributes: [
                .font: NSFont.systemFont(ofSize: 13, weight: .bold),
                .foregroundColor: accent
            ])
            tStr.draw(at: NSPoint(x: cardRect.minX + 12, y: cursorY))
            cursorY -= 20
        }

        let bodyText = ([body] + bullets.map { "• \($0)" }).filter { !$0.isEmpty }.joined(separator: "\n")
        let bStr = NSAttributedString(string: bodyText, attributes: [
            .font: NSFont.systemFont(ofSize: 12, weight: .regular),
            .foregroundColor: NSColor.white.withAlphaComponent(0.92)
        ])
        bStr.draw(in: NSRect(x: cardRect.minX + 12, y: cardRect.minY + 10, width: cardRect.width - 24, height: max(20, cursorY - cardRect.minY)))
    }
}

final class InkOverlayWindow: NSWindow {
    private let inkView = InkOverlayView()

    init() {
        let frame = NSScreen.main?.frame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        super.init(contentRect: frame, styleMask: [.borderless], backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        sharingType = .none
        contentView = inkView
    }

    func show(screenRect: CGRect?, label: String?, annotations: [[String: Any]]) {
        let h = primaryScreenHeight()
        var targetScreen: NSScreen?
        if let sr = screenRect {
            let appPt = CGPoint(x: sr.midX, y: h - sr.midY)
            targetScreen = NSScreen.screens.first { $0.frame.contains(appPt) }
        }
        if targetScreen == nil {
            for ann in annotations {
                if let r = ann["screenRect"] as? [String: Any],
                   let x = r["x"] as? Double, let y = r["y"] as? Double,
                   let w = r["width"] as? Double, let height = r["height"] as? Double {
                    let appPt = CGPoint(x: x + w * 0.5, y: h - (y + height * 0.5))
                    if let matched = NSScreen.screens.first(where: { $0.frame.contains(appPt) }) {
                        targetScreen = matched
                        break
                    }
                }
            }
        }
        let mouseScreen = NSScreen.screens.first { $0.frame.contains(NSEvent.mouseLocation) }
        let screen = targetScreen ?? mouseScreen ?? NSScreen.main ?? NSScreen.screens[0]
        setFrame(screen.frame, display: false)
        inkView.frame = NSRect(origin: .zero, size: screen.frame.size)
        // Convert AppKit screen origin to CG top-left origin
        inkView.screenOrigin = CGPoint(x: screen.frame.origin.x, y: h - screen.frame.origin.y - screen.frame.height)
        inkView.highlightRect = screenRect
        inkView.highlightLabel = label
        inkView.annotations = annotations
        inkView.needsDisplay = true
        orderFrontRegardless()
    }

    func hideOverlay() {
        inkView.highlightRect = nil
        inkView.annotations = []
        orderOut(nil)
    }
}

// ─── Cursor Reticle Window ───────────────────────────────────────────────────

final class CursorReticleView: NSView {
    private var spin: Double = 0
    private var timer: Timer?

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
    }

    required init?(coder: NSCoder) { nil }

    func setAnimating(_ active: Bool) {
        timer?.invalidate()
        timer = nil
        if active {
            timer = Timer.scheduledTimer(withTimeInterval: 1.0 / 30.0, repeats: true) { [weak self] _ in
                Task { @MainActor in
                    guard let self else { return }
                    self.spin += 0.045
                    self.needsDisplay = true
                }
            }
        }
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.clear(bounds)
        let cx = bounds.midX
        let cy = bounds.midY
        let cyan = NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 1.0)

        // Four segmented ring arcs with gaps
        let r: CGFloat = 11.5
        ctx.setStrokeColor(cyan.withAlphaComponent(0.75).cgColor)
        ctx.setLineWidth(1.6)
        ctx.setLineCap(.round)
        for q in 0..<4 {
            let start = CGFloat(Double(q) * (.pi / 2) + 0.22 + spin)
            let end = CGFloat(Double(q + 1) * (.pi / 2) - 0.22 + spin)
            ctx.addArc(center: CGPoint(x: cx, y: cy), radius: r, startAngle: start, endAngle: end, clockwise: false)
            ctx.strokePath()
        }

        // Four diagonal bracket ticks
        ctx.setStrokeColor(cyan.withAlphaComponent(0.55).cgColor)
        ctx.setLineWidth(1.4)
        for q in 0..<4 {
            let a = Double(q) * (.pi / 2) + (.pi / 4) - spin * 0.3
            let p1 = CGPoint(x: cx + CGFloat(cos(a)) * 13.8, y: cy + CGFloat(sin(a)) * 13.8)
            let p2 = CGPoint(x: cx + CGFloat(cos(a)) * 16.5, y: cy + CGFloat(sin(a)) * 16.5)
            ctx.move(to: p1)
            ctx.addLine(to: p2)
            ctx.strokePath()
        }

        // Lit heart center cross
        ctx.setStrokeColor(NSColor.white.withAlphaComponent(0.9).cgColor)
        ctx.setLineWidth(1.5)
        ctx.move(to: CGPoint(x: cx - 2.5, y: cy)); ctx.addLine(to: CGPoint(x: cx + 2.5, y: cy))
        ctx.move(to: CGPoint(x: cx, y: cy - 2.5)); ctx.addLine(to: CGPoint(x: cx, y: cy + 2.5))
        ctx.strokePath()
    }
}

final class CursorReticleWindow: NSWindow {
    private var monitor: Any?
    private let reticleView = CursorReticleView(frame: NSRect(x: 0, y: 0, width: 38, height: 38))

    init() {
        super.init(contentRect: NSRect(x: 0, y: 0, width: 38, height: 38), styleMask: [.borderless], backing: .buffered, defer: false)
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        ignoresMouseEvents = true
        level = .floating
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        sharingType = .none
        contentView = reticleView
    }

    func startTracking() {
        stopTracking()
        reticleView.setAnimating(true)
        updatePosition(NSEvent.mouseLocation)
        orderFrontRegardless()
        monitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged]) { [weak self] _ in
            Task { @MainActor in
                self?.updatePosition(NSEvent.mouseLocation)
            }
        }
    }

    func stopTracking() {
        reticleView.setAnimating(false)
        if let m = monitor {
            NSEvent.removeMonitor(m)
            monitor = nil
        }
        orderOut(nil)
    }

    private func updatePosition(_ pt: NSPoint) {
        setFrameOrigin(NSPoint(x: pt.x - 19, y: pt.y - 19))
    }
}

// ─── Region Drag Selector ────────────────────────────────────────────────────

final class RegionSelectorView: NSView {
    var startPt: NSPoint?
    var currentPt: NSPoint?
    var onComplete: ((CGRect?) -> Void)?

    override func mouseDown(with event: NSEvent) {
        startPt = convert(event.locationInWindow, from: nil)
        currentPt = startPt
        needsDisplay = true
    }

    override func mouseDragged(with event: NSEvent) {
        currentPt = convert(event.locationInWindow, from: nil)
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        guard let s = startPt, let e = currentPt else { onComplete?(nil); return }
        let rect = NSRect(x: min(s.x, e.x), y: min(s.y, e.y), width: abs(e.x - s.x), height: abs(e.y - s.y))
        onComplete?(rect.width >= 20 && rect.height >= 20 ? rect : nil)
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 { onComplete?(nil) } // Esc
    }

    override func draw(_ dirtyRect: NSRect) {
        guard let ctx = NSGraphicsContext.current?.cgContext else { return }
        ctx.setFillColor(NSColor.black.withAlphaComponent(0.28).cgColor)
        ctx.fill(bounds)
        if let s = startPt, let e = currentPt {
            let rect = CGRect(x: min(s.x, e.x), y: min(s.y, e.y), width: abs(e.x - s.x), height: abs(e.y - s.y))
            ctx.clear(rect)
            ctx.setStrokeColor(NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 1.0).cgColor)
            ctx.setLineWidth(2.5)
            ctx.stroke(rect)
        }
    }
}

// ─── JARVIS Floating HUD (Frameless Orb + Pop-up Ask Pill + Caption Bubble) ─

final class JarvisHudWindow: NSPanel, NSTextFieldDelegate {
    private let orbView = LedOrbView(frame: NSRect(x: 120, y: 92, width: 120, height: 124))
    private let askPill = NSView(frame: NSRect(x: 16, y: 52, width: 328, height: 34))
    private let askInput = NSTextField(frame: NSRect(x: 12, y: 6, width: 274, height: 22))
    private let regionIconBtn = NSButton(title: "⌖", target: nil, action: nil)

    private let captionPill = NSView(frame: NSRect(x: 16, y: 4, width: 328, height: 44))
    private let captionLabel = NSTextField(wrappingLabelWithString: "")
    private let nextMiniBtn = NSButton(title: "→", target: nil, action: nil)
    private let grantMiniBtn = NSButton(title: "Grant Screen", target: nil, action: nil)
    private let dismissMiniBtn = NSButton(title: "×", target: nil, action: nil)

    private var isAskOpen = false
    private var currentState = "idle"
    var onRequestRegion: (() -> Void)?
    var onDismiss: (() -> Void)?
    var isCaptionVisible: Bool { !captionPill.isHidden }

    init() {
        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1280, height: 800)
        let panelW: CGFloat = 360
        let panelH: CGFloat = 220
        let startX = screenFrame.maxX - panelW - 24
        let startY = screenFrame.minY + 24

        super.init(
            contentRect: NSRect(x: startX, y: startY, width: panelW, height: panelH),
            styleMask: [.nonactivatingPanel, .borderless],
            backing: .buffered,
            defer: false
        )

        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        isFloatingPanel = true
        level = .floating
        becomesKeyOnlyIfNeeded = true
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        sharingType = .none
        isMovableByWindowBackground = false

        let root = NSView(frame: NSRect(x: 0, y: 0, width: panelW, height: panelH))
        root.wantsLayer = true

        // 1. Frameless floating LED orb (click to ask, drag to move, right-click for menu)
        orbView.onLeftClick = { [weak self] in
            self?.toggleAskPill()
        }
        orbView.onRightClick = { [weak self] event in
            self?.showOrbContextMenu(with: event)
        }
        root.addSubview(orbView)

        // 2. Slim pop-up Ask pill (hidden by default)
        styleFloatingPill(askPill, radius: 17)
        askPill.isHidden = true

        askInput.placeholderString = "Ask JARVIS about your screen..."
        askInput.font = .systemFont(ofSize: 12.5)
        askInput.textColor = .white
        askInput.backgroundColor = .clear
        askInput.isBezeled = false
        askInput.focusRingType = .none
        askInput.delegate = self
        askPill.addSubview(askInput)

        regionIconBtn.isBordered = false
        regionIconBtn.font = .systemFont(ofSize: 15, weight: .medium)
        regionIconBtn.contentTintColor = NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 0.95)
        regionIconBtn.toolTip = "Select Screen Region"
        regionIconBtn.frame = NSRect(x: 292, y: 5, width: 26, height: 24)
        regionIconBtn.target = self
        regionIconBtn.action = #selector(onRegion)
        askPill.addSubview(regionIconBtn)
        root.addSubview(askPill)

        // 3. Compact Caption bubble (hidden when idle & permission granted)
        styleFloatingPill(captionPill, radius: 12)
        captionPill.isHidden = true

        captionLabel.font = .systemFont(ofSize: 12, weight: .regular)
        captionLabel.textColor = NSColor.white.withAlphaComponent(0.94)
        captionLabel.maximumNumberOfLines = 2
        captionLabel.frame = NSRect(x: 12, y: 6, width: 252, height: 32)
        captionPill.addSubview(captionLabel)

        nextMiniBtn.isBordered = false
        nextMiniBtn.font = .systemFont(ofSize: 13, weight: .bold)
        nextMiniBtn.contentTintColor = NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 1.0)
        nextMiniBtn.toolTip = "Next Step"
        nextMiniBtn.frame = NSRect(x: 248, y: 10, width: 22, height: 24)
        nextMiniBtn.target = self
        nextMiniBtn.action = #selector(onNext)
        nextMiniBtn.isHidden = true
        captionPill.addSubview(nextMiniBtn)

        grantMiniBtn.bezelStyle = .rounded
        grantMiniBtn.controlSize = .mini
        grantMiniBtn.contentTintColor = NSColor(calibratedRed: 0.98, green: 0.72, blue: 0.22, alpha: 1.0)
        grantMiniBtn.frame = NSRect(x: 188, y: 11, width: 84, height: 20)
        grantMiniBtn.target = self
        grantMiniBtn.action = #selector(onGrant)
        grantMiniBtn.isHidden = true
        captionPill.addSubview(grantMiniBtn)

        dismissMiniBtn.title = "Esc ×"
        dismissMiniBtn.isBordered = false
        dismissMiniBtn.font = .monospacedSystemFont(ofSize: 10, weight: .semibold)
        dismissMiniBtn.contentTintColor = NSColor(calibratedRed: 0.55, green: 0.85, blue: 0.92, alpha: 0.78)
        dismissMiniBtn.toolTip = "Press Esc anywhere to clear annotations"
        dismissMiniBtn.frame = NSRect(x: 274, y: 10, width: 46, height: 24)
        dismissMiniBtn.target = self
        dismissMiniBtn.action = #selector(onDismissCaption)
        captionPill.addSubview(dismissMiniBtn)

        root.addSubview(captionPill)
        contentView = root
        setState("idle", caption: nil)
    }

    override var canBecomeKey: Bool { true }

    private func styleFloatingPill(_ view: NSView, radius: CGFloat) {
        view.wantsLayer = true
        view.layer?.cornerRadius = radius
        view.layer?.borderWidth = 1.0
        view.layer?.borderColor = NSColor(calibratedRed: 0.13, green: 0.83, blue: 0.93, alpha: 0.45).cgColor
        view.layer?.backgroundColor = NSColor(calibratedRed: 0.02, green: 0.06, blue: 0.10, alpha: 0.90).cgColor
    }

    private func toggleAskPill(_ forceOpen: Bool? = nil) {
        isAskOpen = forceOpen ?? !isAskOpen
        askPill.isHidden = !isAskOpen
        if isAskOpen {
            makeKeyAndOrderFront(nil)
            makeFirstResponder(askInput)
        } else {
            resignKey()
        }
    }

    private func showOrbContextMenu(with event: NSEvent) {
        let menu = NSMenu(title: "JARVIS Roam")
        let askItem = NSMenuItem(title: "Ask JARVIS…", action: #selector(onMenuAsk), keyEquivalent: "")
        askItem.target = self
        menu.addItem(askItem)

        let regItem = NSMenuItem(title: "Select Region…", action: #selector(onRegion), keyEquivalent: "")
        regItem.target = self
        menu.addItem(regItem)

        let stopItem = NSMenuItem(title: "Stop Current Step", action: #selector(onStop), keyEquivalent: "")
        stopItem.target = self
        menu.addItem(stopItem)

        menu.addItem(.separator())

        if !CGPreflightScreenCaptureAccess() {
            let grantItem = NSMenuItem(title: "Grant Screen Recording…", action: #selector(onGrant), keyEquivalent: "")
            grantItem.target = self
            menu.addItem(grantItem)
        }

        let exitItem = NSMenuItem(title: "Exit Roam", action: #selector(onExit), keyEquivalent: "")
        exitItem.target = self
        menu.addItem(exitItem)

        NSMenu.popUpContextMenu(menu, with: event, for: orbView)
    }

    func control(_ control: NSControl, textView: NSTextView, doCommandBy commandSelector: Selector) -> Bool {
        if commandSelector == #selector(NSResponder.insertNewline(_:)) {
            let q = askInput.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            if !q.isEmpty {
                askInput.stringValue = ""
                toggleAskPill(false)
                emitRoamEvent("ask", extra: ["question": q])
            }
            return true
        }
        if commandSelector == #selector(NSResponder.cancelOperation(_:)) {
            toggleAskPill(false)
            return true
        }
        return false
    }

    func setState(_ state: String, caption: String? = nil) {
        currentState = state
        orbView.setVisualState(state)

        let missingPermission = !CGPreflightScreenCaptureAccess()
        grantMiniBtn.isHidden = !missingPermission
        nextMiniBtn.isHidden = (state != "wait") || missingPermission

        if let cap = caption, !cap.isEmpty, state != "idle" {
            captionLabel.stringValue = cap
            let w: CGFloat = missingPermission ? 172 : (state == "wait" ? 232 : 256)
            captionLabel.frame = NSRect(x: 12, y: 6, width: w, height: 32)
            captionPill.isHidden = false
        } else if missingPermission {
            captionLabel.stringValue = "Screen Recording needed to see your screen."
            captionLabel.frame = NSRect(x: 12, y: 6, width: 172, height: 32)
            captionPill.isHidden = false
        } else if state == "idle" {
            captionPill.isHidden = true
        }

        orderFrontRegardless()
    }

    @objc private func onMenuAsk() { toggleAskPill(true) }
    @objc private func onNext() { emitRoamEvent("next") }
    @objc private func onRegion() { onRequestRegion?() }
    @objc private func onStop() {
        captionPill.isHidden = true
        onDismiss?()
    }
    @objc private func onDismissCaption() {
        captionPill.isHidden = true
        onDismiss?()
    }
    @objc private func onGrant() {
        if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
            NSWorkspace.shared.open(url)
        }
    }
    @objc private func onExit() { emitRoamEvent("exit") }

    override func cancelOperation(_ sender: Any?) {
        if isAskOpen {
            toggleAskPill(false)
        } else {
            captionPill.isHidden = true
            onDismiss?()
        }
    }
}

// ─── Roam Helper Coordinator ─────────────────────────────────────────────────

@MainActor
final class RoamHelperApp {
    let overlay = InkOverlayWindow()
    let hud = JarvisHudWindow()
    let reticle = CursorReticleWindow()
    var selectedWindow: SCWindow?
    var pendingRegionCG: CGRect?
    var lastWindowBounds: CGRect?
    var watchTimer: Timer?
    var clickMonitor: Any?
    var escGlobalMonitor: Any?
    var escLocalMonitor: Any?
    var activeTargetRect: CGRect?

    func start() {
        hud.onRequestRegion = { [weak self] in
            self?.beginRegionSelection()
        }
        hud.onDismiss = { [weak self] in
            self?.clearAllAnnotations(emitStop: true)
        }
        installEscapeMonitors()
        hud.setState("idle", caption: "All displays ready. Ask below or in terminal.")
        watchTimer = Timer.scheduledTimer(withTimeInterval: 0.7, repeats: true) { [weak self] _ in
            Task { @MainActor in
                await self?.checkSelectedWindowLiveness()
            }
        }
        startStdioReader()
    }

    private func installEscapeMonitors() {
        escGlobalMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard event.keyCode == 53 else { return }
            Task { @MainActor in
                guard let self else { return }
                if self.overlay.isVisible || self.hud.isCaptionVisible {
                    self.clearAllAnnotations(emitStop: true)
                }
            }
        }
        escLocalMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            if event.keyCode == 53, let self, (self.overlay.isVisible || self.hud.isCaptionVisible) {
                self.clearAllAnnotations(emitStop: true)
            }
            return event
        }
    }

    private func clearAllAnnotations(emitStop: Bool) {
        overlay.hideOverlay()
        removeClickToAdvance()
        reticle.stopTracking()
        hud.setState("idle", caption: nil)
        if emitStop {
            emitRoamEvent("stop")
        }
    }

    private func beginRegionSelection() {
        let screen = activeScreenForMouse()
        let win = NSWindow(contentRect: screen.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        win.isOpaque = false
        win.backgroundColor = .clear
        win.level = .screenSaver
        win.sharingType = .none

        let view = RegionSelectorView(frame: NSRect(origin: .zero, size: screen.frame.size))
        view.onComplete = { [weak self, weak win] localRect in
            win?.orderOut(nil)
            guard let self, let lr = localRect else { return }
            let globalAppKit = NSRect(x: screen.frame.origin.x + lr.origin.x, y: screen.frame.origin.y + lr.origin.y, width: lr.width, height: lr.height)
            let h = primaryScreenHeight()
            let cgRect = CGRect(x: globalAppKit.origin.x, y: h - globalAppKit.origin.y - globalAppKit.height, width: globalAppKit.width, height: globalAppKit.height)
            self.pendingRegionCG = cgRect
            self.hud.setState("idle", caption: "Region marked (\(Int(cgRect.width))×\(Int(cgRect.height))). Ask a question!")
            emitRoamEvent("region_selected", extra: [
                "bounds": ["x": Int(cgRect.origin.x), "y": Int(cgRect.origin.y), "width": Int(cgRect.width), "height": Int(cgRect.height)]
            ])
        }
        win.contentView = view
        NSApp.activate(ignoringOtherApps: true)
        win.makeKeyAndOrderFront(nil)
        win.makeFirstResponder(view)
    }

    private func installClickToAdvance(target: CGRect) {
        removeClickToAdvance()
        activeTargetRect = target.insetBy(dx: -12, dy: -12)
        clickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown]) { [weak self] _ in
            let cgPt = appKitPointToCG(NSEvent.mouseLocation)
            Task { @MainActor in
                guard let self, let targetBox = self.activeTargetRect else { return }
                if targetBox.contains(cgPt) {
                    self.removeClickToAdvance()
                    emitRoamEvent("target_clicked")
                }
            }
        }
    }

    private func removeClickToAdvance() {
        if let m = clickMonitor {
            NSEvent.removeMonitor(m)
            clickMonitor = nil
        }
        activeTargetRect = nil
    }

    private func checkSelectedWindowLiveness() async {
        guard let win = selectedWindow, overlay.isVisible else { return }
        guard let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], win.windowID) as? [[String: Any]],
              let info = list.first,
              let boundsDict = info[kCGWindowBounds as String] as? NSDictionary,
              let currentBounds = CGRect(dictionaryRepresentation: boundsDict) else {
            overlay.hideOverlay()
            removeClickToAdvance()
            emitRoamEvent("window_invalidated", extra: ["reason": "closed"])
            return
        }
        if let prev = lastWindowBounds, prev != currentBounds {
            overlay.hideOverlay()
            removeClickToAdvance()
            lastWindowBounds = currentBounds
            emitRoamEvent("window_invalidated", extra: ["reason": "moved"])
        }
    }

    private func startStdioReader() {
        DispatchQueue.global(qos: .userInitiated).async {
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let data = trimmed.data(using: .utf8),
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let reqId = json["id"],
                      let method = json["method"] as? String else {
                    continue
                }
                let params = (json["params"] as? [String: Any]) ?? [:]
                Task { @MainActor in
                    await self.handleRequest(id: reqId, method: method, params: params)
                }
            }
            Task { @MainActor in
                NSApplication.shared.terminate(nil)
            }
        }
    }

    private func activeScreenForMouse() -> NSScreen {
        let loc = NSEvent.mouseLocation
        return NSScreen.screens.first(where: { NSMouseInRect(loc, $0.frame, false) }) ?? NSScreen.main ?? NSScreen.screens[0]
    }

    private func handleRequest(id: Any, method: String, params: [String: Any]) async {
        switch method {
        case "status":
            let sr = CGPreflightScreenCaptureAccess()
            let ax = AXIsProcessTrusted()
            let winInfo: [String: Any] = selectedWindow.map {
                [
                    "windowId": String($0.windowID),
                    "windowTitle": $0.title ?? "Untitled",
                    "appName": $0.owningApplication?.applicationName ?? "Unknown"
                ]
            } ?? [
                "windowId": "display-active",
                "windowTitle": "All Screens (Active Display)",
                "appName": NSWorkspace.shared.frontmostApplication?.localizedName ?? "macOS"
            ]
            sendResponse(id: id, result: [
                "screenRecordingGranted": sr,
                "accessibilityGranted": ax,
                "selectedWindow": winInfo
            ])

        case "set_state":
            let state = (params["state"] as? String) ?? "idle"
            let caption = params["caption"] as? String
            hud.setState(state, caption: caption)
            if state == "wait" || state == "thinking" {
                reticle.startTracking()
            } else if state == "idle" || state == "done" {
                reticle.stopTracking()
            }
            sendResponse(id: id, result: ["ok": true])

        case "pick_window":
            do {
                if !CGPreflightScreenCaptureAccess() {
                    CGRequestScreenCaptureAccess()
                }
                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                let candidates = content.windows.filter {
                    $0.windowLayer == 0 &&
                    $0.frame.width >= 120 &&
                    $0.frame.height >= 120 &&
                    $0.owningApplication?.bundleIdentifier != "com.jarvis.roam"
                }
                if candidates.isEmpty {
                    self.selectedWindow = nil
                    sendResponse(id: id, result: [
                        "windowId": "display-active",
                        "windowTitle": "All Screens (Active Display)",
                        "appName": "macOS"
                    ])
                    return
                }

                let alert = NSAlert()
                alert.messageText = "Select Scope for JARVIS Roam"
                alert.informativeText = "Choose All Screens or lock to a specific window."
                let popup = NSPopUpButton(frame: NSRect(x: 0, y: 0, width: 340, height: 26))
                popup.addItem(withTitle: "All Screens (Active Display)")
                for w in candidates {
                    let app = w.owningApplication?.applicationName ?? "App"
                    let title = (w.title?.isEmpty == false) ? w.title! : "Window \(w.windowID)"
                    popup.addItem(withTitle: "\(app) — \(String(title.prefix(50)))")
                }
                alert.accessoryView = popup
                alert.addButton(withTitle: "Select")
                alert.addButton(withTitle: "Cancel")
                NSApp.activate(ignoringOtherApps: true)
                let response = alert.runModal()
                if response == .alertFirstButtonReturn {
                    let idx = popup.indexOfSelectedItem
                    if idx == 0 {
                        self.selectedWindow = nil
                        self.lastWindowBounds = nil
                        sendResponse(id: id, result: [
                            "windowId": "display-active",
                            "windowTitle": "All Screens (Active Display)",
                            "appName": "macOS"
                        ])
                    } else {
                        let chosen = candidates[idx - 1]
                        self.selectedWindow = chosen
                        self.lastWindowBounds = chosen.frame
                        sendResponse(id: id, result: [
                            "windowId": String(chosen.windowID),
                            "windowTitle": chosen.title ?? "Untitled",
                            "appName": chosen.owningApplication?.applicationName ?? "Unknown"
                        ])
                    }
                } else {
                    sendResponse(id: id, result: ["cancelled": true])
                }
            } catch {
                sendError(id: id, message: "Window pick failed: \(error.localizedDescription)")
            }

        case "capture":
            do {
                if !CGPreflightScreenCaptureAccess() {
                    CGRequestScreenCaptureAccess()
                }
                hud.setState("capturing", caption: "Scanning screen...")

                if let win = selectedWindow {
                    let filter = SCContentFilter(desktopIndependentWindow: win)
                    let scale = NSScreen.main?.backingScaleFactor ?? 2.0
                    let config = SCStreamConfiguration()
                    config.width = Int(win.frame.width * scale)
                    config.height = Int(win.frame.height * scale)
                    config.showsCursor = false

                    let cgImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                    let rep = NSBitmapImageRep(cgImage: cgImage)
                    guard let pngData = rep.representation(using: .png, properties: [:]) else {
                        sendError(id: id, message: "PNG encoding failed")
                        return
                    }
                    let pid = win.owningApplication?.processID ?? 0
                    let ax = collectAxCandidates(pid: pid, scopeBounds: win.frame)
                    self.lastWindowBounds = win.frame

                    sendResponse(id: id, result: [
                        "capture": [
                            "captureId": UUID().uuidString,
                            "windowId": String(win.windowID),
                            "windowTitle": win.title ?? "Untitled",
                            "displayScale": Double(scale),
                            "windowBounds": [
                                "x": Int(win.frame.origin.x.rounded()),
                                "y": Int(win.frame.origin.y.rounded()),
                                "width": Int(win.frame.width.rounded()),
                                "height": Int(win.frame.height.rounded())
                            ],
                            "imageWidth": cgImage.width,
                            "imageHeight": cgImage.height,
                            "capturedAt": Int(Date().timeIntervalSince1970 * 1000)
                        ],
                        "axCandidates": ax,
                        "imageBase64": pngData.base64EncodedString()
                    ])
                    return
                }

                let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
                let activeScreen = activeScreenForMouse()
                let displayId = (activeScreen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value
                let scDisplay = content.displays.first(where: { $0.displayID == displayId }) ?? content.displays.first
                guard let display = scDisplay else {
                    sendError(id: id, message: "No active display found for capture")
                    return
                }

                let excludedApps = content.applications.filter { $0.bundleIdentifier == "com.jarvis.roam" }
                let filter = SCContentFilter(display: display, excludingApplications: excludedApps, exceptingWindows: [])
                let scale = activeScreen.backingScaleFactor
                let config = SCStreamConfiguration()
                config.width = Int(CGFloat(display.width) * scale)
                config.height = Int(CGFloat(display.height) * scale)
                config.showsCursor = false

                var cgImage = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: config)
                var effectiveBounds = display.frame
                var titleSuffix = NSWorkspace.shared.frontmostApplication?.localizedName ?? "Desktop"

                if let region = pendingRegionCG {
                    pendingRegionCG = nil
                    let relX = (region.origin.x - display.frame.origin.x) * scale
                    let relY = (region.origin.y - display.frame.origin.y) * scale
                    let cropRect = CGRect(x: max(0, relX), y: max(0, relY), width: region.width * scale, height: region.height * scale)
                    if let cropped = cgImage.cropping(to: cropRect) {
                        cgImage = cropped
                        effectiveBounds = region
                        titleSuffix = "Selected Region"
                    }
                }

                let rep = NSBitmapImageRep(cgImage: cgImage)
                guard let pngData = rep.representation(using: .png, properties: [:]) else {
                    sendError(id: id, message: "PNG encoding failed")
                    return
                }

                let frontApp = NSWorkspace.shared.frontmostApplication
                let frontPid = (frontApp?.bundleIdentifier == "com.jarvis.roam") ? 0 : (frontApp?.processIdentifier ?? 0)
                let ax = collectAxCandidates(pid: frontPid, scopeBounds: effectiveBounds)

                sendResponse(id: id, result: [
                    "capture": [
                        "captureId": UUID().uuidString,
                        "windowId": "display-\(display.displayID)",
                        "windowTitle": "All Screens (\(titleSuffix))",
                        "displayScale": Double(scale),
                        "windowBounds": [
                            "x": Int(effectiveBounds.origin.x.rounded()),
                            "y": Int(effectiveBounds.origin.y.rounded()),
                            "width": Int(effectiveBounds.width.rounded()),
                            "height": Int(effectiveBounds.height.rounded())
                        ],
                        "imageWidth": cgImage.width,
                        "imageHeight": cgImage.height,
                        "capturedAt": Int(Date().timeIntervalSince1970 * 1000)
                    ],
                    "axCandidates": ax,
                    "imageBase64": pngData.base64EncodedString()
                ])
            } catch {
                hud.setState("idle", caption: "Screen capture needs permission. Click Grant Screen.")
                sendError(id: id, message: "Capture failed: \(error.localizedDescription)")
            }

        case "show_overlay":
            let caption = (params["caption"] as? String) ?? ""
            let state = (params["state"] as? String) ?? "wait"
            let annotations = (params["annotations"] as? [[String: Any]]) ?? []
            hud.setState(state, caption: caption)

            var hlRect: CGRect?
            var hlLabel: String?
            if let hl = params["highlight"] as? [String: Any],
               let x = hl["x"] as? Double,
               let y = hl["y"] as? Double,
               let w = hl["width"] as? Double,
               let h = hl["height"] as? Double {
                hlRect = CGRect(x: x, y: y, width: w, height: h)
                hlLabel = (hl["label"] as? String) ?? "Target"
            }

            overlay.show(screenRect: hlRect, label: hlLabel, annotations: annotations)

            if state == "wait", let target = hlRect {
                installClickToAdvance(target: target)
                reticle.startTracking()
            } else {
                removeClickToAdvance()
                if state == "done" { reticle.stopTracking() }
            }
            sendResponse(id: id, result: ["ok": true])

        case "clear_overlay":
            overlay.hideOverlay()
            removeClickToAdvance()
            reticle.stopTracking()
            hud.setState("idle", caption: "All displays ready. Ask below or in terminal.")
            sendResponse(id: id, result: ["ok": true])

        case "exit":
            overlay.hideOverlay()
            removeClickToAdvance()
            reticle.stopTracking()
            hud.orderOut(nil)
            sendResponse(id: id, result: ["ok": true])
            NSApplication.shared.terminate(nil)

        default:
            sendError(id: id, message: "Unknown method: \(method)")
        }
    }
}

// ─── Entrypoint ──────────────────────────────────────────────────────────────

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
var retainedHelper: RoamHelperApp?
MainActor.assumeIsolated {
    let helper = RoamHelperApp()
    retainedHelper = helper
    helper.start()
}
app.run()
