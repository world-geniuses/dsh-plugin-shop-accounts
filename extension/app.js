'use strict';
const desktop = window.shelfhubDesktop;
const $ = s => document.querySelector(s);
const icons = {
  plus:'M12 5v14M5 12h14',close:'m6 6 12 12M6 18 18 6',
  refresh:'M20 10a8 8 0 1 0-2 8M20 4v6h-6', search:'M20 20l-4.7-4.7M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0',
  edit:'M4 20l5-1L20 8l-4-4L5 15zM13 7l4 4', open:'M14 4h6v6M20 4 10 14M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-6',
  folder:'M3 6a1 1 0 0 1 1-1h6l2 2h8a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1zM3 10h18',
  monitor:'M3 4h18v13H3zM12 17v3m-4 0h8'
};
function glyph(key) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('viewBox','0 0 24 24');
  svg.setAttribute('aria-hidden','true');
  const path = document.createElementNS(svg.namespaceURI,'path');
  path.setAttribute('d',icons[key]);
  svg.append(path); svg.classList.add('icon');
  return svg;
}
for (const el of document.querySelectorAll('[data-icon]')) el.prepend(glyph(el.dataset.icon));
const labels = {unknown:'待核对',verified:'已核对',login:'待登录',mismatch:'名称不符',challenge:'需验证',
  inspect:'环境检测',check:'核对身份',add:'添加账号',update:'编辑绑定',baseline:'确认基准',open:'打开账号',confirm:'人工核对',confirmed:'人工确认',
  acquire:'占用账号',renew:'续期',release:'释放账号',pause:'暂停',resume:'启用',ok:'完成',handed:'已交接',
  IDENTITY:'身份未确认',DRIFT:'环境变化',BUSY:'已占用',PROFILE:'配置异常',CONFLICT:'版本冲突',OPERATION:'操作失败'};
const envLabels = {browser:'浏览器',platform:'系统',zone:'时区',language:'语言',screen:'屏幕',scale:'缩放倍数',ip:'公网 IP'};
let session, accounts = [], platforms = [], view = 'accounts', toastTimer;
const pending = new Set();
function el(tag,cls='',text='') {
  const item = document.createElement(tag);
  item.className = cls; item.textContent = text; return item;
}
function button(label,action,row,cls='',icon) {
  const b = el('button',cls,label);
  b.type = 'button'; b.dataset.action = action;
  if (row) b.dataset.id = row.id;
  if (icon) b.prepend(glyph(icon));
  return b;
}
function note(text, error = false) {
  const t = $('#toast');
  t.textContent = text; t.hidden = false; t.classList.toggle('bad',error);
  if ($('#panel').open) $('.modal').append(t); else document.body.append(t);
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.hidden = true, 4800);
}
$('#panel').onclose = () => { document.body.append($('#toast')); };
function showModal(title, ...items) {
  $('h2').textContent = title;
  $('#content').replaceChildren(...items);
  if (!$('#panel').open) $('#panel').showModal();
}
function connection(connected) {
  $('#pair').hidden = connected;
  $('nav').hidden = !connected;
  $('#connection').disabled = !connected;
  $('#connection span').textContent = connected ? '本机已连接' : '未连接';
  $('#connection').title = connected ? '管理本机连接' : '';
  for (const item of ['dashboard','history','browser']) $('#' + item).hidden = !connected || item !== (view === 'accounts' ? 'dashboard' : view);
  document.querySelectorAll('nav [data-view]').forEach(b => b.classList.toggle('selected', b.dataset.view === view));
}
async function api(action,args={},port=session?.port) {
  if (desktop) return desktop.call(action,args);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('请检查配对码');
  const headers = {'Content-Type':'application/json'};
  if (action !== 'connect') headers.Authorization = 'Bearer ' + session.key;
  const resp = await fetch('http://127.0.0.1:' + port + '/api', {
    method:'POST', headers, redirect:'error', credentials:'omit',
    body: JSON.stringify({action,args}),signal:AbortSignal.timeout(90000)
  }).catch(() => {throw Error('本地服务未响应，请确认已启动，再刷新此页');});
  const result = await resp.json();
  if (!result.ok) {
    if (resp.status === 403) { $('#panel').close(); connection(false); }
    throw Error(result.error);
  }
  return result.data;
}
$('#pairForm').onsubmit = async event => {
  event.preventDefault();
  const button = $('#pairForm button'); button.disabled = true;
  try {
    const match = /^(\d{1,5})\.([a-f0-9]{32})$/.exec($('#code').value.trim());
    if (!match) throw Error('请粘贴完整的配对码，包含前面的端口号');
    const port = Number(match[1]);
    const {key} = await api('connect',{code:match[2]},port);
    session = {port,key};
    await chrome.storage.local.set({session}); $('#code').value = '';
    await refresh();
  } catch (e) { note(e.message,true); } finally { button.disabled = false; }
};
const time = v => v ? new Date(v).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}) : '暂无记录';
const platformName = id => platforms.find(p => p.id === id)?.label || id;
const siteName = row => row.siteName || platformName(row.platform);
const accountTypes = {buyer:'买家', seller:'商家', personal:'个人', business:'企业',creator:'创作者',advertiser:'广告主'};
function filterOptions(selector,title,entries) {
  const select=$(selector),before=select.value;
  const items=[...new Map(entries)].filter(([key])=>key);
  options(select,[['',title],...items],items.some(([k])=>k===before)?before:'');
}
function stack(title,desc,cls='') {
  const box = el('div','stack');
  box.append(el('strong',cls,title),el('small','',desc)); return box;
}
function render() {
  const checked = accounts.filter(r => r.status === 'verified' && !r.paused).length;
  const confirmed=accounts.filter(r=>r.status==='confirmed' && !r.paused).length;
  const profiles=new Set(accounts.map(r=>r.profileId).filter(Boolean)).size;
  $('#stats').textContent = '共 ' + accounts.length + ' 个账号，' + profiles + ' 个 Profile，' + checked + ' 个自动核对通过' +
    (confirmed ? '，' + confirmed + ' 个人工确认' : '');
  const list = $('#rows'); list.replaceChildren();
  filterOptions('#platformFilter','全部平台',accounts.map(r=>[r.siteName ? 'custom:'+r.siteName : r.platform,siteName(r)]));
  filterOptions('#groupFilter','全部分组',accounts.map(r=>['group:'+r.group,r.group || '未分组']));
  filterOptions('#profileFilter','全部 Profile',accounts.map(r=>[r.profileId,r.profileName+' ('+r.profileId+')']));
  const q = $('#query').value.toLowerCase().trim();
  const platform=$('#platformFilter').value,group=$('#groupFilter').value,profile=$('#profileFilter').value;
  const visible = accounts.filter(r => (!platform || platform===(r.siteName?'custom:'+r.siteName:r.platform)) &&
    (!group || group==='group:'+r.group) && (!profile || profile===r.profileId) &&
    [r.name,siteName(r),r.group,r.profileName,r.profileId,r.id,r.siteUrl,accountTypes[r.accountType]]
      .some(s => String(s||'').toLowerCase().includes(q)));
  if (!visible.length) list.append(el('div','empty',accounts.length ? '没有匹配的账号' : '还没有账号。在 Ego Lite 创建一个非默认 Profile，然后点击「添加账号」。不同平台可以共用同一个 Profile。'));
  for (const row of visible) {
    const item = el('div','row');
    const name = el('div','identity');
    const avatar = el('span','avatar',Array.from(siteName(row))[0]);
    avatar.dataset.platform = row.platform;
    name.append(avatar,stack(row.name, [siteName(row),accountTypes[row.accountType],row.group].filter(Boolean).join(' · ')));
    name.title = [row.id,row.siteUrl].filter(Boolean).join(' · ');
    const work = pending.has(row.id);
    const status = !row.managed ? '待绑定' : row.paused ? '已暂停' : row.manual && row.status!=='confirmed' ? '需人工核对' : labels[row.status] || '待核对';
    const good = status === '已核对' || status==='人工确认';
    const environment = row.changes.length ? '环境有变化' : row.ipPending ? 'IP 待复核' : row.baseline ? '已设基准' : '未设基准';
    const ops = el('div','ops');
    const blocked = !!row.busy || work;
    if (row.managed && !row.paused) {
      if (!row.manual) ops.append(button('核对','check',row));
      else if (row.confirmable) ops.append(button('确认','confirm',row));
      ops.append(button('打开','open',row,'open','open'));
    }
    ops.append(button(row.managed ? '管理' : '绑定','edit',row,'outline'));
    for (const b of ops.children) b.disabled = blocked;
    item.append(name,stack(row.profileName || '未指定',(row.profileId || '请选择配置')+(row.shared ? ' · '+(row.shared+1)+' 个账号共用' : '')),
      stack(status,time(row.checkedAt),'badge' + (good ? ' good' : row.paused ? '' : ' warn')),
      stack(work ? '处理中…' : row.busy ? row.busy.purpose : environment,
        row.busy ? (row.busy.expires ? time(row.busy.expires)+' 到期' : '占用中') :
        row.interval && !row.paused ? '每 '+row.interval+' 分钟巡检' : row.manual ? '人工核对' : '按需核对',
        row.changes.length ? 'alert' : ''),ops);
    list.append(item);
  }
}
const browserStates = {
  missing:['未找到浏览器','请确认已安装 Ego Lite，或手动选择它的安装位置。'],
  invalid:['设置异常','无法读取保存的路径，请重新选择主程序或恢复自动识别。'],
  incomplete:['缺少命令行','未找到配套的 ego-browser，请选择完整的 Ego Lite 安装目录。'],
  different:['运行版本不符','另一处安装的 Ego Lite 正在运行。请启动所选版本，或恢复自动识别。'],
  unavailable:['无法检查进程','暂时无法读取浏览器进程。可手动指定安装位置，启动 Ego Lite 后测试连接。'],
  stopped:['尚未启动','已找到安装位置。请先启动 Ego Lite，再测试连接。'],
  detected:['已识别','已找到正在运行的浏览器和配套命令行，可以测试连接。'],
  connected:['连接正常','浏览器已响应，可以绑定账号和核对账号。'],
  failed:['连接失败','请确认 Ego Lite 已启动并允许命令行访问，然后重新测试。'],
  service:['服务不可用','请退出旧版本的本地服务，再重新打开桌面版。']
};
const browserSources = {process:'运行中的进程',registry:'Windows 注册表',configured:'已有配置',spotlight:'系统搜索',standard:'常用安装位置'};
let browserBusy = false, browserInfo;
function showBrowser(info) {
  const {source,state,system,manual,checkedAt} = info;
  const [title,hint] = browserStates[state];
  const usable = ['connected','detected'].includes(state);
  $('#browser').dataset.state = state;
  $('#browserStatus').textContent = title;
  $('#browserStatus').className = 'badge ' + (usable ? 'good' : 'warn');
  $('#browserVersion').textContent = info.version || '';
  $('#browserHint').textContent = hint;
  $('#browserSource').textContent = manual ? '手动指定' : '自动识别' + (browserSources[source] ? ' · ' + browserSources[source] : '');
  $('#browserRoot').textContent = info.root || '—';
  $('#browserApp').textContent = info.app || '—';
  $('#browserCli').textContent = info.cli || '—';
  $('#browserTime').textContent = checkedAt ? '最近连接检查 ' + time(checkedAt) : '';
  $('#browserAlert').hidden = usable;
  $('#browserAlert span').textContent = 'Ego Lite · ' + title + '　' + hint;
  $('#browserDesktop').hidden = !desktop;
  $('[data-action=browser-auto]').hidden = !manual;
  $('[data-action=browser-pick-folder]').hidden = system === 'darwin';
  $('#browserHelp').textContent = !desktop ? '如需更改路径，请在 ShelfHub Accounts 桌面版的「浏览器设置」中操作。'
    : (system === 'darwin' ? '请选择 Ego Lite 的 .app 应用。' : '请选择 ego.exe 或它所在的安装目录。') +
      '手动选择仅在本机生效，浏览器升级后会重新查找配套命令行。';
}
async function syncBrowser(action='browser-status') {
  if (browserBusy) return;
  browserBusy = true;
  const buttons = document.querySelectorAll('#browser button');
  for (const b of buttons) b.disabled = true;
  $('#browserStatus').textContent = action === 'browser-test' ? '连接中…' : action.startsWith('browser-pick') ? '选择中…' : '识别中…';
  try {
    const result = await api(action);
    if (result.error) note(result.error,true);
    else if (!result.canceled) {
      browserInfo = result;
      if (action.startsWith('browser-pick')) note('已保存 Ego Lite 安装位置');
      if (action === 'browser-auto') note('已恢复自动识别');
    }
  } catch {
    browserInfo = {state:'service'};
  } finally {
    browserBusy = false;
    browserInfo ||= {state:'service'};
    showBrowser(browserInfo);
    for (const b of buttons) b.disabled = false;
    $('[data-action=browser-test]').disabled = !['detected','connected','failed','stopped','different','unavailable'].includes(browserInfo.state);
  }
}
async function refresh() {
  ({accounts, platforms} = await api('list'));
  if (view === 'history') {
    const log = await api('history');
    const list = $('#events'); list.replaceChildren();
    for (const entry of log) {
      const line = el('div','event');
      for (const text of [time(entry.at),accounts.find(r => r.id === entry.account)?.name || '本机',
        entry.action === 'login' ? '手动登录' : labels[entry.action] || entry.action, labels[entry.result] || entry.result])
        line.append(el('span','',text));
      list.append(line);
    }
    if (!log.length) list.append(el('div','empty','暂无操作记录'));
  } else if (view === 'accounts') render();
  $('#stamp').textContent = '刷新于 ' + time(Date.now());
  connection(true);
  if (view !== 'history') void syncBrowser();
}
$('#query').oninput = render;
$('#filters').onchange = render;

function field(title,control) {
  const label = el('label','',title);
  label.append(control); return label;
}
function options(control,items,value) {
  control.replaceChildren();
  for (const [id,title,disabled] of items) {
    const opt = new Option(title,id);
    opt.disabled = !!disabled; control.append(opt);
  }
  if (value != null) control.value = value;
}
function customScope(value) {
  try {
    const host=new URL(value).hostname;
    const preset=platforms.find(p=>p.domains?.some(d=>host===d || host.endsWith('.'+d)));
    if (preset) return preset.scope;
    return 'web:'+host.split('.').slice(/\.(?:com|net|org|gov|co|edu|ac)\.[a-z]{2}$/.test(host) ? -3:-2).join('.');
  } catch { return ''; }
}
async function edit(row) {
  const form = el('form','editor');
  const platform=el('select'),type=el('select'),name=el('input'),profile=el('select'),interval=el('input');
  const group=el('input'),groups=el('datalist'),website=el('input'),url=el('input');
  const platformRow=el('div','duo'),nameRow=el('div','duo'),custom=el('div','custom');
  const help=el('small'), profileHint=el('small'),intervalHelp=el('small','','0 为关闭。启用后每隔 15 至 1440 分钟打开页面核对一次。');
  const intervalField=field('巡检间隔（分钟）',interval);
  const submit=el('button','primary', row?.managed ? '保存变更' : '确认绑定');
  const catalog = new Map();
  for (const p of platforms) {
    const key=p.category || '电商与采购';
    if (!catalog.has(key)) {
      const block=el('optgroup'); block.label=key; platform.append(block);catalog.set(key,block);
    }
    catalog.get(key).append(new Option(p.label,p.id));
  }
  if (row) platform.value=row.platform;
  if (!platform.value) throw Error('暂不支持该平台，请检查账号资料');
  platform.disabled=type.disabled=!!row;
  platformRow.append(field('平台',platform),field('账号类型',type));
  name.value=row?.name || ''; name.required=true; name.maxLength=80;
  group.value=row?.group || ''; group.placeholder='例如 运营一组';group.maxLength=32;
  groups.id='accountGroups'; group.setAttribute('list',groups.id);
  for (const g of new Set(accounts.map(a=>a.group).filter(Boolean))) groups.append(new Option(g,g));
  nameRow.append(field('账号名称',name),field('分组（可选）',group));
  website.value=row?.siteName || ''; website.maxLength=40;
  url.type='url';url.placeholder='https://example.com/';url.value=row?.siteUrl || '';url.maxLength=500;
  custom.append(field('网站名称',website),field('网站入口',url),el('small','','仅填写可信的 HTTPS 网页地址，不含参数、密码或临时登录链接。'));
  profile.required=true;
  interval.type='number';interval.min=0;interval.max=1440;interval.value=row?.interval || 0;
  form.append(platformRow,custom,nameRow,groups,help,field('Ego Lite 用户配置（Profile）',profile),profileHint,
    intervalField,intervalHelp,submit);
  let profiles;
  const entry=()=>platforms.find(p=>p.id===platform.value);
  function updateProfiles() {
    if (!profiles) return;
    const chosen=profile.value || row?.profileId || '';
    const scope=platform.value==='custom' ? customScope(url.value) : entry().scope;
    const items=profiles.map(p=>{
      const related=accounts.filter(a=>a.id!==row?.id && a.profileId===p.id);
      const conflict=related.find(a=>!a.scope || a.scope===scope);
      const busy=related.some(a=>a.busy);
      const isDefault=p.isDefault || p.id==='Default';
      const suffix=isDefault ? '默认配置' : conflict ? '与 '+siteName(conflict)+' 账号冲突' : busy ? '使用中'
        : related.length ? '可共用 · '+related.map(siteName).join('、') : '空闲';
      return [p.id,p.name+' ('+p.id+') · '+suffix,!!(isDefault || conflict || busy)];
    });
    options(profile,[['','选择非默认 Profile',true],...items],items.some(([id,,off])=>id===chosen && !off)?chosen:'');
    submit.disabled=!items.some(([, ,off])=>!off);
    profileHint.textContent=submit.disabled ? '没有可用的配置，请在 Ego Lite 新建 Profile 后重新打开此窗口。'
      : '不同平台可以共用 Profile。同一平台或共用登录体系的账号请分开绑定。';
  }
  function updateRole() {
    const auto=(entry().automatic || entry().types).includes(type.value);
    intervalField.hidden=intervalHelp.hidden=!auto;
    interval.disabled=!auto;
    name.placeholder=auto ? '与页面显示名称一致' : '便于区分的名称';
    help.textContent=auto?'请逐字填写平台显示的全名，用于自动核对身份。':'此账号由你在浏览器中登录并人工核对。';
    updateProfiles();
  }
  function choosePlatform() {
    const p=entry();
    options(type,p.types.map(t=>[t,accountTypes[t] || t]),row?.accountType);
    custom.hidden=p.id!=='custom';
    website.required=url.required=!custom.hidden;
    website.disabled=url.disabled=custom.hidden;
    updateRole();
  }
  platform.onchange=choosePlatform;type.onchange=updateRole;url.oninput=updateProfiles;
  choosePlatform();
  if (row && !row.managed) form.insertBefore(el('small','','接入后改用手动登录，由本地服务负责巡检。不会复制密码或登录状态。'),submit);
  if (row?.managed) {
    const tools = el('div','tools');
    if (!row.paused) tools.append(button('手动登录','login',row),button('检测环境','environment',row));
    tools.append(button(row.paused?'启用账号':'暂停账号',row.paused?'resume':'pause',row));
    form.append(tools);
  }
  form.onsubmit = async event => {
    event.preventDefault();
    submit.disabled = true;
    try {
      if (!profile.selectedOptions.length || profile.selectedOptions[0].disabled) throw Error('请先选择可用的浏览器配置');
      await api(row ? 'update' : 'add',{id:row?.id,version:row?.version,platform:platform.value,
        name:name.value,accountType:type.value,profileId:profile.value,interval:interval.disabled?0:Number(interval.value),
        group:group.value,...(!custom.hidden?{siteName:website.value,siteUrl:url.value}:{})});
      $('#panel').close();
      for(const select of document.querySelectorAll('#filters select')) select.value='';
      $('#query').value=''; await refresh(); note('绑定已保存');
    } catch (e) { note(e.message,true); } finally {submit.disabled = false;}
  };
  submit.disabled=profile.disabled=true;
  profileHint.textContent='正在读取 Ego Lite 配置…';
  showModal(row ? '管理账号' : '添加账号',form);
  try {
    profiles=await api('profiles');
    profile.disabled=false;
    updateProfiles();
  } catch {
    profileHint.textContent='未能读取 Ego Lite 配置。请在「浏览器设置」检查路径，并启动浏览器。';
    const settings=button('前往浏览器设置','settings',null,'outline');
    settings.onclick=()=>{$('#panel').close();$('nav [data-view=browser]').click();};
    submit.replaceWith(settings);
  }
}
function environment(row) {
  const ip = el('input'); ip.type = 'checkbox'; ip.id = 'ip';
  const opt = el('label','opt'); opt.append(ip,'同时查询公网 IP（访问 api.ipify.org）');
  showModal('检测环境',el('p','',row.name + ' · ' + row.profileName),
    el('p','','仅检查当前配置的实际环境。检测不会修改浏览器设置。'),opt,button('开始检测','inspect',row,'primary','monitor'));
}
function compare(row) {
  const box = el('div','samples');
  const keys = new Set([...Object.keys(row.environment || {}),...Object.keys(row.previous || {})]);
  for (const key of keys) {
    const changed = row.changes.includes(key);
    const line = el('div',changed ? 'changed' : '');
    const val = el('div','',String(row.environment[key] ?? '未检测'));
    if (changed) val.append(el('small','','原值 ' + row.previous[key]));
    line.append(el('span','',envLabels[key] || key),val); box.append(line);
  }
  const status = row.previous?.ip && !row.environment.ip ? '未查询公网 IP，保存将移除原 IP 基准' : !row.baseline ? '请核对后保存为基准' :
    row.changes.length ? row.changes.length + ' 项与基准不同，请确认原因' : '与已保存基准一致';
  showModal('环境核对',el('p','',row.name + ' · ' + status),box,
    button(row.baseline ? '用本次结果更新基准' : '设为基准','baseline',row,'primary'));
  $('#content button').dataset.version = row.version;
}
document.addEventListener('click', async e => {
  const b = e.target.closest('button');
  if (!b || b.disabled || b.type === 'submit' && !b.dataset.action && !b.dataset.view && b.id !== 'connection') return;
  const {action,id} = b.dataset;
  if (action?.startsWith('browser-')) return syncBrowser(action);
  if (action === 'close') return $('#panel').close();
  if (b.id === 'connection' && desktop) {
    try {
      const info = await api('desktop-info');
      const extra = el('div','tools');
      extra.append(button('打开扩展目录','extension-folder'),button('生成配对码','pair-code'));
      const help = el('p','','桌面版可直接管理账号。如需浏览器入口，可在 Ego Lite 的扩展管理页加载此目录，再输入一次性配对码。');
      const block = el('div','pair-result'); block.id = 'pair-result';
      showModal('ShelfHub Accounts ' + info.version,
        el('p','',info.local ? '关闭窗口后服务仍在运行，可从系统托盘退出。' : '正在连接已启动的命令行服务，请保留其终端。'),
        help,extra,block,button('撤销所有扩展连接','revoke',null,'outline'));
    } catch (e) { note(e.message,true); }
    return;
  }
  if (b.id === 'connection') return showModal('本机连接',el('p','','本地端口 ' + session.port + '。断开仅清除此配置的连接，不会删除账号或退出账号。'),button('断开连接','disconnect',null,'outline'));
  if (action === 'disconnect') {
    await chrome.storage.local.remove('session'); session = null;
    $('#panel').close(); connection(false); return;
  }
  const row = accounts.find(a => a.id === id);
  if (action === 'environment') return environment(row);
  if (action==='confirm' && !window.confirm('你已亲自核对 '+row.profileName+' 中的 '+siteName(row)+' 账号「'+row.name+'」吗？此操作仅记录人工确认时间。')) return;
  const ip = !!$('#ip')?.checked;
  b.disabled = true;
  try {
    if (desktop && action === 'extension-folder') {
      const {folder} = await api('extension-folder');
      $('#pair-result').replaceChildren(el('code','',folder)); return;
    }
    if (desktop && action === 'pair-code') {
      const {code} = await api('pair');
      $('#pair-result').replaceChildren(el('code','',code),el('small','','点击上方配对码即可选中，复制后 5 分钟内使用。')); return;
    }
    if (desktop && action === 'revoke') {
      if (window.confirm('所有浏览器扩展都将断开，之后需重新配对。确定撤销吗？')) {
        await api('revoke'); $('#panel').close(); note('已撤销扩展连接');
      }
      return;
    }
    if (b.dataset.view) {view = b.dataset.view; return await refresh();}
    if (action === 'refresh') return await refresh();
    if (action === 'add' || action === 'edit') return await edit(row);
    if (!row || pending.has(id)) return;
    pending.add(id); render();
    const result = await api(action,{id,version:b.dataset.version || row.version,ip:action === 'inspect' && ip});
    if (action === 'inspect') compare(result);
    else {
      $('#panel').close();
      const status = action === 'check' ? labels[result.status] : action === 'login' || action === 'open'
        ? (row.manual?'已打开，核对身份后可在 10 分钟内点击「确认」':'已在 Ego Lite 打开，请在浏览器内操作') : '设置已保存';
      note(row.name + ' · ' + status);
    }
    await refresh();
  } catch (err) { note(err.message,true); }
  finally { b.disabled = false; if (id) { pending.delete(id); render(); } }
});
async function start() {
  if (desktop) {
    session = {local:true};
    try { await refresh(); desktop.ready(); }
    catch(e) { note(e.message,true); }
    return;
  }
  ({session} = await chrome.storage.local.get('session'));
  if (!session) return connection(false);
  try { await refresh(); } catch (e) {connection(false); note(e.message,true);}
}
start();
setInterval(() => {
  if (session && !document.hidden && !$('#panel').open && $('#pair').hidden && !pending.size)
    refresh().catch(e => {if (!desktop) connection(false);note(e.message,true);});
},30000);
