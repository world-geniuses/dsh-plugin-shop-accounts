import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { platformOf, looksLikeLoginPage } from '../platforms.mjs';
import { accountSite, automatic } from './sites.mjs';
import { browserManager, markedResult } from './browser.mjs';

const exec = promisify(execFile);
const marker = '__SHELFHUB_RESULT__';

// The driver is passed as source to Ego's own Node runtime. All caller input is
// serialized data. Only registered accounts may open their stored website.
export async function browserProbe(params) {
  const list = await globalThis.profiles();
  const binding = list.filter(p => String(p.id) === params.profileId);
  if (binding.length !== 1 || binding[0].isDefault || binding[0].name !== params.profileName)
    throw Error('configuration changed');
  const task = await globalThis.createTaskSpace(params.space, {profileId: binding[0].id});
  // Check what the browser actually opened before navigating to a shop.
  const spaces = await globalThis.listTaskSpaces();
  const opened = spaces.filter(s => s.name === params.space &&
    String(s.spaceId ?? s.id) === String(task.spaceId));
  if (opened.length !== 1 || String(opened[0].profileId) !== params.profileId)
    throw Error('unexpected task profile');
  const page = await task.page('p1');
  if (params.human) {
    await page.goto(params.url, {timeout: 20000});
    await task.handOff();
    return {handed: true};
  }
  let ip;
  if (params.ip) {
    await page.goto('https://api.ipify.org?format=json', {timeout: 10000});
    if (new URL(await page.url()).origin !== 'https://api.ipify.org') throw Error('network');
    ip = await page.evaluate(() => JSON.parse(document.body.innerText).ip);
  }
  await page.goto(params.inspect ? 'about:blank' : params.url, {timeout: 20000});
  const environment = await page.evaluate(() => ({
    browser: navigator.userAgent, platform: navigator.platform, language: navigator.language,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    screen: [screen.width, screen.height].join(' × '), scale: window.devicePixelRatio
  }));
  if (params.ip) environment.ip = ip;
  if (params.inspect) return {environment};
  const selector = params.selector;
  try {
    await page.waitForFunction(s => [...document.querySelectorAll(s)].some(el =>
      el.getClientRects().length && el.innerText?.trim()), selector, {timeout: 6500});
  } catch { /* login, verification and unknown versions are handled below */ }
  const evidence = await page.evaluate(({selector, expected}) => {
    const elements = Array.from(document.querySelectorAll(selector)).filter(el =>
      el.getClientRects().length && getComputedStyle(el).visibility === 'visible' &&
      !el.closest('main article,table,[role="listbox"],[role="option"],[role="dialog"]') &&
      (el.matches('[data-testid="shop-name"],[data-testid="mall-name"],[data-testid="store-name"]') ||
       el.closest('header,nav,[role="banner"],[class*="header" i],[class*="userInfo" i],[class*="user-info" i],[class*="topbar" i],[class*="shop-info" i],[class*="mall-info" i]')));
    const names = new Set(elements.map(el => el.innerText?.trim().normalize('NFC')).filter(Boolean));
    const verification = /请完成验证|安全验证|拖动滑块|请依次点击/.test(document.body.innerText.slice(0, 2500));
    return {count: names.size, exact: names.has(expected), verification,
      address: location.origin + location.pathname};
  }, {selector, expected: params.name});
  const challenge = evidence.verification;
  if (challenge) await task.handOff();
  return {environment, evidence, handed: challenge};
}

// Finish only a successfully completed probe in the next Ego round.
// Never claim a window that a person opened or took over.
export async function finishProbe(space) {
  const task = await globalThis.useTaskSpace(space);
  await task.finish({keep: []});
}

const sellerSelector = ['[data-testid="shop-name"]','[data-testid="store-name"]','[data-testid="mall-name"]',
  '[class*="shopName"]','[class*="shop-name"]','[class*="mallName"]','[class*="mall-name"]',
  '[class*="shop_name"]','[class*="store-name"]','[class*="storeName"]'].join(',');
const buyerSelector = ['[class*="user-nick"]','[class*="login-info-nick"]','[class*="nickName"]',
  '[class*="user-name"]','[data-testid="user-name"]'].join(',');

export function classify(row, evidence) {
  if (!automatic(row)) return 'unknown';
  if (!evidence?.address || evidence.verification) return evidence?.verification ? 'challenge' : 'unknown';
  const platform = accountSite(row);
  const url = new URL(evidence.address);
  if (looksLikeLoginPage(evidence.address, platformOf(row.platform), row.accountType)
    || url.hostname.startsWith('login.')) return 'login';
  const allowed = [platform.homeUrl, platform.workUrl].filter(Boolean).map(v => new URL(v).origin);
  if (!allowed.includes(url.origin) || evidence.count !== 1) return 'unknown';
  return evidence.exact === true ? 'verified' : 'mismatch';
}

export function createEgoDriver(browser = browserManager()) {
  return {
    async profiles() { return (await browser.session()).profiles; },
    async session() {
      const {profiles,cli} = await browser.session();
      // Pin this verified executable for the entire operation, including the finish round.
      return {profiles:async () => profiles, visit:(row,action,options)=>visit(cli,row,action,options)};
    }
  };
}

async function visit(cli,row,action,{ip}) {
  const platform = accountSite(row);
  const human = ['login', 'open'].includes(action);
  if (!platform || (!automatic(row) && !human && action!=='inspect')) throw Error('platform');
  const url = (action === 'login' ? platform.loginUrl : platform.homeUrl) || platform.homeUrl;
  if (!url?.startsWith('https://')) throw Error('platform');
  const params = {profileId: row.egoProfile, profileName: row.egoProfileName, name: row.name,
    url, space: 'ShelfHub-' + row.id + '-' + randomUUID().slice(0, 8),
    selector: row.accountType === 'buyer' ? buyerSelector : sellerSelector,
    inspect: action === 'inspect', ip, human};
  const source = 'const probe = (' + browserProbe.toString() + ');\n' +
    'console.log("' + marker + '" + JSON.stringify(await probe(' + JSON.stringify(params) + ')));';
  if (!cli) throw Error('cli');
  const streams = await exec(cli, ['nodejs','-e',source], {
    timeout: 60000, windowsHide: true, maxBuffer: 256 * 1024, encoding: 'utf8'
  });
  const result = markedResult(streams,marker);
  if (human && !result.handed) throw Error('handoff');
  if (!result.handed) {
    const finish = 'await (' + finishProbe.toString() + ')(' + JSON.stringify(params.space) + ');';
    await exec(cli, ['nodejs','-e',finish], {timeout:12000, windowsHide:true, maxBuffer:262144});
  }
  if (ip && !isIP(result.environment?.ip || '')) throw Error('network');
  return {status: human || params.inspect ? undefined : classify(row, result.evidence),
    environment: result.environment};
}
