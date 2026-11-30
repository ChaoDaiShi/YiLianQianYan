import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { chromium } from "playwright-core";
import { measureDesktop } from "./desktop-workbench-performance.mjs";

const exe = process.argv[2];
if (!exe) throw new Error("Pass the debug yilian-native-browser-fixture.exe or an older embedded desktop build.");
const fixtureBuild = basename(exe).toLowerCase() === "yilian-native-browser-fixture.exe";
const measurement = process.argv[3];
const legacy = measurement === "--measure-baseline";
const root = await mkdtemp(join(tmpdir(), "yilian-workbench-native-"));
const report = {
  runtime: "Windows Tauri + WebView2",
  desktop: legacy ? "private Win32 desktop" : "private Win32 desktop with a shell window-tree fixture",
  executable: resolve(exe),
  checks: [],
  root,
};
const children = new Set();
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const button = (page, name) => page.getByRole("button", { name, exact: true }).first();
const dialog = (page) => page.getByRole("dialog");
const invoke = (page, cmd, args = {}) =>
  page.evaluate(({ cmd, args }) => window.__TAURI_INTERNALS__.invoke(cmd, args), { cmd, args });
const request = (page, operation, payload) => invoke(page, "desktop_workbench_request", { operation, payload });
async function until(fn, label) {
  const end = Date.now() + 45000;
  while (Date.now() < end) {
    const value = await fn().catch(() => null);
    if (value) return value;
    await sleep(200);
  }
  throw new Error("Timed out: " + label);
}
async function port(value = 0) {
  const server = createServer();
  server.listen(value, "127.0.0.1");
  await once(server, "listening");
  const result = server.address().port;
  await new Promise((done) => server.close(done));
  return result;
}
const helper = join(import.meta.dirname, "desktop-workbench-window.py");
const python = "python";
let shell;
let frontend;
let backendPort;
function launch(executable, args, options) {
  const child = spawn(executable, args, { windowsHide: true, ...options });
  children.add(child);
  return child;
}
async function startShell() {
  const child = launch(python, ["-X", "utf8", helper, "shell"], { stdio: ["ignore", "pipe", "inherit"] });
  const [line] = await Promise.race([
    once(child.stdout, "data"),
    once(child, "exit").then(([code]) => { throw new Error("Private desktop shell exited: " + code); }),
  ]);
  return JSON.parse(String(line));
}
async function startFrontend() {
  backendPort = await port(fixtureBuild ? 0 : 9420);
  if (!fixtureBuild) return;
  const frontendPort = await port();
  frontend = "http://127.0.0.1:" + frontendPort;
  const folder = join(import.meta.dirname, "..");
  launch(process.execPath, [
    join(folder, "node_modules/vite/bin/vite.js"), "--host", "127.0.0.1", "--port", String(frontendPort), "--strictPort",
  ], {
    cwd: folder,
    env: { ...process.env, VITE_API_BASE: "http://127.0.0.1:" + backendPort },
    stdio: "inherit",
  });
  await until(async () => (await fetch(frontend)).ok, "isolated Vite frontend");
}
async function start() {
  const debug = await port();
  const base = "http://127.0.0.1:" + backendPort;
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/KEY|TOKEN|SECRET|PASSWORD/i.test(key)) delete env[key];
  Object.assign(env, {
    YILIAN_HOST: "127.0.0.1:" + backendPort,
    YILIAN_DATA_DIR: join(root, "data"),
    YILIAN_WORKSPACE: join(root, "workspace"),
    LOCALAPPDATA: join(root, "local"),
    APPDATA: join(root, "roaming"),
    WEBVIEW2_USER_DATA_FOLDER: join(root, "webview"),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: "--remote-debugging-port=" + debug,
  });
  if (fixtureBuild) Object.assign(env, {
    YILIAN_NATIVE_FIXTURE_ROOT: root,
    YILIAN_NATIVE_BROWSER_FRONTEND_URL: frontend,
    YILIAN_ALLOWED_ORIGINS: frontend,
  });
  const child = launch(resolve(exe), [], { cwd: root, env, stdio: "ignore" });
  const cdp = "http://127.0.0.1:" + debug;
  await until(async () => (await fetch(cdp + "/json/version")).ok, "WebView2 startup");
  const browser = await chromium.connectOverCDP(cdp);
  const context = browser.contexts()[0];
  const main = await until(
    async () => context.pages().find((p) =>
      p.url().startsWith(frontend || "http://tauri.localhost") && !new URL(p.url()).pathname.startsWith("/floating/"),
    ),
    "main WebView",
  );
  main.setDefaultTimeout(12000);
  await main.evaluate(() => sessionStorage.setItem("yilian.setup.deferred", "true"));
  await main.goto(new URL("/more", main.url()).href, { waitUntil: "domcontentloaded" });
  const token = await invoke(main, "get_control_session_token");
  async function api(method, path, body) {
    const response = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json", "X-Yilian-Control-Session": token },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.ok(response.ok, path + " " + response.status);
    return response.json();
  }
  return { main, context, child, api };
}
async function openWidget({ main, context }) {
  await invoke(main, "desktop_widget_set", { open: true });
  return waitWidget(context);
}
async function waitWidget(context) {
  const widget = await until(
    async () => context.pages().find((p) => p.url().endsWith("/floating/desktop-widget")),
    "desktop WebView",
  );
  widget.setDefaultTimeout(12000);
  try {
    await button(widget, "编辑布局").waitFor();
  } catch (error) {
    console.log("Workbench startup", await widget.evaluate(async () => ({
      visibility: document.visibilityState, content: document.body.innerText.slice(0, 200),
      monitors: await window.__TAURI_INTERNALS__.invoke("desktop_workbench_monitors").catch(String),
    })));
    throw error;
  }
  return widget;
}
async function addConversation(widget, id, group) {
  await button(widget, "添加卡片").click();
  const form = dialog(widget);
  await form.getByLabel("组件类型").selectOption("conversation");
  await form.getByLabel("绑定对象").selectOption(id);
  if (group) await form.getByLabel("所属分组").selectOption({ label: group });
  await button(form, "添加").click();
}
async function stop(child) {
  if (child.exitCode === null && child.signalCode === null) {
    const ended = once(child, "exit");
    child.kill();
    await ended;
  }
  children.delete(child);
}
function done(name) {
  report.checks.push(name);
  console.log(name);
}
async function nativeState(host, points = {}, hwnd) {
  const { stdout } = await promisify(execFile)(python, [
    "-X", "utf8", helper, "state", String(host.child.pid), JSON.stringify(points), ...(hwnd ? [String(hwnd)] : []),
  ], { windowsHide: true });
  return JSON.parse(stdout);
}
async function checkDesktop(host, widget, expectedHwnd) {
  let nativeWindow;
  let nativeError;
  const state = await until(async () => {
    nativeWindow = await nativeState(host, {}, expectedHwnd).catch((error) => {
      nativeError = String(error);
      throw error;
    });
    return nativeWindow.visible && nativeWindow;
  }, "visible workbench HWND").catch(async (error) => {
    report.visibilityFailure = {
      native: nativeWindow,
      nativeError,
      monitor: await invoke(host.main, "desktop_workbench_monitors").catch(String),
    };
    throw error;
  });
  assert.ok(state.child, "view mode uses a desktop child window");
  assert.equal(state.parent, shell.worker, "the workbench is directly parented to WorkerW");
  assert.equal(state.parentClass, "WorkerW");
  assert.equal(state.iconView, shell.icons);
  assert.ok(state.iconBelow, "the workbench is above its SHELLDLL_DefView sibling");
  assert.deepEqual(state.rect, state.workArea, "desktop host fills exactly the selected monitor work area");
  if (expectedHwnd) assert.equal(state.hwnd, expectedHwnd, "the same HWND returns to the desktop");

  const sample = await widget.evaluate(() => {
    const rects = [...document.querySelectorAll("[data-desktop-region]")].map((node) => node.getBoundingClientRect())
      .filter((rect) => rect.width > 0 && rect.height > 0);
    const inside = ([x, y], rect) => x > rect.left - 6 && x < rect.right + 6 && y > rect.top - 6 && y < rect.bottom + 6;
    const target = (selector) => {
      const { x, y, width, height } = document.querySelector(selector).getBoundingClientRect();
      return [x + width / 2, y + height / 2];
    };
    const gap = [];
    for (const x of [0.2, 0.4, 0.6, 0.8]) {
      for (const y of [0.35, 0.55, 0.75, 0.9]) {
        const point = [x * innerWidth, y * innerHeight];
        if (!rects.some((rect) => inside(point, rect))) gap.push(point);
      }
    }
    return { card: target(".dw-card[data-card]"), toolbar: target(".dw-header"), gap };
  });
  assert.ok(sample.gap.length > 1, "find multiple uncovered points in the WebView viewport");
  const points = { card: sample.card, toolbar: sample.toolbar, gapA: sample.gap[0], gapB: sample.gap.at(-1) };
  let last;
  const native = await until(async () => {
    last = await nativeState(host, points, state.hwnd).catch((error) => {
      nativeError = String(error);
      throw error;
    });
    return last.regionType > 1 && last.hits.card && last.hits.toolbar && !last.hits.gapA && !last.hits.gapB && last;
  }, "Windows region contains cards and toolbar and excludes desktop gaps").catch(async (error) => {
    report.regionFailure = {
      points,
      native: last,
      nativeError,
      render: await widget.evaluate(() => ({
        editing: document.querySelector(".dw-workbench")?.getAttribute("data-editing"),
        fullscreen: document.querySelector(".dw-workbench")?.getAttribute("data-desktop-fullscreen"),
        viewport: [innerWidth, innerHeight, devicePixelRatio],
        elements: [...document.querySelectorAll("[data-desktop-region]")].map((node) => ({
          className: node.className,
          rect: node.getBoundingClientRect().toJSON(),
        })),
      })),
    };
    throw error;
  });
  const [left, top, right, bottom] = native.rect;
  const monitorArea = (right - left) * (bottom - top);
  const regionArea = native.regions.reduce((area, [x, y, r, b]) => area + (r - x) * (b - y), 0);
  assert.ok(regionArea > 0 && regionArea < monitorArea / 2, "Windows clips the ordinary view to small regions");
  return native;
}
async function checkExpandedRegion(host, widget, hwnd) {
  const center = await widget.evaluate(() => [innerWidth / 2, innerHeight / 2]);
  const editor = await until(async () => {
    const state = await nativeState(host, { center }, hwnd);
    return state.child && state.visible && state.hits.center && state;
  }, "expanded desktop workbench accepts input beyond the card regions");
  assert.equal(editor.hwnd, hwnd);
  assert.equal(editor.parent, shell.worker);
}
async function shortcutPages(host) {
  const shortcuts = join(root, "shortcuts");
  await mkdir(shortcuts);
  const program = join(root, "shortcut-launch.cmd");
  const result = join(root, "shortcut-opened.txt");
  await writeFile(program, '@echo off\r\n> "%~dp0shortcut-opened.txt" echo launcher-ok\r\n');
  await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
    "$shell=New-Object -ComObject WScript.Shell",
    "foreach($name in @('Fixture App','Fixture Game')) {",
    "$link=$shell.CreateShortcut((Join-Path $env:YILIAN_QA_SHORTCUTS ($name+'.lnk')))",
    "$link.TargetPath=$env:YILIAN_QA_SHORTCUT_PROGRAM",
    "$link.IconLocation=(Join-Path $env:SystemRoot 'System32\\imageres.dll')+',2'",
    "$link.WindowStyle=7",
    "$link.Save()",
    "}",
  ].join("\n")], { windowsHide: true, env: { ...process.env, YILIAN_QA_SHORTCUTS: shortcuts, YILIAN_QA_SHORTCUT_PROGRAM: program } });

  const token = await invoke(host.main, "get_control_session_token");
  const coverResponse = await fetch("http://127.0.0.1:" + backendPort + "/api/resources/ingest?name=fixture-cover.png", {
    method: "POST",
    headers: { "X-Yilian-Control-Session": token, "Content-Type": "image/png" },
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAAFElEQVR4nGN4NXEnQcQwqmgwKgIASuk9UDnf664AAAAASUVORK5CYII=", "base64"),
  });
  assert.ok(coverResponse.ok, await coverResponse.clone().text());
  const cover = await coverResponse.json();

  await invoke(host.main, "desktop_widget_set", { open: true });
  const webview = await until(async () => host.context.pages().find(page => page.url().endsWith("/floating/desktop-widget")), "shortcut page WebView");
  const gameEntry = (await invoke(webview,"desktop_shortcuts")).find(entry=>entry.title === "Fixture Game");
  assert.ok(gameEntry);
  const iconHeader = await webview.evaluate(async (id) => {
    try {
      const data = await window.__TAURI_INTERNALS__.invoke("desktop_shortcut_icon", { id });
      return Array.from(new Uint8Array(data).slice(0, 8));
    } catch (error) { return String(error); }
  }, gameEntry.id);
  assert.deepEqual(iconHeader, [137,80,78,71,13,10,26,10], "native bridge returns raw PNG bytes");
  const widget = await waitWidget(host.context);
  const pages = widget.getByRole("navigation", { name: "桌面分页" });
  async function addPage(name, viaRail = true) {
    await button(viaRail ? pages : widget, viaRail ? "新建桌面页" : "添加页面").click();
    await dialog(widget).getByLabel("页面名称").fill(name);
    await button(dialog(widget), "添加").click();
  }
  await addPage("答辩");
  assert.equal(await widget.locator(".dw-workbench").getAttribute("data-editing"), "true");
  await button(widget, "添加快捷方式").click();
  await dialog(widget).getByRole("checkbox", { name: /Fixture App/ }).check();
  await button(dialog(widget), "添加 1 个").click();
  await addPage("周末", false);
  await button(widget, "添加快捷方式").click();
  await dialog(widget).getByLabel("显示方式").selectOption("game");
  await dialog(widget).getByRole("checkbox", { name: /Fixture Game/ }).check();
  await button(dialog(widget), "添加 1 个").click();
  await button(widget, "保存").click();
  await button(widget, "打开Fixture Game").waitFor();
  const game = widget.locator('[data-kind="game"] img.dw-shortcut-icon');

  await until(async () => await game.evaluate(img => img.complete && img.naturalWidth > 0), "Windows shortcut icon decoded");
  await button(widget, "编辑布局").click();
  await button(widget, "设置Fixture Game").click();
  await dialog(widget).getByLabel(/^游戏封面/).selectOption(cover.id);
  await button(dialog(widget), "确定").click();
  await button(widget, "保存").click();
  const artwork = widget.locator('[data-kind="game"] img.dw-game-cover');
  await until(async () => await artwork.evaluate(img => img.complete && img.naturalWidth === 12), "profile game cover displayed");
  await button(widget, "打开Fixture Game").click();
  await until(async () => (await readFile(result, "utf8")).trim() === "launcher-ok", "shortcut launches selected fixture");
  await addPage("草稿区");
  await button(widget, "页面设置").click();
  await dialog(widget).getByLabel("页面名称").fill("阅读");
  await button(dialog(widget), "确定").click();
  await button(widget, "保存").click();
  await button(pages, "答辩").click();
  await button(widget, "打开Fixture App").waitFor();
  assert.equal(await button(widget, "打开Fixture Game").count(), 0);
  const snapshot = await request(widget, "snapshot");
  assert.deepEqual(snapshot.layout.pages.map(page => page.name), ["日常", "答辩", "周末", "阅读"]);
  assert.equal(snapshot.layout.pages.find(page => page.name === "答辩").cards[0].kind, "application");
  assert.equal(snapshot.layout.pages.find(page => page.name === "周末").cards[0].kind, "game");
  assert.equal(snapshot.layout.pages.find(page => page.name === "周末").cards[0].cover_id, cover.id);
  await checkDesktop(host, widget);
  done("create arbitrary pages from the rail and editor, rename a page, and save independent groups and launchers on the same desktop");

  const longLayout = structuredClone(snapshot.layout);
  for (let index = 1; index <= 34; index++) {
    longLayout.pages.push({ id: "topic-" + index, name: "专题 " + index, groups: [], cards: [] });
  }
  const expanded = await request(widget, "save", {
    scope: snapshot.scope, expected_revision: snapshot.revision, layout: longLayout,
  });
  assert.equal(expanded.layout.pages.length, 38);
  await button(pages, "专题 34").click();
  assert.equal(await button(pages, "专题 34").getAttribute("aria-current"), "page");
  await button(pages, "新建桌面页").click();
  await dialog(widget).getByLabel("页面名称").fill("旅行");
  await button(dialog(widget), "添加").click();
  await button(widget, "保存").click();
  await button(widget, "编辑布局").waitFor();
  const finalLayout = await request(widget, "snapshot");
  assert.equal(finalLayout.layout.pages.length, 39);
  assert.equal(finalLayout.layout.pages.at(-1).name, "旅行");
  done("a scrollable desktop page list keeps new page reachable beyond 32 pages");
}

async function exercise(host) {
  const first = await host.api("POST", "/api/conversations", { title: "实验记录甲" });
  const second = await host.api("POST", "/api/conversations", { title: "实验记录乙" });
  await button(host.main, "桌面与桌宠").click();
  await button(host.main, "桌面布局").click();
  await host.main.getByRole("button", { name: /^(显示桌面卡片|打开工作台)$/ }).click();
  let widget = await openWidget(host);
  assert.equal(host.context.pages().filter((p) => p.url().endsWith("/floating/desktop-widget")).length, 1);
  done("settings entry and repeat-open reuse one real widget");
  await widget.locator(".dw-card[data-card]").first().waitFor();
  const initialDesktop = await checkDesktop(host, widget);
  report.initialDesktop = initialDesktop;
  done("the native desktop host sits above SHELLDLL_DefView and card and toolbar points are clipped away from desktop gaps");
  const initial = await request(widget, "snapshot");
  await button(widget, "编辑布局").click();
  await checkExpandedRegion(host, widget, initialDesktop.hwnd);
  done("layout editing receives input beyond the normal card regions without rebuilding the desktop host");
  await button(widget, "添加页面").click();
  await dialog(widget).getByLabel("页面名称").fill("实验台");
  await dialog(widget).getByLabel("卡片密度").selectOption("compact");
  await button(dialog(widget), "添加").click();
  await button(widget, "新建分组").click();
  await dialog(widget).getByLabel("分组名称").fill("本周");
  await button(dialog(widget), "确定").click();
  await addConversation(widget, first.id, "本周");
  await addConversation(widget, second.id, "本周");
  const grip = button(widget, "移动实验记录甲");
  await grip.focus();
  await grip.press("ArrowRight");
  await widget.getByText("这个位置已有卡片", { exact: true }).waitFor();
  await grip.press("ArrowDown");
  await button(widget, "保存").click();
  await widget.getByText("布局已保存", { exact: true }).waitFor();
  const saved = await request(widget, "snapshot");
  const page = saved.layout.pages.find((p) => p.name === "实验台");
  assert.equal(page.cards[0].x, 0);
  assert.equal(page.cards[0].y, 1);
  assert.equal(page.cards[1].resource_id, second.id);
  assert.equal(page.cards[0].group_id, page.groups[0].id);
  assert.equal(page.density, "compact");
  await checkDesktop(host, widget, initialDesktop.hwnd);
  done("two independent bindings, groups, compact density, collision rejection and keyboard move persist");
  await button(widget, "打开实验记录乙").click();
  await host.main.waitForURL("**/chat/" + second.id);
  done("native card opens its exact conversation in the main window");
  await button(widget, "编辑布局").click();
  await button(widget, "设置实验记录甲").click();
  await button(dialog(widget), "移除卡片").click();
  await invoke(host.main, "desktop_widget_set", {open:false});
  await button(dialog(widget), "继续编辑").click();
  assert.equal((await invoke(host.main, "desktop_workbench_monitors")).open, true);
  done("a close request from the main window lets a dirty editor keep its draft");
  await button(widget, "取消").click();
  await button(dialog(widget), "放弃修改").click();
  assert.equal((await request(widget, "snapshot")).revision, saved.revision);
  await button(widget, "打开实验记录甲").waitFor();
  await checkDesktop(host, widget, initialDesktop.hwnd);
  done("discarded changes preserve the original card and revision");
  await button(widget, "编辑布局").click();
  await button(widget, "本地模板").click();
  await dialog(widget).getByLabel("模板名称").fill("实验布局");
  await button(dialog(widget), "保存当前布局为模板").click();
  await dialog(widget).getByLabel("预览页面").waitFor();
  const downloads = widget.waitForEvent("download", { timeout: 10000 });
  await button(dialog(widget), "导出").click();
  const download = await downloads;
  const file = join(root, "template.json");
  await download.saveAs(file);
  const exported = await readFile(file, "utf8");
  assert.ok(!exported.includes(first.id) && !exported.includes(second.id));
  assert.equal(JSON.parse(exported).format, "yilian.desktop.template");
  await button(dialog(widget), "关闭").last().click();
  await button(widget, "本地模板").click();
  await dialog(widget).getByLabel("选择桌面模板文件").setInputFiles(file);
  await dialog(widget).getByLabel("预览页面").waitFor();
  assert.equal((await request(widget, "snapshot")).revision, saved.revision);
  await dialog(widget).locator("fieldset select").nth(-2).selectOption(second.id);
  await button(dialog(widget), "应用模板").click();
  await widget.getByText("模板已应用", { exact: true }).waitFor();
  const applied = await request(widget, "snapshot");
  assert.equal(applied.layout.pages.find((p) => p.name === "实验台").cards[0].resource_id, second.id);
  done("portable export, import, preview without mutation, rebind and apply");
  await stop(host.child);
  host = await start();
  widget = await waitWidget(host.context);
  assert.equal((await invoke(host.main, "desktop_workbench_monitors")).open, true);
  assert.equal((await request(widget, "snapshot")).revision, applied.revision);
  const restartedDesktop = await checkDesktop(host, widget);
  assert.deepEqual(restartedDesktop.rect, initialDesktop.rect);
  done("enabled cards automatically reappear in the same desktop layer and monitor work area after restart");
  await button(widget, "编辑布局").click();
  await button(widget, "布局历史").click();
  await dialog(widget)
    .getByRole("button", { name: new RegExp("^版本 " + saved.revision + " ·") })
    .click();
  await button(dialog(widget), "恢复此版本").click();
  await widget.getByText("历史布局已恢复", { exact: true }).waitFor();
  const restored = await request(widget, "snapshot");
  assert.deepEqual(restored.layout, saved.layout);
  assert.ok(restored.revision > applied.revision);
  assert.equal((await host.api("GET", "/api/conversations/" + second.id)).title, "实验记录乙");
  done(
    "restart restores the saved revision, then restoring history creates a new revision without editing conversations",
  );
  await button(widget, "编辑布局").click();
  await button(widget, "添加页面").click();
  await dialog(widget).getByLabel("页面名称").fill("并行草稿");
  await button(dialog(widget), "添加").click();
  await request(host.main, "reset", { scope: initial.scope, expected_revision: restored.revision });
  await button(widget, "保存")
    .click()
    .catch(() => {});
  await button(widget, "舍弃草稿并载入").waitFor({ timeout: 25000 });
  assert.equal(await widget.getByLabel("切换桌面页").locator("option:checked").textContent(), "并行草稿");
  await button(widget, "舍弃草稿并载入").click();
  assert.deepEqual((await request(widget, "snapshot")).layout, initial.layout);
  done("concurrent reset preserves the unsaved editor draft until explicit reload");
  await button(widget, "取消").click();
  // A bound approval stays pending until the user makes a decision in the main window.
  await host.api("PUT", "/api/security/approval-mode", { mode: "full_approval" });
  const workflow = await host.api("POST", "/api/workflow-graphs", {
    name: "工作台审批样例",
    definition: { schema_version:1, entry_node_id:"write", nodes:[
      { id:"write",kind:"tool",config:{type:"tool",tool_name:"write_file",arguments:{path:join(root,"workspace","pending.txt"),content:"local fixture"}} },
      { id:"done",kind:"output",config:{type:"output",template:"done"} },
    ], edges:[{from:"write",to:"done"}] },
  });
  const run = await host.api("POST", "/api/workflow-graphs/"+workflow.id+"/run", {});
  const pending = await until(async()=>(await host.api("GET","/api/approvals/pending")).approvals.find(a=>a.workflow_run_id===run.run_id),"workflow approval created");
  await button(widget, "打开1 项待确认任务").waitFor({timeout:25000});
  await button(widget, "打开1 项待确认任务").click();
  await dialog(widget).waitFor();
  await checkExpandedRegion(host, widget, restartedDesktop.hwnd);
  await dialog(widget).getByRole("button",{name:/write_file/}).click();
  await host.main.waitForURL("**/system?card=approvals&approval="+pending.approval_id);
  await host.main.getByRole("region",{name:"工作流审批"}).waitFor();
  assert.ok((await host.api("GET","/api/approvals/pending")).approvals.some(a=>a.approval_id===pending.approval_id));
  await checkDesktop(host, widget, restartedDesktop.hwnd);
  done("approval overlay expands its native region, opens its exact pending workflow, and then restores the card regions");
  await button(widget, "关闭桌面工作台").click();
  await until(async () => !(await invoke(host.main, "desktop_workbench_monitors")).open, "widget closes");
  done("widget closes while main window remains available");
  await stop(host.child);
  host = await start();
  assert.equal((await invoke(host.main, "desktop_workbench_monitors")).open, false);
  assert.equal(host.context.pages().filter((p) => p.url().endsWith("/floating/desktop-widget")).length, 0);
  const persisted = await request(host.main, "snapshot");
  assert.equal(persisted.scope, initial.scope);
  assert.deepEqual(persisted.layout, initial.layout);
  done("explicitly disabled cards stay closed after restart and retain their saved layout");
  if (fixtureBuild) await shortcutPages(host);
}
try {
  await mkdir(join(root, "data"));
  await mkdir(join(root, "workspace"));
  await startFrontend();
  if (!legacy) shell = await startShell();
  const host = await start();
  if (measurement)
    report.performance = await measureDesktop(host, legacy, invoke, until);
  else if (process.env.YILIAN_E2E_SHORTCUTS_ONLY === "1" && fixtureBuild) {
    await button(host.main, "桌面与桌宠").click();
    await button(host.main, "桌面布局").click();
    await button(host.main, "显示桌面卡片").click();
    await shortcutPages(host);
  }
  else await exercise(host);
  report.status = "PASS";
} catch (error) {
  report.status = "FAIL";
  report.error = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  for (const child of [...children].reverse()) await stop(child);
  const output = join(root, "results.json");
  await writeFile(output, JSON.stringify(report, null, 2));
  console.log(output);
}
