import UIKit
import WebKit

/// Computes its label on every accessibility read, so a tree carries the time it was read.
final class StampView: UIView {
  private var reads = 0
  override var accessibilityLabel: String? {
    get {
      reads += 1
      return String(format: "stamp:%.3f#%d", Date().timeIntervalSince1970 * 1000, reads)
    }
    set {}
  }
}

/// Scenes are chosen by launch arguments: `-scene <controls|web|alert> -rows <n>`.
final class FixtureController: UIViewController {
  private let content = UIView()
  private let taps = UILabel()
  private var count = 0

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .white
    content.frame = view.bounds
    content.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(content)
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    let arguments = UserDefaults.standard
    show(arguments.string(forKey: "scene") ?? "controls", rows: arguments.object(forKey: "rows") == nil ? 20 : max(0, arguments.integer(forKey: "rows")))
  }

  private func show(_ scene: String, rows: Int) {
    add(StampView(), "stamp", CGRect(x: 20, y: 70, width: 300, height: 20)).isAccessibilityElement = true
    taps.text = "taps-0"
    _ = add(taps, "taps", CGRect(x: 20, y: 95, width: 300, height: 20))
    switch scene {
    case "web": web()
    case "alert": alert()
    default: controls(rows: rows)
    }
  }

  private func add(_ item: UIView, _ id: String, _ frame: CGRect) -> UIView {
    item.accessibilityIdentifier = id
    item.frame = frame
    content.addSubview(item)
    return item
  }

  private func button(_ title: String, _ id: String, _ frame: CGRect) -> UIButton {
    let button = UIButton(type: .custom)
    button.setTitle(title, for: .normal)
    button.backgroundColor = .systemBlue
    button.addAction(UIAction { [weak self] _ in
      guard let self else { return }
      count += 1
      taps.text = "taps-\(count)"
    }, for: .touchUpInside)
    _ = add(button, id, frame)
    return button
  }

  private func controls(rows: Int) {
    _ = button("Plain", "plain", CGRect(x: 20, y: 125, width: 120, height: 44))
    _ = button("Disabled", "disabled", CGRect(x: 160, y: 125, width: 120, height: 44)).isEnabled = false
    _ = button("Twin", "twin", CGRect(x: 20, y: 180, width: 120, height: 44))
    _ = button("Twin", "twin", CGRect(x: 160, y: 180, width: 120, height: 44))
    // Two covers over a button: one accessibility can see, one it cannot.
    _ = button("Under seen", "under-seen", CGRect(x: 20, y: 235, width: 120, height: 44))
    let seen = add(UIView(), "cover-seen", CGRect(x: 20, y: 235, width: 120, height: 44))
    seen.isAccessibilityElement = true
    seen.accessibilityLabel = "Cover"
    seen.backgroundColor = .systemRed
    _ = button("Under unseen", "under-unseen", CGRect(x: 160, y: 235, width: 120, height: 44))
    let unseen = UIView(frame: CGRect(x: 160, y: 235, width: 120, height: 44))
    unseen.backgroundColor = .systemOrange
    content.addSubview(unseen)
    let field = UITextField()
    field.placeholder = "Type here"
    field.borderStyle = .roundedRect
    field.autocorrectionType = .no
    _ = add(field, "field", CGRect(x: 20, y: 290, width: 260, height: 40))
    let toggle = UISwitch()
    toggle.isOn = true
    _ = add(toggle, "toggle", CGRect(x: 300, y: 295, width: 51, height: 31))
    let scroll = UIScrollView()
    _ = add(scroll, "list", CGRect(x: 0, y: 340, width: view.bounds.width, height: view.bounds.height - 340))
    for index in 0..<rows {
      let row = UILabel(frame: CGRect(x: 20, y: CGFloat(index) * 44, width: 300, height: 44))
      row.text = "Row \(index)"
      row.accessibilityIdentifier = "row-\(index)"
      scroll.addSubview(row)
    }
    scroll.contentSize = CGSize(width: view.bounds.width, height: CGFloat(rows) * 44)
  }

  private func web() {
    let web = WKWebView()
    _ = add(web, "web", CGRect(x: 0, y: 130, width: view.bounds.width, height: 400))
    web.loadHTMLString(
      "<meta name=viewport content='width=device-width'><h1>Page title</h1><button>Web button</button>",
      baseURL: nil)
  }

  private func alert() {
    let alert = UIAlertController(title: "Fixture alert", message: "Body", preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "OK", style: .default))
    present(alert, animated: false)
  }
}

final class SceneDelegate: UIResponder, UIWindowSceneDelegate {
  var window: UIWindow?
  private let controller = FixtureController()
  func scene(_ scene: UIScene, willConnectTo _: UISceneSession, options _: UIScene.ConnectionOptions) {
    guard let scene = scene as? UIWindowScene else { return }
    window = UIWindow(windowScene: scene)
    window?.rootViewController = controller
    window?.makeKeyAndVisible()
  }
}

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {}
