# 高木猫猫 · KeyTakagi

基于 [KuroCat](https://github.com/qianyiai/KuroCat) 精简的 Windows / Linux 桌面键鼠伙伴，只保留当前高木猫猫及其交互。

## 启动

直接运行 `app/KuroCat.exe`。需要 Windows 10/11 和 Microsoft Edge WebView2 运行时。

退出时可双击项目目录里的 `退出高木猫猫.cmd`，或运行 `app/KuroCat.exe --quit`；无需先打开设置菜单。此入口只关闭当前用户、相同程序路径下的桌宠。

- 打字时猫爪按对应按键，移动鼠标时伸手握鼠标。
- 毛茸茸的尾巴可帮忙敲键盘，此时切换为哈气表情。
- 平时睁眼微笑，双手放在两膝之间；摸头时约 1/3 哈气、2/3 闭眼微笑冒爱心。
- 左键拖动角色移动位置，右键打开含“退出高木猫猫”的原生菜单，单击托盘图标打开设置。
- 设置中保留大小、透明度、置顶、开机启动、键盘布局、尾巴和声音；托盘可暂停和退出。
- Windows 检测到密码框时隐藏按键，仅发送匿名动画提示。Linux 默认仅使用匿名敲键动画，详见下文。键鼠数据不上传、不保存。

设置保存在 `%APPDATA%/kuro-cat-pet/takagi-settings.json`。首次运行从旧版 `settings.json` 读取可用设置，不覆盖旧设置。

## Linux

优先支持 **Ubuntu / Debian 系的 X11 图形会话（x86_64）**。角色素材、键盘大小和动作与当前 Windows 版本一致。

- X11：后台键盘、鼠标移动与按键、拖动、摸头、透明区域穿透、设置、托盘菜单、开机启动和 `--quit`。无需 root、读取 `/dev/input` 或加入 `input` 用户组。
- 默认匿名敲键，不将具体键码发送到角色界面。设置中打开 **Linux 具体按键（含密码输入）** 后才按实际按键打字；Linux 当前无法自动识别其他应用的密码框，开启后密码输入也会触发对应按键，必要时暂停或关闭此选项。
- Wayland：只提供角色窗口内按键、鼠标点击、摸头和设置；不声称支持监听原生 Wayland 应用、全局鼠标、自动定位或透明区域穿透。XWayland 也不能完整监听其他应用；完整桌宠功能请在登录界面选择 X11 / Xorg 会话。
- 托盘显示取决于桌面环境（如 GNOME 的 AppIndicator 支持）。没有托盘时可右键角色，或启动 `KuroCat --settings`。置顶和窗口位置由窗口管理器决定。
- X11 监听每 8ms 采样一次；极短按键和滚轮脉冲可能被漏过，按住键的动画重复节奏为本地模拟，不改变系统输入。

安装 CI 生成的 `.deb`（在仓库 **Actions → Linux build and smoke test → Artifacts** 下载 `KeyTakagi-Linux-x86_64` 并解压）：

```bash
sudo apt install ./KuroCat_*.deb
# 应用菜单中启动高木猫猫，或运行：
KuroCat
KuroCat --settings
KuroCat --quit
```

Linux 使用 WebKitGTK 4.1，不使用 WebView2。设置位于 `${XDG_CONFIG_HOME:-$HOME/.config}/kuro-cat-pet/takagi-settings.json`，开机启动文件位于同一配置根目录的 `autostart/keytakagi.desktop`；退出通信只在当前用户的私有 Unix socket 上进行，同一路径下的程序、同一图形会话才会响应。

Ubuntu 24.04 / Debian 系源码构建：

```bash
sudo apt update
sudo apt install build-essential curl wget file libwebkit2gtk-4.1-dev libxdo-dev libssl-dev librsvg2-dev libayatana-appindicator3-dev patchelf libx11-dev
# 安装 Node.js 24、pnpm 10 和 Rust stable 后：
pnpm install --frozen-lockfile
pnpm build:linux
```

产物在 `src-tauri/target/release/bundle/deb/`；独立程序为 `src-tauri/target/release/KuroCat`。Linux CI 会运行前端检查、原生测试、Xvfb 全局按键探测，以及真实应用的启动、设置窗口和 `--quit` 测试；窗口截图和日志随安装包一起保留。

## 源码

- `src/main.ts`、`src/menuMain.ts`：桌面入口与设置面板。
- `src/catEngine.ts`：键盘投影、键鼠目标位置、动画与节能调度。
- `src/takagi*.ts`、`src/plazaSprite2dRenderer.ts`：手臂、衣袖、表情和毛茸茸尾巴。
- `src/takagi-sailor-*.png`：当前使用的三个表情素材。
- `src-tauri/src/`：Windows / Linux 窗口、设置、托盘及本地键鼠监听。
- `dev/`：动作预览及衣袖、手臂、表情概率的回归检查。

已移除其他角色素材、3D、换装、钓鱼、鱼缸、钢琴、MCP 和直播模块。保留原项目 LICENSE 和署名。

## 开发与构建

需要 Node.js、pnpm、Rust stable、Visual Studio C++ 桌面生成工具和 Windows SDK。

```powershell
pnpm install --frozen-lockfile
pnpm check
.\scripts\build.ps1 -Run
```

构建脚本生成 `app/KuroCat.exe`。运行程序不需要 `node_modules`、`dist` 和 Rust `target`。

网页预览：`pnpm dev`，打开 `http://localhost:1420/dev/takagi-motion.html`。

原生窗口调试：`pnpm tauri:dev`。原生单元检查：

```powershell
cargo test --release --manifest-path src-tauri/Cargo.toml --features tauri/custom-protocol --lib
```
