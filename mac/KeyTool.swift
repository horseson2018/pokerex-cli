import Foundation
import Security

@main struct KeyTool {
  static func main() {
    guard CommandLine.arguments.count == 3 else { exit(2) }
    let args = CommandLine.arguments
    let base: [CFString: Any] = [
      kSecClass: kSecClassGenericPassword, kSecAttrService: "app.paneferry.host",
      kSecAttrAccount: args[2],
    ]
    var query = base
    var status: OSStatus
    if args[1] == "get" {
      query[kSecReturnData] = true
      var value: CFTypeRef?
      status = SecItemCopyMatching(query as CFDictionary, &value)
      if status == errSecSuccess, let data = value as? Data {
        FileHandle.standardOutput.write(data)
      }
    } else if args[1] == "set" {
      let data = FileHandle.standardInput.readDataToEndOfFile()
      query[kSecValueData] = data
      query[kSecAttrAccessible] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
      status = SecItemAdd(query as CFDictionary, nil)
      if status == errSecDuplicateItem {
        status = SecItemUpdate(base as CFDictionary, [kSecValueData: data] as CFDictionary)
      }
    } else {
      exit(2)
    }
    exit(status == errSecSuccess ? 0 : 1)
  }
}
