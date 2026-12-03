import CoreImage.CIFilterBuiltins
import SwiftUI

@MainActor final class HostPanel: ObservableObject {
  @Published var state: [String: Any] = [:]
  @Published var error = ""
  func admin(_ action: String = "status", _ value: String = "") async {
    let root = ProcessInfo.processInfo.environment["PANEFERRY_ROOT"] ?? ""
    do {
      let data = try await Task.detached {
        let cp = Process()
        let out = Pipe()
        cp.executableURL = URL(fileURLWithPath: "/usr/bin/env")
        cp.arguments = ["node", root + "/host/admin.mjs", action, value]
        cp.standardOutput = out
        cp.standardError = FileHandle.nullDevice
        try cp.run()
        let bytes = out.fileHandleForReading.readDataToEndOfFile()
        cp.waitUntilExit()
        guard cp.terminationStatus == 0 else {
          throw NSError(
            domain: "PaneFerry", code: 1, userInfo: [NSLocalizedDescriptionKey: "配套服务不可达，或请求已过期"])
        }
        return bytes
      }.value
      state = (try JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
      error = ""
    } catch { self.error = error.localizedDescription }
  }
  var invite: String? {
    guard let v = state["invite"] as? [String: Any],
      let data = try? JSONSerialization.data(withJSONObject: v, options: [.sortedKeys])
    else { return nil }
    return String(data: data, encoding: .utf8)
  }
  func qr(_ value: String) -> NSImage? {
    let filter = CIFilter.qrCodeGenerator()
    filter.message = Data(value.utf8)
    filter.correctionLevel = "M"
    guard let image = filter.outputImage?.transformed(by: .init(scaleX: 5, y: 5)),
      let cg = CIContext().createCGImage(image, from: image.extent)
    else { return nil }
    return NSImage(cgImage: cg, size: .init(width: 240, height: 240))
  }
}
struct ControlPanel: View {
  @ObservedObject var model: HostPanel
  var body: some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        Text("Pokerex").font(.title.bold())
        Text(model.state["url"] as? String ?? "正在连接配套服务").foregroundStyle(.secondary)
        Button("配对 iPhone") { Task { await model.admin("invite") } }
        if let text = model.invite, let image = model.qr(text) {
          Image(nsImage: image).interpolation(.none).resizable().frame(width: 230, height: 230)
            .padding(8).background(.white)
          Button("复制配对码") {
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
          }
          if let v = model.state["invite"] as? [String: Any], let end = v["expires"] as? Double {
            Text(
              "到期 "
                + Date(timeIntervalSince1970: end / 1000).formatted(date: .omitted, time: .standard)
            )
          }
        }
        ForEach(model.state["pending"] as? [[String: String]] ?? [], id: \.self) { p in
          VStack(alignment: .leading) {
            Text((p["name"] ?? "") + " 请求配对")
            Text(p["code"] ?? "").font(.title.monospaced())
            Text("请核对 iPhone 显示的校验码")
            HStack {
              Button("拒绝") { Task { await model.admin("deny", p["handle"] ?? "") } }
              Button("允许") { Task { await model.admin("allow", p["handle"] ?? "") } }
            }
          }
        }
        Divider()
        Text("已配对设备").font(.headline)
        ForEach(model.state["devices"] as? [[String: String]] ?? [], id: \.self) { d in
          HStack {
            Text(d["name"] ?? "iPhone")
            Spacer()
            Button("撤销", role: .destructive) { Task { await model.admin("revoke", d["id"] ?? "") } }
          }
        }
        Divider()
        Toggle(
          "允许远程访问",
          isOn: Binding(
            get: { model.state["remote"] as? Bool ?? false },
            set: { v in Task { await model.admin("remote", v ? "on" : "off") } }))
        Text(model.state["remoteURL"] as? String ?? "").font(.caption).textSelection(.enabled)
        Button("选择中继配置…") {
          let picker = NSOpenPanel()
          picker.canChooseDirectories = false
          guard picker.runModal() == .OK, let file = picker.url,
            let json = try? String(contentsOf: file, encoding: .utf8)
          else { return }
          Task { await model.admin("remote", json) }
        }
        if !model.error.isEmpty { Text(model.error).foregroundStyle(.red) }
      }.frame(maxWidth: .infinity, alignment: .leading).padding(18)
    }.frame(width: 370, height: 590).task {
      repeat {
        await model.admin()
        try? await Task.sleep(for: .seconds(1))
      } while !Task.isCancelled
    }
  }
}
@main struct Companion: App {
  @StateObject var model = HostPanel()
  var body: some Scene {
    MenuBarExtra("Pokerex", systemImage: "macbook.and.iphone") { ControlPanel(model: model) }
      .menuBarExtraStyle(.window)
  }
}
