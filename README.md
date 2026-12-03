# pokerex-cli

Mac CLI and mutual-TLS companion service for [Pokerex](https://github.com/horseson2018/pokerex) — securely bridge local **Mac Rex** terminals and AI coding agents (**Codex**, **Claude Code**, **agy**) to the Pokerex iOS app over LAN or relay.

[简体中文](#简体中文)

---

## Features

- **Daemon & Interactive Console** — Run in the background (`pokerex start`) or interactively (`pokerex start -f` with live shortcuts: `p` pairing QR, `s` status, `r` restart, `q` quit, and inline `y/n` SAS approval).
- **Zero-Dependency Terminal QR Pairing** — Renders crisp half-block QR codes right in your terminal (`pokerex pair`) and approves direct LAN or QR pairing requests without needing a menu bar app.
- **macOS LaunchAgent Support** — Auto-start on login with automatic crash recovery (`pokerex service install`).
- **Ghostty VT & Live Rex Bridge** — Streams color terminal frames, detects alternate-screen 2D TUIs (`lazygit`, `yazi`, `vim`), dynamically adapts terminal viewport to phone dimensions, syncs live window/panel names, and reads structured history + turn end timestamps for Codex, Claude Code, and agy.

---

## Requirements

- macOS with **Node.js >= 24**
- **Mac Rex** running locally (`rex` in `PATH`)
- Xcode Command Line Tools (`swiftc` for first-run KeyTool build)

---

## Install

```bash
git clone https://github.com/horseson2018/pokerex-cli.git
cd pokerex-cli
npm install
npm link
```

---

## Usage

```bash
pokerex start                 # Start companion service in background
pokerex start -f              # Run interactive foreground console
pokerex start --pair          # Start and immediately show pairing QR code
pokerex stop / restart        # Stop or restart the companion service
pokerex status [--json]       # Show endpoint URL, PID, paired devices, and pending requests
pokerex pair                  # Show QR code in terminal and approve pairing interactively
pokerex pair allow / deny     # Approve or decline pending pairing from scripts
pokerex devices               # List paired iPhones (`pokerex devices revoke <id|name>`)
pokerex projects              # Manage allowed project directories (`add <dir>` / `remove <dir>`)
pokerex remote                # Manage remote relay (`on` / `off` / `set <config.json>`)
pokerex logs [-f] [-n 100]    # View or follow service logs
pokerex service install       # Install macOS LaunchAgent (`uninstall` / `status`)
pokerex doctor                # Diagnose Node.js, Mac Rex, LAN IP, KeyTool, and service health
```

---

## Testing

```bash
npm test
```

---

## Companion iOS App

Get the iOS client here: **[horseson2018/pokerex](https://github.com/horseson2018/pokerex)**

---

## 简体中文

**pokerex-cli** 是 [Pokerex iOS 客户端](https://github.com/horseson2018/pokerex) 的 Mac 端配套 CLI 与双向 TLS 服务，负责将本机 **Mac Rex** 的终端与 AI 编程代理（**Codex**、**Claude Code**、**agy**）安全桥接到你的 iPhone。

### 快速安装与使用

```bash
git clone https://github.com/horseson2018/pokerex-cli.git
cd pokerex-cli
npm install
npm link

pokerex start          # 后台启动配套服务（加 -f 进入前台交互控制台）
pokerex pair           # 终端展示二维码并实时审批 iPhone 配对
pokerex doctor         # 自检 Node.js、Mac Rex、局域网 IP 与服务状态
pokerex service install # 可选：安装 macOS LaunchAgent 实现开机自启
```
