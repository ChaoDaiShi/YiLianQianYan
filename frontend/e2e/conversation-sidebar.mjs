
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";

export async function runConversationSidebar({page, frontendPort, backendPort, controlToken, evidenceDir, dataDir}) {
  const base = "http://127.0.0.1:" + backendPort;
  const front = "http://127.0.0.1:" + frontendPort;
  async function api(method, path, data) {
    const response = await fetch(base + path, {
      method, headers: { "Content-Type": "application/json", "X-Yilian-Control-Session": controlToken },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    assert.ok(response.ok, method + " " + path + " " + response.status);
    return response.json();
  }
  const longTitle = "给侧栏验证用的一条足够长的中文标题，用于检查更多操作在文本变长时保持原来的右侧位置";
  const channel = await api("POST", "/api/conversations", { title: "渠道验收记录" });
  const desktop = await api("POST", "/api/conversations", { title: longTitle });
  for (let i = 0; i < 40; i++) await api("POST", "/api/conversations", { title: "桌面任务 " + i });

  // Seed a channel origin in the isolated DB, without connecting to a real messaging service.
  execFileSync("python", ["-c", [
    "import json, pathlib, sqlite3, sys",
    "path = next(pathlib.Path(sys.argv[1]).glob('profiles/*/app.db'))",
    "with sqlite3.connect(path) as db:",
    " db.execute('INSERT INTO settings(key,value) VALUES(?,?)', ('conversation_origin:'+sys.argv[2], json.dumps({'kind':'channel','provider':'feishu','channel_name':'Isolated QA'})))",
  ].join("\n"), dataDir, channel.id], { windowsHide: true });

  await page.goto(front + "/chat/" + desktop.id, { waitUntil: "domcontentloaded" });
  const toggle = page.getByRole("button", { name: "打开任务列表", exact: true });
  const open = async () => {
    if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
    await page.waitForFunction(() => {
      const region = document.querySelector("#chat-history-panel");
      return !!region && region.getBoundingClientRect().width >= 239 && !region.getAnimations().some(a => a.playState === "running");
    });
  };
  const rail = page.getByRole("complementary", { name: "任务列表" });
  const input = rail.getByRole("searchbox", { name: "搜索任务" });
  const source = rail.getByRole("tablist", { name: "会话来源" });
  const list = rail.getByRole("tabpanel");
  const desktopTab = source.getByRole("tab", { name: /桌面/ });
  const channelTab = source.getByRole("tab", { name: /渠道/ });
  const findRow = title => rail.locator(".conversation-row").filter({ hasText: title });
  const point = async locator => {
    const b = await locator.boundingBox();
    assert.ok(b);
    return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)];
  };

  await open();
  await input.waitFor();
  const initial = await point(input);
  const desktopBounds = await point(desktopTab);
  const channelBounds = await point(channelTab);
  assert.ok(Math.abs(desktopBounds[2] - channelBounds[2]) <= 1);
  assert.ok(desktopBounds[2] >= 100);
  const chatHeader = page.locator(".chat-shell-header");
  const sidebarHeader = rail.locator(".conversation-sidebar-header");
  assert.equal((await point(chatHeader))[3], (await point(sidebarHeader))[3]);
  await list.evaluate(el => el.scrollTop = 320);
  await page.waitForFunction(() => document.querySelector(".conversation-list").scrollTop >= 300);
  await desktopTab.focus();
  await page.keyboard.press("ArrowRight");
  assert.equal(await channelTab.getAttribute("aria-selected"), "true");
  await findRow("渠道验收记录").waitFor();
  assert.deepEqual(await point(input), initial);
  await page.keyboard.press("ArrowLeft");
  assert.equal(await desktopTab.getAttribute("aria-selected"), "true");
  await page.waitForFunction(() => document.querySelector(".conversation-list").scrollTop >= 300);

  const close = rail.getByRole("button", { name: "关闭任务列表" });
  await close.click();
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  assert.equal(await toggle.evaluate(el => el === document.activeElement), true);
  await page.waitForFunction(() => document.querySelector("#chat-history-panel").getBoundingClientRect().width <= 1);
  await open();
  await page.waitForFunction(() => document.querySelector(".conversation-list").scrollTop >= 300);

  const today = rail.getByRole("button", { name: /今天/ });
  await today.click();
  assert.equal(await today.getAttribute("aria-expanded"), "false");
  await today.click();
  assert.equal(await today.getAttribute("aria-expanded"), "true");
  await input.fill("找不到这个任务");
  await rail.getByText("没有匹配的对话").waitFor();
  await rail.getByRole("button", { name: "清除搜索" }).click();
  assert.equal(await input.inputValue(), "");
  await input.fill(longTitle.slice(0, 14));

  const row = findRow(longTitle);
  await row.waitFor();
  assert.equal(await row.locator("[aria-current=true]").count(), 1);
  const primary = row.locator(".history-row-primary");
  const before = await point(primary);
  const more = row.getByRole("button", { name: longTitle + "的更多操作", exact: true });
  await row.hover();
  assert.deepEqual(await point(primary), before);
  await more.click();
  const menu = page.getByRole("menu", { name: "对话操作" });
  await menu.waitFor();
  assert.deepEqual(await point(primary), before);
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  assert.equal(await more.evaluate(el => el === document.activeElement), true);
  await more.click();
  await menu.getByRole("menuitem", { name: "重命名" }).click();
  const rename = page.getByRole("dialog", { name: "重命名对话" });
  const newTitle = longTitle.slice(0, 14) + " · 已改名";
  await rename.getByRole("textbox", { name: "对话名称" }).fill(newTitle);
  await rename.getByRole("button", { name: "保存", exact: true }).click();
  await rename.waitFor({ state: "hidden" });
  await rail.getByText(newTitle, { exact: true }).waitFor();
  await page.getByRole("heading", { name: newTitle, exact: true }).waitFor();
  assert.equal((await api("GET", "/api/conversations/" + desktop.id)).title, newTitle);
  await findRow(newTitle).getByRole("button", {name: newTitle + "的更多操作", exact: true}).click();
  await menu.getByRole("menuitem", {name: "删除对话"}).click();
  const confirm = page.getByRole("dialog", {name: "删除对话"});
  await confirm.getByRole("button", {name: "取消", exact: true}).click();
  await confirm.waitFor({state: "hidden"});
  assert.equal((await api("GET", "/api/conversations/" + desktop.id)).title, newTitle);
  await page.screenshot({ path: join(evidenceDir, "sidebar-desktop.png") });

  await page.setViewportSize({ width: 1024, height: 768 });
  await open();
  assert.equal((await point(page.locator("#chat-history-panel")))[2], 240);
  assert.equal(await input.inputValue(), longTitle.slice(0, 14));

  await page.setViewportSize({ width: 390, height: 844 });
  await open();
  const drawer = page.getByRole("dialog", { name: "任务", exact: true });
  await drawer.waitFor();
  assert.equal(await input.inputValue(), longTitle.slice(0, 14));
  await input.press("Escape");
  assert.equal(await input.inputValue(), "");
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "hidden" });
  assert.equal(await toggle.evaluate(el => el === document.activeElement), true);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open();
  assert.equal(await drawer.evaluate(el => getComputedStyle(el).transitionDuration), "0s");
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  assert.ok(await drawer.evaluate(panel => panel.contains(document.elementFromPoint(16, 16))));
  assert.ok(await drawer.getByRole("button", { name: "关闭任务列表" }).evaluate(button => {
    const box = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }));
  await page.screenshot({ path: join(evidenceDir, "sidebar-narrow.png") });
  return {status:"PASS", real_backend:true, channel_origin:"seeded SQLite fixture", checks:[
    "source_keyboard_switch_and_stable_toolbar", "desktop_scroll_and_focus_restoration", "group_disclosure_and_search_clear",
    "stable_row_bounds_and_menu_focus", "rename_persists_and_updates_header", "narrow_drawer_and_reduced_motion",
  ]};
}
