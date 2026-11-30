import assert from "node:assert/strict";
import { join } from "node:path";

export async function runPageMotion({page, backendPort, frontendPort, controlToken, evidenceDir}) {
  const api = async (method, path, data) => {
    const response = await fetch("http://127.0.0.1:" + backendPort + path, {
      method,
      headers: {"Content-Type": "application/json", "X-Yilian-Control-Session": controlToken},
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    assert.ok(response.ok, method + " " + path + " " + response.status);
    return response.json();
  };
  const go = path => page.goto("http://127.0.0.1:" + frontendPort + path, {waitUntil: "domcontentloaded"});
  const coordinates = async locator => {
    const box = await locator.boundingBox();
    assert.ok(box);
    return [box.x, box.y, box.width, box.height].map(Math.round);
  };
  const waitForIndicator = async tabs => {
    await tabs.evaluate(el => Promise.all(el.querySelector(".ui-tabs-indicator").getAnimations().map(a => a.finished)));
    const active = await tabs.getByRole("tab", {selected:true}).boundingBox();
    const indicator = await tabs.locator(".ui-tabs-indicator").boundingBox();
    assert.ok(active && indicator && Math.abs(active.x-indicator.x)<2 && Math.abs(active.width-indicator.width)<2);
  };

  for (let index = 1; index <= 32; index++) {
    await api("POST", "/api/workspaces", {name: "动效样例 " + String(index).padStart(2, "0")});
  }
  const archived = await api("POST", "/api/workspaces", {name:"动效样例 归档"});
  await api("DELETE", "/api/workspaces/" + archived.id);
  await api("POST", "/api/knowledge/collections", {name:"测试集合，包含一段主要用来检查省略和固定位置的长标题"});

  await go("/workspaces");
  const states = page.getByRole("tablist", {name:"工作空间状态"});
  const active = states.getByRole("tab", {name:"使用中"});
  const archive = states.getByRole("tab", {name:"已归档"});
  const workspaceSearch = page.getByRole("textbox", {name:"搜索工作空间"});
  const workspaceScroll = page.locator(".workspace-overview-scroll");
  await page.getByText("动效样例 32", {exact:true}).waitFor();
  await waitForIndicator(states);
  const searchPosition = await coordinates(workspaceSearch);
  const activePosition = await coordinates(active);
  await workspaceSearch.fill("动效样例");
  await workspaceScroll.evaluate(el => el.scrollTop = 400);
  await page.waitForFunction(() => document.querySelector(".workspace-overview-scroll").scrollTop > 350);
  assert.deepEqual(await coordinates(workspaceSearch), searchPosition);
  await active.focus();
  await page.keyboard.press("ArrowRight");
  await page.getByText("动效样例 归档", {exact:true}).waitFor();
  assert.equal(await archive.getAttribute("aria-selected"), "true");
  await waitForIndicator(states);
  assert.deepEqual(await coordinates(active), activePosition);
  assert.equal(await workspaceSearch.inputValue(),"动效样例");
  await page.keyboard.press("ArrowLeft");
  await page.waitForFunction(() => document.querySelector(".workspace-overview-scroll").scrollTop > 350);
  await waitForIndicator(states);
  await page.screenshot({path:join(evidenceDir,"workspaces-motion.png")});

  const firstCard = workspaceScroll.locator(".workspace-project-card").first();
  await firstCard.locator("summary").click();
  await firstCard.getByRole("link", {name:"编辑空间"}).waitFor();
  await firstCard.getByRole("link", {name:"编辑空间"}).press("Escape");
  assert.equal(await firstCard.locator("details").evaluate(el=>el.open),false);
  assert.ok(await firstCard.locator("summary").evaluate(el=>document.activeElement===el));

  await go("/knowledge");
  const side = page.getByRole("complementary",{name:"知识集合"});
  const label = "测试集合，包含一段主要用来检查省略和固定位置的长标题";
  await side.getByRole("button",{name:new RegExp(label)}).waitFor();
  const knowledgeSearch = page.getByRole("textbox",{name:"搜索知识内容"});
  const knowledgePosition = await coordinates(knowledgeSearch);
  await side.getByRole("button",{name:new RegExp(label)}).click();
  assert.equal(await side.getByRole("button",{name:new RegExp(label)}).getAttribute("aria-current"),"page");
  assert.deepEqual(await coordinates(knowledgeSearch),knowledgePosition);
  const row = side.getByRole("button",{name:new RegExp(label)});
  assert.ok(await row.locator("span").evaluate(el=>el.scrollWidth > el.clientWidth));

  await go("/memory");
  const memoryTabs = page.getByRole("tablist",{name:"记忆层级"});
  await memoryTabs.getByRole("tab",{name:"长期记忆"}).waitFor();
  await page.getByRole("button",{name:"列表",exact:true}).click();
  const memorySearch = page.getByRole("textbox",{name:"搜索记忆"});
  await memorySearch.fill("验收关键词");
  const searchWidth = (await coordinates(memorySearch))[2];
  await memoryTabs.getByRole("tab",{name:"底层记忆"}).click();
  await waitForIndicator(memoryTabs);
  await memoryTabs.getByRole("tab",{name:"长期记忆"}).click();
  assert.equal(await memorySearch.inputValue(),"验收关键词");
  await page.getByRole("button",{name:"清除记忆搜索"}).click();
  assert.ok(await memorySearch.evaluate(el=>document.activeElement===el));
  assert.equal((await coordinates(memorySearch))[2],searchWidth);

  await go("/settings");
  const settings = page.locator(".settings-overview-more");
  const heading = page.getByRole("heading",{name:"全局设置"});
  const headingPosition = await coordinates(heading);
  await settings.locator("summary").click();
  assert.equal(await settings.evaluate(el=>el.open),true);
  await settings.getByRole("heading",{name:"高级配置"}).waitFor();
  await settings.locator("summary").click();
  assert.equal(await settings.evaluate(el=>el.open),false);
  assert.deepEqual(await coordinates(heading),headingPosition);

  await page.emulateMedia({reducedMotion:"reduce"});
  await page.setViewportSize({width:390,height:844});
  for (const path of ["/workspaces", "/memory", "/knowledge", "/settings"]) {
    await go(path);
    await page.waitForFunction(()=>!!document.querySelector(".page-header h1"));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth),path);
    if (path==="/workspaces") {
      await archive.click();
      const transition = await states.locator(".ui-tabs-indicator").evaluate(el=>getComputedStyle(el).transitionDuration);
      assert.equal(transition,"0s");
      await page.getByText("动效样例 归档",{exact:true}).waitFor();
      await page.screenshot({path:join(evidenceDir,"workspaces-narrow.png")});
    }
  }
  return {status:"PASS", real_backend:true, checks:[
    "workspace_toolbar_scroll_restoration_and_keyboard_tabs", "row_action_menu_restores_focus",
    "knowledge_long_names_and_stable_toolbar","memory_search_survives_tabs","settings_disclosure_keeps_heading",
    "narrow_workspaces_memory_knowledge_settings_and_reduced_motion",
  ]};
}
