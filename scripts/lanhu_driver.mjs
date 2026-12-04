/**
 * 蓝湖独立驱动：在没有 ZCode 内置浏览器 / mcp__node_repl__js 的环境里，自己起一个
 * 浏览器并构造出 lanhu_nav.mjs、lanhu_export.mjs、lanhu_spec.mjs 需要的 tab 对象。
 *
 * tab 需要的最小接口（与 ZCode 一致）：
 *   tab.playwright.evaluate(fn, arg) / locator / getByText / getByRole
 *   tab.playwright.waitForLoadState({state}) / waitForTimeout(ms)
 *   tab.goto(url)
 *   tab.cua.keypress({keys})
 *
 * 登录态来源，按优先级：
 *   1. 显式传入的 stateFile（playwright storageState JSON）
 *   2. 环境变量 LANHU_STATE 指向的文件
 *   3. 技能目录下的 .lanhu-state.json（登录过一次后自动保存）
 *   4. ZCode 内置浏览器分区里的明文 cookie（~/.agents 场景常用）
 * 全都没有时：打开有头浏览器让用户自行登录，登录成功后自动落盘。
 *
 * 命令行用法：
 *   node lanhu_driver.mjs check                       # 检查浏览器/ImageMagick/登录态
 *   node lanhu_driver.mjs login                       # 打开有头浏览器登录并保存登录态
 *   node lanhu_driver.mjs teams                       # 列出账号下的团队
 *   node lanhu_driver.mjs export <设计图链接...>       # 批量导出（默认 ~/Downloads/lanhu_profile）
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_DIR = path.resolve(__dirname, "..");
const DEFAULT_STATE_FILE = path.join(SKILL_DIR, ".lanhu-state.json");
const BASE = "https://lanhuapp.com";
const ZCODE_COOKIE_DB = path.join(
  os.homedir(),
  "Library/Application Support/ZCode/session/Partitions/zcode-embedded-browser/Cookies"
);
const MAGICK = "/opt/homebrew/bin/magick";

/* --------------------------- 依赖与环境检查 --------------------------- */

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch (e) {
    return false;
  }
}

/** 找到可用的浏览器可执行文件；找不到返回 null。 */
export function findBrowser() {
  const explicit = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  if (explicit && exists(explicit)) return { path: explicit, kind: "env" };

  // playwright 下载的 Chromium：挑版本号最大的那个
  const cacheRoot =
    process.env.PLAYWRIGHT_BROWSERS_PATH || path.join(os.homedir(), "Library/Caches/ms-playwright");
  if (exists(cacheRoot)) {
    const candidates = [];
    for (const dir of fs.readdirSync(cacheRoot)) {
      if (!/^chromium-\d+$/.test(dir)) continue;
      const root = path.join(cacheRoot, dir);
      for (const rel of [
        "chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        "chrome-mac/Chromium.app/Contents/MacOS/Chromium",
        "chrome-linux/chrome",
      ]) {
        const p = path.join(root, rel);
        if (exists(p)) candidates.push({ path: p, kind: "playwright", version: Number(dir.split("-")[1]) });
      }
    }
    if (candidates.length) {
      candidates.sort((a, b) => b.version - a.version);
      return candidates[0];
    }
  }

  // 系统 Chrome：playwright 可以直接驱动，不需要额外下载
  const systemChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (exists(systemChrome)) return { path: systemChrome, kind: "system-chrome" };

  return null;
}

/** ImageMagick 检查：切图缩放与预览图都依赖它。 */
export function findMagick() {
  const candidates = [MAGICK, "/usr/local/bin/magick", "/opt/homebrew/bin/convert", "/usr/bin/convert"];
  return candidates.find(exists) || null;
}

function loadPlaywrightCore() {
  // 1) 显式指定  2) 全局 node_modules（npm root -g）下的 @playwright/cli / playwright  3) 直接 import
  let globalRoot = null;
  try {
    globalRoot = execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim();
  } catch (e) {}

  const roots = [
    process.env.PLAYWRIGHT_CORE_PATH,
    globalRoot && path.join(globalRoot, "@playwright", "cli", "node_modules", "playwright-core"),
    globalRoot && path.join(globalRoot, "playwright-core"),
    globalRoot && path.join(globalRoot, "playwright", "node_modules", "playwright-core"),
  ].filter(Boolean);

  for (const root of roots) {
    const entry = path.join(root, "index.mjs");
    if (exists(entry)) return import("file://" + entry);
  }
  // 兜底：当前进程能解析到 playwright-core 就用
  return import("playwright-core");
}

function browserInstallHint() {
  return [
    "未找到可用的 Chromium / Chrome，无法执行蓝湖导出。",
    "任选一种方式安装后重试：",
    "  1) 已装 @playwright/cli：playwright-cli install-browser chromium",
    "  2) 用 npx：npx playwright install chromium",
    "  3) 安装 Google Chrome 桌面版（playwright 会直接驱动系统 Chrome）",
  ].join("\n");
}

function magickInstallHint() {
  return "未找到 ImageMagick（切图缩放/@2x/@3x 与预览图依赖它）：brew install imagemagick";
}

/* ----------------------------- 登录态获取 ----------------------------- */

/** 从 ZCode 内置浏览器的明文 cookie 库里读蓝湖 cookie。 */
function readZCodeCookies() {
  if (!exists(ZCODE_COOKIE_DB)) return null;
  let rows;
  try {
    const out = execFileSync(
      "sqlite3",
      [
        "-json",
        ZCODE_COOKIE_DB,
        "select host_key,name,value,path,is_secure,is_httponly,expires_utc,samesite,is_persistent from cookies where host_key like '%lanhuapp%' and length(value)>0",
      ],
      { encoding: "utf8" }
    );
    rows = JSON.parse(out || "[]");
  } catch (e) {
    return null;
  }
  if (!rows.length) return null;
  const sameSite = { [-1]: "Lax", 0: "None", 1: "Lax", 2: "Strict" };
  return rows.map((r) => {
    const c = {
      name: r.name,
      value: r.value,
      domain: r.host_key,
      path: r.path || "/",
      secure: !!r.is_secure,
      httpOnly: !!r.is_httponly,
    };
    if (r.is_persistent && r.expires_utc) {
      c.expires = Math.floor(r.expires_utc / 1000000 - 11644473600);
    }
    if (r.samesite in sameSite) c.sameSite = sameSite[r.samesite];
    return c;
  });
}

/** 读取已保存的 storageState。 */
function readState(file) {
  if (!file || !exists(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    return null;
  }
}

function saveState(file, context) {
  return context
    .storageState({ indexedDB: true })
    .then((state) => fs.writeFileSync(file, JSON.stringify(state, null, 2)))
    .catch(() => {});
}

/** 通过接口判断登录态：401 / code=30001 视为未登录。 */
export async function checkAuth(tab) {
  const res = await tab.playwright.evaluate(async () => {
    const r = await fetch("/api/account/user_teams", {
      credentials: "include",
      headers: { Accept: "application/json" },
    });
    return { status: r.status, body: (await r.text()).slice(0, 200) };
  });
  if (res.status === 401 || res.body.includes("30001")) {
    return { ok: false, reason: "未登录蓝湖账号，或登录态已过期" };
  }
  if (res.status !== 200) return { ok: false, reason: `接口返回 HTTP ${res.status}` };
  return { ok: true };
}

function loginHint(stateFile) {
  return [
    "蓝湖登录态无效或已过期。请任选一种方式处理：",
    "  1) 运行 `node scripts/lanhu_driver.mjs login`，在弹出的浏览器里登录，登录态会保存到",
    `     ${stateFile}`,
    "  2) 在 ZCode 内置浏览器里登录蓝湖后重试（会自动读取它的 cookie）",
  ].join("\n");
}

/* ------------------------------ 构造 tab ------------------------------ */

/**
 * 创建浏览器与 tab。
 * @param {object} opts
 * @param {boolean} opts.headed 有头模式（登录/调试用）
 * @param {string}  opts.stateFile 登录态文件，默认技能目录 .lanhu-state.json
 * @param {boolean} opts.allowLogin 未登录时是否提示登录后等待用户操作（默认 true）
 * @param {string}  opts.outDir 登录态文件不存在时用于提示
 */
export async function createTab(opts = {}) {
  const {
    headed = false,
    stateFile = process.env.LANHU_STATE || DEFAULT_STATE_FILE,
    allowLogin = true,
  } = opts;

  const browserPath = findBrowser();
  if (!browserPath) throw new Error(browserInstallHint());

  const { chromium } = await loadPlaywrightCore();
  const browser = await chromium.launch({
    headless: !headed,
    executablePath: browserPath.path,
    args: ["--disable-blink-features=AutomationControlled"],
  });
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });

  // 注入登录态：显式 state 文件优先，其次 ZCode 明文 cookie
  const state = readState(stateFile);
  if (state && Array.isArray(state.cookies) && state.cookies.length) {
    await context.addCookies(state.cookies);
  } else {
    const cookies = readZCodeCookies();
    if (cookies && cookies.length) await context.addCookies(cookies);
  }

  const page = await context.newPage();
  await page.goto(BASE + "/", { waitUntil: "domcontentloaded" });

  const tab = {
    goto: (url) => page.goto(url, { waitUntil: "domcontentloaded" }),
    playwright: {
      evaluate: (fn, arg) => page.evaluate(fn, arg),
      locator: (sel) => page.locator(sel),
      getByText: (t, o) => page.getByText(t, o),
      getByRole: (r, o) => page.getByRole(r, o),
      waitForLoadState: (o) => page.waitForLoadState(o),
      waitForTimeout: (ms) => page.waitForTimeout(ms),
    },
    cua: {
      keypress: async ({ keys }) => {
        for (const k of keys) await page.keyboard.press(k);
      },
    },
  };

  const auth = await checkAuth(tab);
  if (!auth.ok) {
    if (!allowLogin) {
      await browser.close();
      throw new Error(`${auth.reason}\n${loginHint(stateFile)}`);
    }
    console.error(`[蓝湖] ${auth.reason}`);
    console.error(`[蓝湖] 已打开浏览器，请在页面中完成登录（限时 5 分钟）…`);
    if (!headed) {
      // 无头模式下用户看不见页面，直接改成有头重新打开更可控
      await browser.close();
      return createTab({ ...opts, headed: true });
    }
    const deadline = Date.now() + 5 * 60 * 1000;
    let loggedIn = false;
    while (Date.now() < deadline) {
      await page.waitForTimeout(3000);
      if ((await checkAuth(tab)).ok) {
        loggedIn = true;
        break;
      }
    }
    if (!loggedIn) {
      await browser.close();
      throw new Error(`登录超时。\n${loginHint(stateFile)}`);
    }
    await saveState(stateFile, context);
    console.error(`[蓝湖] 登录成功，登录态已保存到 ${stateFile}`);
  } else if (!exists(stateFile)) {
    // 首次成功：把当前 cookie 落盘，后续不依赖 ZCode
    await saveState(stateFile, context);
  }

  const close = () => browser.close();
  return { tab, browser, context, page, close, stateFile };
}

/* -------------------------------- CLI -------------------------------- */

async function main() {
  const [, , cmd = "check", ...rest] = process.argv;

  if (cmd === "check") {
    const b = findBrowser();
    const m = findMagick();
    console.log(`浏览器：${b ? `${b.path} (${b.kind})` : "未找到"}`);
    console.log(`ImageMagick：${m || "未找到"}`);
    if (!b) console.log("\n" + browserInstallHint());
    if (!m) console.log("\n" + magickInstallHint());
    try {
      const { tab, close, stateFile } = await createTab({ allowLogin: false });
      const nav = await import("./lanhu_nav.mjs");
      const teams = await nav.listTeams(tab);
      console.log(`登录态：有效（${teams.length} 个团队），state 文件 ${stateFile}`);
      await close();
    } catch (e) {
      console.log(`登录态：${e.message.split("\n")[0]}`);
      if (!String(e.message).includes("未找到可用的 Chromium")) console.log(loginHint(DEFAULT_STATE_FILE));
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === "login") {
    const { close, stateFile } = await createTab({ headed: true });
    await close();
    console.log(`登录态已保存：${stateFile}`);
    return;
  }

  if (cmd === "teams") {
    const { tab, close } = await createTab();
    const nav = await import("./lanhu_nav.mjs");
    const teams = await nav.listTeams(tab);
    console.log(JSON.stringify(teams, null, 2));
    await close();
    return;
  }

  if (cmd === "export") {
    if (!rest.length) throw new Error("用法：node lanhu_driver.mjs export <设计图链接> [更多链接...]");
    const magick = findMagick();
    if (!magick) throw new Error(magickInstallHint());
    const { tab, close } = await createTab();
    try {
      const exporter = await import("./lanhu_export.mjs");
      const outDir = path.join(os.homedir(), "Downloads", "lanhu_profile");
      const result = await exporter.exportDesigns(tab, { urls: rest, outDir, montage: true, scales: [2, 3] });
      console.log(JSON.stringify(result, null, 2));
    } finally {
      await close();
    }
    return;
  }

  throw new Error(`未知命令：${cmd}\n可用：check | login | teams | export`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message || e);
    process.exit(1);
  });
}
