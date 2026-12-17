# 高木猫猫 · KeyTakagi

基于 [KuroCat](https://github.com/qianyiai/KuroCat) 精简的 Windows 桌面键鼠伙伴，只保留当前高木猫猫及其交互。

## 启动

直接运行 `app/KuroCat.exe`。需要 Windows 10/11 和 Microsoft Edge WebView2 运行时。

退出时可双击项目目录里的 `退出高木猫猫.cmd`，或运行 `app/KuroCat.exe --quit`；无需先打开设置菜单。此入口只关闭当前用户、相同程序路径下的桌宠。

- 打字时猫爪按对应按键，移动鼠标时伸手握鼠标。
- 毛茸茸的尾巴可帮忙敲键盘，此时切换为哈气表情。
- 平时睁眼微笑，双手放在两膝之间；摸头时约 1/3 哈气、2/3 闭眼微笑冒爱心。
- 左键拖动角色移动位置，右键打开含“退出高木猫猫”的原生菜单，单击托盘图标打开设置。
- 设置中保留大小、透明度、置顶、开机启动、键盘布局、尾巴和声音；托盘可暂停和退出。
- 检测到密码框时隐藏按键，仅发送匿名动画提示。键鼠数据不上传。

设置保存在 `%APPDATA%/kuro-cat-pet/takagi-settings.json`。首次运行从旧版 `settings.json` 读取可用设置，不覆盖旧设置。

## 源码

- `src/main.ts`、`src/menuMain.ts`：桌面入口与设置面板。
- `src/catEngine.ts`：键盘投影、键鼠目标位置、动画与节能调度。
- `src/takagi*.ts`、`src/plazaSprite2dRenderer.ts`：手臂、衣袖、表情和毛茸茸尾巴。
- `src/takagi-sailor-*.png`：当前使用的三个表情素材。
- `src-tauri/src/`：Windows 窗口、设置、托盘及本地键鼠监听。
- `dev/`：动作预览及衣袖、手臂、表情概率的回归检查。

已移除其他角色素材、3D、换装、钓鱼、鱼缸、钢琴、MCP、直播及其他平台工程。保留原项目 LICENSE 和署名。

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
