import {isIP} from 'node:net';
import {PLATFORMS, accountTypesFor} from '../platforms.mjs';
import {accountPlatformOf} from '../login-modes.mjs';

// Only the existing commerce adapters know how to check an identity. These
// additional entries are launch destinations for a human in the selected profile.
const categories = [
  ['电商与采购', [
    ['amazon','Amazon','www.amazon.com'], ['ebay','eBay','www.ebay.com'],
    ['shopee','Shopee','shopee.com'], ['aliexpress','AliExpress','www.aliexpress.com']
  ]],
  ['内容与社交', [
    ['xiaohongshu','小红书','www.xiaohongshu.com'], ['kuaishou','快手','www.kuaishou.com'],
    ['bilibili','哔哩哔哩','www.bilibili.com'], ['weibo','微博','weibo.com'],
    ['zhihu','知乎','www.zhihu.com'], ['wechatmp','微信公众平台','mp.weixin.qq.com'],
    ['tiktok','TikTok','www.tiktok.com'], ['youtube','YouTube','www.youtube.com'],
    ['instagram','Instagram','www.instagram.com'], ['facebook','Facebook','www.facebook.com'],
    ['x','X','x.com'], ['linkedin','LinkedIn','www.linkedin.com']
  ]],
  ['办公与协作', [
    ['feishu','飞书','www.feishu.cn'], ['dingtalk','钉钉','www.dingtalk.com'],
    ['wecom','企业微信','work.weixin.qq.com'], ['google','Google','accounts.google.com'],
    ['microsoft','Microsoft','account.microsoft.com'], ['notion','Notion','www.notion.so']
  ]],
  ['开发与工具', [
    ['github','GitHub','github.com'], ['gitee','Gitee','gitee.com'],
    ['aliyun','阿里云','www.aliyun.com'], ['tencentcloud','腾讯云','cloud.tencent.com']
  ]]
];
const webTypes = ['personal','business','creator','advertiser'];
const webPlatforms = categories.flatMap(([category,sites])=>sites.map(([id,label,domain])=>({
  id,label,domain,category,types:webTypes,automatic:[]
})));
// A login family is shared even between different roles and custom subdomains.
const families = {
  pdd:['pinduoduo.com','yangkeduo.com'], taobao:['taobao.com','tmall.com','1688.com'],
  jd:['jd.com'], douyin:['douyin.com','jinritemai.com','bytedance.com'],
  google:['google.com','youtube.com'], microsoft:['microsoft.com','live.com','office.com'],
  x:['x.com','twitter.com'], tencentcloud:['cloud.tencent.com'], wecom:['work.weixin.qq.com'],
  wechatmp:['mp.weixin.qq.com']
};
const family = {tmall:'taobao',ali1688:'taobao',youtube:'google'};
export const platforms = [
  ...PLATFORMS.map(({id,label})=>{
    const automatic=accountTypesFor(id);
    return {id,label,category:'电商与采购',types:id==='pdd'?[...automatic,'buyer']:automatic,automatic};
  }),
  ...webPlatforms,
  {id:'custom',label:'自定义网站',category:'其他',types:webTypes,automatic:[]}
].map(p=>{
  const scope=family[p.id] || p.id;
  const domains=families[scope] || (p.domain ? [p.domain.replace(/^www\./,'')] : []);
  return {...p,scope,domains};
});

export const platformEntry = id => platforms.find(p=>p.id===id);
export const automatic = row => !!platformEntry(row.platform)?.automatic.includes(row.accountType || 'seller');

// Custom sites use a saved public HTTPS page. No direct URL argument is
// accepted by open/login, and no query string or credentials are stored.
export function siteUrl(value) {
  if (typeof value!=='string'||value.length>500||!/^https:\/\/[^/]/i.test(value) ||
      /[\s\\?#@\x00-\x1f\x7f]/.test(value)) return '';
  try {
    const url=new URL(value);
    const h=url.hostname;
    if (url.protocol!=='https:' || url.port || url.username || url.password || isIP(h) ||
        h.length>253 || !h.includes('.') || h.split('.').some(s=>!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(s)) ||
        /(?:^|\.)(?:localhost|local|internal|lan|home|arpa|invalid|onion)$/i.test(h)) return '';
    return url.href;
  } catch {return '';}
}

export function accountSite(row) {
  if (automatic(row)) return accountPlatformOf(row);
  const p=platformEntry(row.platform);
  if (!p?.types.includes(row.accountType)) return null;
  const homeUrl=p.id==='custom' ? siteUrl(row.shelfhub?.siteUrl) :
    p.id==='pdd' ? 'https://mobile.yangkeduo.com/' : 'https://'+p.domain+'/';
  return homeUrl ? {homeUrl,loginUrl:homeUrl} : null;
}

// Use an explicit scope for known login systems and group other subdomains
// under the same site. Deliberately conservative for unknown public suffixes.
export function loginScope(row) {
  if (row.platform!=='custom') return platformEntry(row.platform)?.scope || '';
  const site=siteUrl(row.shelfhub?.siteUrl);
  if (!site) return '';
  const host=new URL(site).hostname;
  const preset=platforms.find(p=>p.domains.some(d=>host===d || host.endsWith('.'+d)));
  if (preset) return preset.scope;
  const parts=host.split('.');
  const count=/\.(?:com|net|org|gov|co|edu|ac)\.[a-z]{2}$/.test(host) ? 3 : 2;
  return 'web:'+parts.slice(-count).join('.');
}

export function conflicts(a,b) {
  const sa=loginScope(a),sb=loginScope(b);
  return !sa || !sb || sa===sb;
}
