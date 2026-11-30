import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function processTree(pid) {
  assert.ok(Number.isSafeInteger(pid));
  const command = [
    "$items=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,KernelModeTime,UserModeTime,WorkingSetSize)",
    "$ids=[System.Collections.Generic.HashSet[int]]::new()",
    "[void]$ids.Add(" + pid + ")",
    "do{$changed=$false;foreach($p in $items){if($ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)){$changed=$true}}}while($changed)",
    "$cpu=0L;$bytes=0L;foreach($p in $items){if($ids.Contains([int]$p.ProcessId)){$cpu+=[long]$p.KernelModeTime+[long]$p.UserModeTime;$bytes+=[long]$p.WorkingSetSize}}",
    "@{at=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds();cpu=[double]$cpu/10000;bytes=$bytes;processes=$ids.Count}|ConvertTo-Json -Compress",
  ].join(";");
  return JSON.parse(
    (await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command], { windowsHide: true }))
      .stdout,
  );
}
async function inspect(host, widget, sampleMs = 6000) {
  const first = await processTree(host.child.pid);
  const start = widget ? await widget.evaluate(() => window.desktopQATimerCalls) : 0;
  await delay(sampleMs);
  const end = widget ? await widget.evaluate(() => window.desktopQATimerCalls) : 0;
  const last = await processTree(host.child.pid);
  return {
    wall_ms: last.at - first.at,
    one_core_cpu_pct: Number(((100 * (last.cpu - first.cpu)) / (last.at - first.at)).toFixed(2)),
    tree_working_set_mib: Number((last.bytes / 1048576).toFixed(2)),
    widget_js_timer_callbacks: end - start,
    processes: last.processes,
  };
}
export async function measureDesktop(host, legacy, invoke, until) {
  await delay(4000);
  const phases = { closed: await inspect(host) };
  await invoke(host.main, "desktop_widget_set", { open: true });
  const widget = await until(
    async () => host.context.pages().find((p) => p.url().includes("/floating/desktop-widget")),
    "benchmark widget",
  );
  await widget.addInitScript(() => {
    window.desktopQATimerCalls = 0;
    for (const name of ["setInterval", "setTimeout"]) {
      const original = window[name];
      window[name] = (callback, ms, ...args) =>
        original.call(
          window,
          typeof callback === "function"
            ? function (...values) {
                window.desktopQATimerCalls++;
                return callback.apply(this, values);
              }
            : callback,
          ms,
          ...args,
        );
    }
  });
  await widget.reload({ waitUntil: "domcontentloaded" });
  await widget
    .locator("time, .desktop-widget, .dw-workbench, [aria-label='桌面小组件']")
    .first()
    .waitFor({ timeout: 5000 })
    .catch(() => {});
  await delay(1500);
  phases.idle = await inspect(host, widget);
  if (!legacy) {
    await widget.getByRole("button", { name: "编辑布局", exact: true }).first().click();
    phases.editing = await inspect(host, widget);
    const grip = widget.locator(".dw-grip").first();
    const box = await grip.boundingBox();
    assert.ok(box);
    const x = box.x + box.width / 2,
      y = box.y + box.height / 2;
    await widget.mouse.move(x, y);
    await widget.mouse.down();
    const frames = widget.evaluate(
      () =>
        new Promise((resolve) => {
          const values = [];
          let last = 0;
          function frame(now) {
            if (last) values.push(now - last);
            last = now;
            if (values.length < 60) requestAnimationFrame(frame);
            else resolve(values);
          }
          requestAnimationFrame(frame);
        }),
    );
    for (let i = 0; i < 50; i++) {
      await widget.mouse.move(x + (i % 10) * 2, y + (i % 15));
      await delay(16);
    }
    await widget.mouse.up();
    const times = await Promise.race([frames, delay(4500).then(() => [])]);
    phases.drag = times.length
      ? {
          frames: times.length,
          p95_ms: Number(times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1].toFixed(2)),
        }
      : { state: "no animation frames sampled" };
    await widget.getByRole("button", { name: "取消", exact: true }).first().click();
  }
  // Request fullscreen only on this test process's own private-desktop window.
  const fixture = spawn("python", ["-X", "utf8", join(import.meta.dirname, "desktop-workbench-window.py")], {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    const state = await Promise.race([
      once(fixture.stdout, "data").then(([data]) => String(data).trim()),
      once(fixture, "exit").then(() => "unavailable"),
      delay(5000).then(() => "timeout"),
    ]);
    if (state === "foreground") {
      await delay(2000);
      const hidden = legacy ? undefined : !(await invoke(host.main, "desktop_workbench_monitors")).visible;
      phases.fullscreen = { ...(await inspect(host, widget)), widget_hidden: hidden };
    } else phases.fullscreen = { state: "private desktop could not foreground its test window", fixture: state };
  } finally {
    if (fixture.exitCode === null) fixture.kill();
  }
  return phases;
}
