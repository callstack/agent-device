// UIKit, SwiftUI and WebKit surfaces whose app code acts at the end of a drag. The harness serves
// /control and takes /event on the loopback interface, as for the React Native app.
import SwiftUI
import UIKit
import WebKit

let server = "http://127.0.0.1:48747"
let rowHeight: CGFloat = 58, commitPt: CGFloat = 120, snapPt: CGFloat = 290

struct Control: Decodable {
  var serial = 0
  var screen = "list"
  var offset: Double?
  var mainBlockMs: Double?
  var blockAtMs: Double?
  /// Each new row holds the main thread this long.
  var rowMs: Double?
  /// The main thread is held this long in every 60 ms, from before the touch on.
  var steadyMs: Double?
  /// Starts that rhythm anew this long after touch-down, so that its phase is known.
  var steadyPhaseMs: Double?
  /// One stall of the main thread, `down`: as the finger lands, `progress`: once it travelled `freezeAtPt`,
  /// `time`: `freezeAfterMs` after the app handled the touch-down, wherever the finger is then.
  var freezeMs: Double?
  var freezeOn: String?
  var freezeAtPt: Double?
  var freezeAfterMs: Double?
}

/// Where the harness taps right after a scroll.
let tapPoint = CGPoint(x: 210, y: 480)
/// The clock of touch timestamps.
func stamp() -> Double { ProcessInfo.processInfo.systemUptime * 1000 }

enum Link {
  private static let sending = DispatchQueue(label: "events")
  static func post(_ event: String, _ fields: [String: Any] = [:]) {
    var body = fields
    body["event"] = event
    body["pid"] = ProcessInfo.processInfo.processIdentifier
    body["time"] = Date().timeIntervalSince1970 * 1000
    let data = try! JSONSerialization.data(withJSONObject: body)
    // One request at a time keeps the callback order.
    sending.async {
      var request = URLRequest(url: URL(string: "\(server)/event")!)
      request.httpMethod = "POST"
      request.httpBody = data
      let sent = DispatchSemaphore(value: 0)
      URLSession.shared.dataTask(with: request) { _, _, _ in sent.signal() }.resume()
      _ = sent.wait(timeout: .now() + 2)
    }
  }
  static func callback(_ name: String, _ fields: [String: Any] = [:]) { post("callback", fields.merging(["name": name]) { $1 }) }
  static func act(_ name: String, _ fields: [String: Any] = [:]) { post("action", fields.merging(["name": name]) { $1 }) }

  static func follow(_ apply: @escaping (Control) -> Void) {
    Thread.detachNewThread {
      var seen = 0
      while true {
        guard let data = try? Data(contentsOf: URL(string: "\(server)/control?after=\(seen)")!),
          let control = try? JSONDecoder().decode(Control.self, from: data) else {
          Thread.sleep(forTimeInterval: 0.1)
          continue
        }
        seen = control.serial
        DispatchQueue.main.async { apply(control) }
      }
    }
  }
}

/// Reports when a list starts and stops moving, and which rows are fully on screen.
final class ListReporter {
  static weak var current: ListReporter?
  private weak var list: UIScrollView?
  private var observation: NSKeyValueObservation?
  private var moving = false, movedAt = 0.0
  /// How far the list was pulled past its top: when, and to which offset.
  private var pull: [[Double]] = []
  private var timer: Timer?

  init(_ list: UIScrollView) {
    self.list = list
    observation = list.observe(\.contentOffset) { [weak self] _, _ in self?.moved() }
    ListReporter.current = self
  }
  deinit { timer?.invalidate() }

  private func moved() {
    movedAt = Date().timeIntervalSince1970 * 1000
    if let y = list?.contentOffset.y, y < 0 { pull.append([stamp(), y]) }
    guard !moving else { return }
    moving = true
    Link.post("moving")
    let timer = Timer(timeInterval: 0.02, repeats: true) { [weak self] timer in
      guard let self, let list = self.list else { return timer.invalidate() }
      guard !list.isTracking, !list.isDecelerating, Date().timeIntervalSince1970 * 1000 - self.movedAt >= 150 else { return }
      timer.invalidate()
      self.moving = false
      Link.post("settled", self.position().merging(["movedAt": self.movedAt, "pull": self.pull, "holds": EffectsWindow.holds]) { $1 })
      self.pull = []
    }
    RunLoop.main.add(timer, forMode: .common)
    self.timer = timer
  }

  func position() -> [String: Any] {
    guard let list else { return [:] }
    let shown = CGRect(origin: list.contentOffset, size: list.bounds.size).inset(by: list.adjustedContentInset).insetBy(dx: 0, dy: -0.5)
    let table = list as? UITableView, collection = list as? UICollectionView
    let paths = table?.indexPathsForVisibleRows ?? collection?.indexPathsForVisibleItems ?? []
    let rows = paths.filter { path in
      guard let frame = table?.rectForRow(at: path) ?? collection?.layoutAttributesForItem(at: path)?.frame else { return false }
      return frame.minY >= shown.minY && frame.maxY <= shown.maxY
    }.map(\.item).sorted()
    let point = list.convert(tapPoint, from: nil)
    let under = table?.indexPathForRow(at: point) ?? collection?.indexPathForItem(at: point)
    var fields: [String: Any] = ["offset": list.contentOffset.y]
    if let first = rows.first, let last = rows.last { fields["first"] = first; fields["last"] = last }
    if let under { fields["tapRow"] = under.item }
    return fields
  }
}

struct SwiftUIList: View {
  let control: Control
  var body: some View {
    List(0..<300, id: \.self) { index in
      Button { Link.post("row", ["row": index]) } label: {
        Text("Row \(index)").frame(maxWidth: .infinity, minHeight: rowHeight, maxHeight: rowHeight, alignment: .leading).contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .accessibilityIdentifier("row-\(index)")
      .listRowInsets(EdgeInsets())
      .listRowSeparator(.hidden)
    }
    .listStyle(.plain)
  }
}

final class SwiftUIListScreen: UIHostingController<SwiftUIList> {
  private var reporter: ListReporter?
  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    view.layoutIfNeeded()
    var stack: [UIView] = [view]
    while let next = stack.popLast() {
      stack.append(contentsOf: next.subviews)
      guard let list = next as? UICollectionView else { continue }
      list.contentOffset.y = rootView.control.offset ?? 0
      reporter = ListReporter(list)
      return
    }
  }
}

class ListScreen: UITableViewController {
  let control: Control
  private var reporter: ListReporter?
  init(control: Control) {
    self.control = control
    super.init(style: .plain)
  }
  required init?(coder: NSCoder) { fatalError() }

  override func viewDidLoad() {
    super.viewDidLoad()
    tableView.rowHeight = rowHeight
    tableView.estimatedRowHeight = 0
    tableView.contentInsetAdjustmentBehavior = .never
    tableView.register(UITableViewCell.self, forCellReuseIdentifier: "row")
  }
  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    tableView.contentOffset.y = control.offset ?? 0
    reporter = ListReporter(tableView)
  }
  override func tableView(_ view: UITableView, numberOfRowsInSection section: Int) -> Int { 300 }
  override func tableView(_ view: UITableView, cellForRowAt path: IndexPath) -> UITableViewCell {
    if let ms = control.rowMs { Thread.sleep(forTimeInterval: ms / 1000) }
    let cell = view.dequeueReusableCell(withIdentifier: "row", for: path)
    cell.textLabel?.text = "Row \(path.row)"
    cell.accessibilityIdentifier = "row-\(path.row)"
    return cell
  }
  override func tableView(_ view: UITableView, didSelectRowAt path: IndexPath) {
    Link.post("row", ["row": path.row, "offset": view.contentOffset.y])
    view.deselectRow(at: path, animated: false)
  }
  override func scrollViewWillBeginDragging(_ view: UIScrollView) { Link.callback("willBeginDragging") }
  override func scrollViewWillEndDragging(_ view: UIScrollView, withVelocity velocity: CGPoint, targetContentOffset target: UnsafeMutablePointer<CGPoint>) {
    Link.callback("willEndDragging", ["velocity": velocity.y])
  }
  override func scrollViewDidEndDragging(_ view: UIScrollView, willDecelerate: Bool) {
    Link.callback("didEndDragging", ["willDecelerate": willDecelerate])
  }
  override func scrollViewDidEndDecelerating(_ view: UIScrollView) { Link.callback("didEndDecelerating") }
}

final class EndDragScreen: ListScreen {
  override func scrollViewDidEndDragging(_ view: UIScrollView, willDecelerate: Bool) {
    super.scrollViewDidEndDragging(view, willDecelerate: willDecelerate)
    Link.act("end-drag")
  }
}

final class RefreshScreen: ListScreen {
  override func viewDidLoad() {
    super.viewDidLoad()
    refreshControl = UIRefreshControl()
    refreshControl?.addAction(UIAction { [weak self] _ in
      // The control decides this while the finger still pulls, or never.
      Link.act("refresh", ["offset": self?.tableView.contentOffset.y ?? 0, "stamp": stamp(), "tracking": self?.tableView.isTracking ?? false])
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
        self?.refreshControl?.endRefreshing()
        Link.post("refreshed")
      }
    }, for: .valueChanged)
  }
}

final class SnapScreen: ListScreen {
  override func scrollViewWillEndDragging(_ view: UIScrollView, withVelocity velocity: CGPoint, targetContentOffset target: UnsafeMutablePointer<CGPoint>) {
    super.scrollViewWillEndDragging(view, withVelocity: velocity, targetContentOffset: target)
    target.pointee.y = (target.pointee.y / snapPt).rounded() * snapPt
  }
}

final class PagingScreen: ListScreen {
  override func viewDidLoad() {
    super.viewDidLoad()
    tableView.isPagingEnabled = true
  }
  override func scrollViewDidEndDecelerating(_ view: UIScrollView) {
    super.scrollViewDidEndDecelerating(view)
    Link.act("page")
  }
}

final class PanScreen: UIViewController {
  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemTeal
    view.addGestureRecognizer(UIPanGestureRecognizer(target: self, action: #selector(pan)))
  }
  @objc private func pan(_ pan: UIPanGestureRecognizer) {
    let y = pan.translation(in: view).y
    switch pan.state {
    case .began: Link.callback("began")
    case .ended:
      Link.callback("ended", ["dy": y])
      Link.act(abs(y) > commitPt ? "commit" : "rollback")
    case .cancelled, .failed:
      Link.callback("cancelled", ["dy": y])
      Link.act("rollback")
    default: break
    }
  }
}

struct SwiftUIDrag: View {
  @GestureState private var active = false
  @State private var ended = false
  var body: some View {
    Color.orange
      .gesture(
        DragGesture()
          .updating($active) { _, active, _ in active = true }
          .onEnded { value in
            ended = true
            Link.callback("onEnded", ["dy": value.translation.height])
            Link.act(abs(value.translation.height) > commitPt ? "commit" : "rollback")
          }
      )
      .onChange(of: active) { _, active in
        Link.callback(active ? "gestureState active" : "gestureState reset")
        // SwiftUI does not call onEnded for a cancelled gesture. Only the state resets.
        if active { ended = false }
        if !active { DispatchQueue.main.async { if !ended { Link.act("rollback") } } }
      }
      .ignoresSafeArea()
  }
}

final class WebScreen: UIViewController, WKScriptMessageHandler, WKNavigationDelegate {
  let control: Control
  init(control: Control) {
    self.control = control
    super.init(nibName: nil, bundle: nil)
  }
  required init?(coder: NSCoder) { fatalError() }

  override func loadView() {
    let configuration = WKWebViewConfiguration()
    configuration.userContentController.add(self, name: "effects")
    let web = WKWebView(frame: .zero, configuration: configuration)
    web.scrollView.contentInsetAdjustmentBehavior = .never
    web.navigationDelegate = self
    web.loadHTMLString(control.screen == "web-drag" ? Self.drag : Self.list(offset: control.offset ?? 0), baseURL: nil)
    view = web
  }
  func webView(_ view: WKWebView, didFinish navigation: WKNavigation!) {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { Link.post("ready", ["serial": self.control.serial]) }
  }
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    guard var body = message.body as? [String: Any], let event = body.removeValue(forKey: "event") as? String else { return }
    Link.post(event, body)
  }

  private static let head = """
    <!doctype html><meta name=viewport content="width=device-width,initial-scale=1">
    <style>body{margin:0;font:17px system-ui}div.row{height:58px;box-sizing:border-box;border-bottom:1px solid #ddd;padding:18px}</style>
    <script>const post=(event,more={})=>webkit.messageHandlers.effects.postMessage({event,...more});
    const callback=(name,more={})=>post('callback',{name,...more}),act=name=>post('action',{name});</script>
    """
  private static func list(offset: Double) -> String {
    head + """
      <body><script>
      for(let i=0;i<300;i++){const row=document.createElement('div');row.className='row';row.textContent='Row '+i;
        row.onclick=()=>post('row',{row:i,offset:scrollY});document.body.append(row)}
      scrollTo(0,\(offset));
      addEventListener('touchstart',()=>callback('touchstart'),{passive:true});
      addEventListener('touchend',()=>{callback('touchend');act('touchend')});
      addEventListener('touchcancel',()=>callback('touchcancel'));
      addEventListener('scrollend',()=>callback('scrollend'));
      let timer;addEventListener('scroll',()=>{clearTimeout(timer);timer=setTimeout(()=>post('settled',{offset:scrollY}),200)});
      </script>
      """
  }
  private static let drag = head + """
    <body style="height:100vh;touch-action:none;background:#fde"><script>
    let from;addEventListener('pointerdown',e=>{from=e.clientY;callback('pointerdown')});
    addEventListener('pointerup',e=>{callback('pointerup');act(Math.abs(e.clientY-from)>120?'commit':'rollback')});
    addEventListener('pointercancel',()=>{callback('pointercancel');act('rollback')});
    addEventListener('touchmove',e=>e.preventDefault(),{passive:false});
    </script>
    """
}

final class EffectsWindow: UIWindow {
  var control = Control() {
    didSet {
      steady?.invalidate()
      steady = control.steadyMs.map { ms in
        let timer = Timer(timeInterval: 0.06, repeats: true) { _ in
          let from = stamp()
          Thread.sleep(forTimeInterval: ms / 1000)
          EffectsWindow.holds.append([from, stamp()])
        }
        RunLoop.main.add(timer, forMode: .common)
        return timer
      }
    }
  }
  private var steady: Timer?
  /// When the rhythm held the main thread since the last touch-down.
  static var holds: [[Double]] = []
  override func sendEvent(_ event: UIEvent) {
    if event.type == .touches, let touch = event.allTouches?.first {
      if touch.phase == .moved { moves += 1 }
      if touch.phase == .began { holdMainThread() }
      if touch.phase == .began || touch.phase == .ended || touch.phase == .cancelled {
        let phase = touch.phase == .began ? "down" : touch.phase == .ended ? "up" : "cancel"
        let place = ListReporter.current?.position() ?? [:]
        Link.post("touch", place.merging(["phase": phase, "stamp": touch.timestamp * 1000, "y": touch.location(in: self).y, "moves": moves]) { $1 })
      }
      if touch.phase == .began {
        fromY = touch.location(in: self).y
        moves = 0
        Self.holds = []
        if let phase = control.steadyPhaseMs { steady?.fireDate = Date(timeIntervalSinceNow: phase / 1000) }
      }
    }
    super.sendEvent(event)
    if event.type == .touches, let touch = event.allTouches?.first { freeze(at: touch) }
  }
  private var fromY: CGFloat = 0
  private var moves = 0
  /// Stalls right after the app handled the event that triggers it, and reports the exact time of it.
  private func freeze(at touch: UITouch) {
    guard let ms = control.freezeMs, ms > 0 else { return }
    let travelled = abs(touch.location(in: self).y - fromY)
    if control.freezeOn == "time" {
      guard touch.phase == .began else { return }
      control = { var held = control; held.freezeMs = 0; return held }()
      let timer = Timer(timeInterval: (control.freezeAfterMs ?? 0) / 1000, repeats: false) { _ in Self.stall(ms, travelled: -1) }
      return RunLoop.main.add(timer, forMode: .common)
    }
    guard control.freezeOn == "down" ? touch.phase == .began : touch.phase == .moved && travelled >= control.freezeAtPt ?? 0 else { return }
    control = { var held = control; held.freezeMs = 0; return held }()
    Self.stall(ms, travelled: travelled)
  }
  private static func stall(_ ms: Double, travelled: CGFloat) {
    let from = stamp()
    Thread.sleep(forTimeInterval: ms / 1000)
    Link.post("freeze", ["from": from, "to": stamp(), "travelled": travelled])
  }
  private func holdMainThread() {
    guard let ms = control.mainBlockMs, ms > 0 else { return }
    control = { var held = control; held.mainBlockMs = 0; return held }()
    let after = (control.blockAtMs ?? 0) / 1000
    DispatchQueue.main.asyncAfter(deadline: .now() + after) { Thread.sleep(forTimeInterval: ms / 1000) }
  }
}

final class EffectsScene: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
    let window = EffectsWindow(windowScene: scene as! UIWindowScene)
    window.rootViewController = UIViewController()
    window.makeKeyAndVisible()
    self.window = window
    Link.follow { control in
      window.control = control
      let isWeb = control.screen.hasPrefix("web")
      window.rootViewController =
        switch control.screen {
        case "swiftui-list": SwiftUIListScreen(rootView: SwiftUIList(control: control))
        case "refresh": RefreshScreen(control: control)
        case "snap": SnapScreen(control: control)
        case "paging": PagingScreen(control: control)
        case "pan": PanScreen()
        case "swiftui-drag": UIHostingController(rootView: SwiftUIDrag())
        case "web-list", "web-drag": WebScreen(control: control)
        default: EndDragScreen(control: control)
        }
      if !isWeb {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) {
          let shown = ListReporter.current?.position() ?? [:]
          Link.post("ready", shown.merging(["serial": control.serial]) { $1 })
        }
      }
    }
  }
}

@main
final class EffectsApp: UIResponder, UIApplicationDelegate {}
