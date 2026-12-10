import AppKit
import Foundation

private let transient = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")
private let concealed = NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType")
private let binary = NSPasteboard.PasteboardType("example.dictation.fixture")

private final class FixtureBoard: DictationPasteboard {
    var changeCount = 0
    var pasteboardItems: [NSPasteboardItem]? = []
    var history: [String] = []
    var competingCopy: NSPasteboardItem?
    var failNextWrite = false
    var types: [NSPasteboard.PasteboardType]? { pasteboardItems?.flatMap(\.types) }
    func prepareForNewContents(with options: NSPasteboard.ContentsOptions) -> Int {
        precondition(options.contains(.currentHostOnly))
        pasteboardItems = []; changeCount += 1
        return changeCount
    }
    func setString(_ string: String, forType type: NSPasteboard.PasteboardType) -> Bool {
        let item = NSPasteboardItem()
        return item.setString(string, forType: type) && writeObjects([item])
    }
    func writeObjects(_ objects: [any NSPasteboardWriting]) -> Bool {
        if failNextWrite { failNextWrite = false; return false }
        pasteboardItems = objects as? [NSPasteboardItem]
        if let competingCopy {
            pasteboardItems = [competingCopy]; changeCount += 1; self.competingCopy = nil
        }
        // A local clipboard manager sees the public string unless an exclusion marker accompanies it.
        if let item = pasteboardItems?.first, !item.types.contains(transient), !item.types.contains(concealed),
           let text = item.string(forType: .string) { history.append(text) }
        return pasteboardItems != nil
    }
}

@main struct ClipboardTests {
    static func item(_ text: String) -> NSPasteboardItem {
        let item = NSPasteboardItem()
        precondition(item.setString(text, forType: .string))
        return item
    }

    static func deliveries(_ board: some DictationPasteboard) {
        for (initial, automatic, accepts, status) in [
            (DictationTarget.editable, true, true, DictationClipboardStatus.pasted),
            (.editable, true, false, .copied), (.copyOnly, true, false, .copied), (.editable, false, false, .copied)
        ] {
            _ = board.prepareForNewContents(with: .currentHostOnly)
            precondition(board.writeObjects([item("old")]))
            var presses = 0
            let result = withDictationClipboard(board, text: "new", automatic: automatic, target: { initial }, approve: { willPaste in
                precondition(willPaste == (automatic && initial == .editable))
                precondition(board.pasteboardItems?.first?.string(forType: .string) == "old")
                return true
            }, paste: {
                presses += 1
                precondition(board.pasteboardItems?.first?.string(forType: .string) == "new")
                return accepts
            })
            precondition(result == status && presses == (automatic && initial == .editable ? 1 : 0))
            let entry = board.pasteboardItems!.first!
            precondition(entry.string(forType: .string) == "new" && !entry.types.contains(transient) && !entry.types.contains(concealed))
        }
    }

    static func main() {
        for trusted in [false, true] {
            let secure = DictationTarget.classify(secureInput: true, trusted: trusted) { preconditionFailure() }
            precondition(secure == .protected && !secure.allowsSound)
        }
        precondition(DictationTarget.classify(secureInput: false, trusted: false) { preconditionFailure() } == .copyOnly)
        precondition(DictationTarget.classify(secureInput: false, trusted: true) { nil } == .editable)
        precondition(DictationTarget.classify(secureInput: false, trusted: true) { .copyOnly } == .copyOnly)
        for role in [kAXTextFieldRole, kAXTextAreaRole] {
            let secure = DictationTarget.classify(secureInput: false, trusted: true) {
                .control(role: role, subrole: kAXSecureTextFieldSubrole) { preconditionFailure() }
            }
            precondition(secure == .protected && !secure.allowsSound)
            precondition(DictationTarget.control(role: role, subrole: nil) { true } == .editable)
            precondition(DictationTarget.control(role: role, subrole: nil) { false } == .copyOnly)
        }
        precondition(DictationTarget.editable.allowsSound && DictationTarget.copyOnly.allowsSound)
        for role in [kAXGroupRole, kAXTextFieldRole, kAXTextAreaRole, "AXUnknown"] {
            precondition(DictationTarget.control(role: role, subrole: nil) { nil } == nil)
        }
        for role in [kAXButtonRole, kAXCheckBoxRole, kAXStaticTextRole] {
            precondition(DictationTarget.control(role: role, subrole: nil) { nil } == .copyOnly)
        }
        precondition(DictationTarget.control(role: kAXSecureTextFieldSubrole, subrole: nil) { preconditionFailure() } == .protected)

        let board = FixtureBoard()
        deliveries(board)
        precondition(board.history == ["old", "new", "old", "new", "old", "new", "old", "new"])
        // A successful paste no longer depends on duplicating the contents it is deliberately replacing.
        board.pasteboardItems = nil
        let unsnapshottable = withDictationClipboard(board, text: "new", automatic: true, target: { .editable },
                                                     approve: { $0 }, paste: { true })
        precondition(unsnapshottable == .pasted && board.history.last == "new")

        let longText = String(repeating: "Résumé — a long fixture 🍋.\n", count: 240)
        precondition(longText.count >= 5_000)
        for focus in [DictationTarget.editable, .copyOnly] {
            let destination = FixtureBoard()
            let result = withDictationClipboard(destination, text: longText, automatic: true, target: { focus },
                approve: { $0 == (focus == .editable) }, paste: { false })
            precondition(result == .copied && destination.pasteboardItems?.first?.string(forType: .string) == longText)
        }
        let copyBoard = FixtureBoard()
        let manual = withDictationClipboard(copyBoard, text: longText, automatic: false,
            target: { preconditionFailure("Copy must not inspect the focused window") },
            approve: { !$0 }, paste: { preconditionFailure() })
        precondition(manual == .copied && copyBoard.history == [longText])

        for initial in [DictationTarget.protected, .editable, .copyOnly] {
            let original = board.changeCount, history = board.history
            var focus = initial
            let result = withDictationClipboard(board, text: "sensitive fixture", automatic: true,
                target: { focus }, approve: { _ in
                    precondition(initial != .protected)
                    focus = .protected
                    return true
                }, paste: { preconditionFailure() })
            precondition(result == .protected && board.changeCount == original && board.history == history)
        }
        let first = item("old"), second = item("another item")
        precondition(first.setData(Data([0, 123, 255]), forType: binary))
        board.pasteboardItems = [first, second]
        board.failNextWrite = true
        let failed = withDictationClipboard(board, text: "failed", automatic: true, target: { .editable },
                                            approve: { $0 }, paste: { preconditionFailure() })
        precondition(failed == .failed && !board.history.contains("failed"))
        precondition(board.pasteboardItems?[0].data(forType: binary) == Data([0, 123, 255]))
        precondition(board.pasteboardItems?[1].string(forType: .string) == "another item")

        let original = board.changeCount
        let stopped = withDictationClipboard(board, text: "interrupted", automatic: true, target: { .editable },
            approve: { willPaste in
                precondition(willPaste && board.pasteboardItems?.first?.string(forType: .string) == "old")
                return false
            }, paste: { preconditionFailure() })
        precondition(stopped == .failed && board.changeCount == original && !board.history.contains("interrupted"))
        precondition(board.pasteboardItems?[0].data(forType: binary) == Data([0, 123, 255]))
        precondition(board.pasteboardItems?[1].string(forType: .string) == "another item")

        let before = board.changeCount
        let moved = withDictationClipboard(board, text: "ordinary", automatic: true,
            target: { board.changeCount == before ? .editable : .protected },
            approve: { $0 }, paste: { preconditionFailure() })
        precondition(moved == .protected && board.pasteboardItems?.first?.string(forType: .string) == "old")

        let newOwner = withDictationClipboard(board, text: "stale phrase", automatic: true, target: { .editable }, approve: { _ in
            _ = board.prepareForNewContents(with: .currentHostOnly)
            precondition(board.writeObjects([item("my copy")]))
            return true
        }, paste: { preconditionFailure() })
        precondition(newOwner == .failed && !board.history.contains("stale phrase"))
        let pasted = withDictationClipboard(board, text: "delivered", automatic: true, target: { .editable }, approve: { $0 }, paste: {
            _ = board.prepareForNewContents(with: .currentHostOnly)
            precondition(board.writeObjects([item("copied just after paste")]))
            return true
        })
        precondition(pasted == .pasted && board.history.suffix(2) == ["delivered", "copied just after paste"])
        precondition(board.pasteboardItems?.first?.string(forType: .string) == "copied just after paste")

        board.competingCopy = item("fixture")
        let raced = withDictationClipboard(board, text: "fixture", automatic: true, target: { .editable },
                                           approve: { $0 }, paste: { preconditionFailure() })
        precondition(raced == .failed && board.history.last == "fixture")
        precondition(board.pasteboardItems?.first?.types == [.string])
        restoration()
        print("AppKit clipboard retention, history, secure focus, ownership, cancellation and rollback checks passed")

        let named = NSPasteboard.withUniqueName()
        defer { named.releaseGlobally() }
        named.clearContents()
        guard named.setString("fixture", forType: .string) else { print("Named pasteboard service unavailable"); return }
        deliveries(named)
        print("Named pasteboard round trip passed")
    }

    static func restoration() {
        let board = FixtureBoard(), first = item("original"), second = item("second item")
        let formats: [NSPasteboard.PasteboardType] = [.rtf, .png, .fileURL, binary]
        for (i, type) in formats.enumerated() { precondition(first.setData(Data([UInt8(i), 0, 255]), forType: type)) }
        board.pasteboardItems = [first, second]
        var pasted = false, settled = false
        let restored = withDictationClipboard(board, text: "dictated", automatic: true, restoreClipboard: true,
            target: { .editable }, approve: { $0 }, paste: {
                precondition(board.pasteboardItems?.first?.string(forType: .string) == "dictated")
                pasted = true
                return true
            }, settle: {
                precondition(pasted && board.pasteboardItems?.first?.string(forType: .string) == "dictated")
                settled = true
            })
        precondition(restored == .pasted && settled)
        precondition(board.pasteboardItems?.first?.string(forType: .string) == "original")
        precondition(board.pasteboardItems?[1].string(forType: .string) == "second item")
        for (i, type) in formats.enumerated() { precondition(board.pasteboardItems?.first?.data(forType: type) == Data([UInt8(i), 0, 255])) }

        for (automatic, enabled, focus, accepts) in [
            (true, false, DictationTarget.editable, true), (false, true, .editable, true),
            (true, true, .copyOnly, true), (true, true, .editable, false)
        ] {
            let copied = withDictationClipboard(board, text: "keep for manual paste", automatic: automatic,
                pasteAutomatically: enabled, restoreClipboard: true, target: { focus }, approve: { _ in true },
                paste: { accepts }, settle: { preconditionFailure("Copy-only results must never restore") })
            precondition(copied == .copied && board.pasteboardItems?.first?.string(forType: .string) == "keep for manual paste")
        }
        let protectedCopy = withDictationClipboard(board, text: "sensitive", automatic: true, pasteAutomatically: false,
            target: { .protected }, approve: { _ in preconditionFailure() }, paste: { preconditionFailure() })
        precondition(protectedCopy == .protected)

        for sameText in [false, true] {
            let newer = sameText ? "dictated" : "newer copy"
            let status = withDictationClipboard(board, text: "dictated", automatic: true, restoreClipboard: true,
                target: { .editable }, approve: { $0 }, paste: { true }, settle: {
                    _ = board.prepareForNewContents(with: .currentHostOnly)
                    precondition(board.writeObjects([item(newer)]))
                })
            precondition(status == .pasted && board.pasteboardItems?.first?.string(forType: .string) == newer)
            precondition(board.pasteboardItems?.first?.types == [.string])
        }
        board.pasteboardItems = []
        let empty = withDictationClipboard(board, text: "dictated", automatic: true, restoreClipboard: true,
            target: { .editable }, approve: { $0 }, paste: { true }, settle: {})
        precondition(empty == .pasted && board.pasteboardItems?.isEmpty == true)
        board.pasteboardItems = nil
        let unreadable = withDictationClipboard(board, text: "dictated", automatic: true, restoreClipboard: true,
            target: { .editable }, approve: { $0 }, paste: { true }, settle: { preconditionFailure("No complete snapshot") })
        precondition(unreadable == .pasted && board.pasteboardItems?.first?.string(forType: .string) == "dictated")
        let failedRestore = withDictationClipboard(board, text: "keep on restore failure", automatic: true, restoreClipboard: true,
            target: { .editable }, approve: { $0 }, paste: { true }, settle: { board.failNextWrite = true })
        precondition(failedRestore == .pasted && board.pasteboardItems?.first?.string(forType: .string) == "keep on restore failure")
    }
}
