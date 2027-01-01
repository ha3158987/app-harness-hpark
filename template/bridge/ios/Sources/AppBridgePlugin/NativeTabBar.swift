import Capacitor
import UIKit

/**
 * 시스템 탭 바 (setTabBar · setTabBarHidden · 이벤트 tabSelected).
 *
 * 웹이 그리는 탭 바 대신 iOS 의 UITabBar 를 WebView 위에 얹는다. iOS 26+ 에서는 시스템이 알아서
 * 유리(Liquid Glass) 모양과 누르기·끌기 모션을 그린다 — 웹으로 흉내 낼 수 없는 부분이라 네이티브가 맡는다.
 *
 *  - 탭의 **내용은 웹이 그대로 그린다.** 이 탭 바는 어느 탭을 골랐는지만 웹에 알려 준다(tabSelected { id }).
 *  - WebView 는 줄이지 않는다(탭 바 뒤로 내용이 비쳐 보여야 유리가 산다). 웹은 돌려받은 height 만큼 아래를 비운다.
 *  - 시트·안내처럼 화면을 덮는 것이 뜨면 웹이 setTabBarHidden 으로 감춘다(네이티브 뷰는 웹 위에 있어 가릴 수 없다).
 *  - 키보드가 올라오면 스스로 숨는다.
 */
final class NativeTabBar: NSObject, UITabBarDelegate {
    struct Item {
        let id: String
        let title: String
        let symbol: String?
    }

    private let bar = UITabBar()
    private var ids: [String] = []
    private var wantedHidden = false
    private var keyboardUp = false
    private weak var host: UIView?
    var onSelect: ((String) -> Void)?

    override init() {
        super.init()
        bar.delegate = self
        bar.translatesAutoresizingMaskIntoConstraints = false
        let nc = NotificationCenter.default
        nc.addObserver(self, selector: #selector(keyboardWillShow), name: UIResponder.keyboardWillShowNotification, object: nil)
        nc.addObserver(self, selector: #selector(keyboardWillHide), name: UIResponder.keyboardWillHideNotification, object: nil)
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    /// 탭 바를 host 맨 아래에 붙인다(이미 붙어 있으면 그대로).
    func attach(to host: UIView) {
        guard bar.superview !== host else { return }
        bar.removeFromSuperview()
        self.host = host
        host.addSubview(bar)
        NSLayoutConstraint.activate([
            bar.leadingAnchor.constraint(equalTo: host.leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: host.trailingAnchor),
            bar.bottomAnchor.constraint(equalTo: host.bottomAnchor)
        ])
    }

    /// appearance: "light" · "dark" 면 그 모드로 고정(앱이 자체 화면 모드를 가질 때), 그 밖에는 시스템을 따른다.
    func update(items: [Item], selected: String?, tint: UIColor?, appearance: String?) {
        switch appearance {
        case "light": bar.overrideUserInterfaceStyle = .light
        case "dark": bar.overrideUserInterfaceStyle = .dark
        default: bar.overrideUserInterfaceStyle = .unspecified
        }
        // 같은 탭 구성이면 항목을 다시 만들지 않는다(고른 탭만 옮긴다 — 다시 만들면 모션이 끊긴다).
        if ids != items.map({ $0.id }) || titles() != items.map({ $0.title }) {
            ids = items.map { $0.id }
            bar.items = items.enumerated().map { index, item in
                let image = item.symbol.flatMap { UIImage(systemName: $0) }
                return UITabBarItem(title: item.title, image: image, tag: index)
            }
        }
        if let tint = tint { bar.tintColor = tint }
        if let selected = selected, let index = ids.firstIndex(of: selected) {
            bar.selectedItem = bar.items?[index]
        }
    }

    func setHidden(_ hidden: Bool, animated: Bool) {
        wantedHidden = hidden
        apply(animated: animated)
    }

    /// 화면 아래에서 탭 바가 차지하는 높이(pt, 홈 막대 영역 포함). 웹이 이만큼 아래를 비운다.
    func height() -> CGFloat {
        host?.layoutIfNeeded()
        return bar.frame.height > 0 ? bar.frame.height : bar.sizeThatFits(.zero).height
    }

    private func titles() -> [String] {
        return (bar.items ?? []).map { $0.title ?? "" }
    }

    private func apply(animated: Bool) {
        let hide = wantedHidden || keyboardUp
        let change = {
            self.bar.alpha = hide ? 0 : 1
            self.bar.transform = hide ? CGAffineTransform(translationX: 0, y: 24) : .identity
        }
        bar.isUserInteractionEnabled = !hide
        if animated {
            UIView.animate(withDuration: 0.22, delay: 0, options: [.beginFromCurrentState, .curveEaseOut], animations: change)
        } else {
            change()
        }
    }

    @objc private func keyboardWillShow() {
        keyboardUp = true
        apply(animated: true)
    }

    @objc private func keyboardWillHide() {
        keyboardUp = false
        apply(animated: true)
    }

    func tabBar(_ tabBar: UITabBar, didSelect item: UITabBarItem) {
        guard item.tag >= 0, item.tag < ids.count else { return }
        onSelect?(ids[item.tag])
    }

    /// "#rrggbb" → UIColor. 형식이 다르면 nil.
    static func color(hex: String?) -> UIColor? {
        guard var s = hex?.trimmingCharacters(in: .whitespaces), !s.isEmpty else { return nil }
        if s.hasPrefix("#") { s.removeFirst() }
        guard s.count == 6, let v = UInt32(s, radix: 16) else { return nil }
        return UIColor(red: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255,
                       blue: CGFloat(v & 0xff) / 255, alpha: 1)
    }
}
