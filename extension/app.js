'use strict';
const desktop = window.shelfhubDesktop;
const $ = s => document.querySelector(s);
const icons = {
  plus:'M12 5v14M5 12h14',close:'m6 6 12 12M6 18 18 6',
  refresh:'M20 10a8 8 0 1 0-2 8M20 4v6h-6', search:'M20 20l-4.7-4.7M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0',
  edit:'M4 20l5-1L20 8l-4-4L5 15zM13 7l4 4', open:'M14 4h6v6M20 4 10 14M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-6',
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
  inspect:'环境检测',check:'核对身份',add:'绑定店铺',update:'编辑绑定',baseline:'确认基准',open:'打开后台',
  acquire:'占用账号',renew:'续期',release:'释放账号',pause:'暂停',resume:'启用',ok:'完成',handed:'已交接',
  IDENTITY:'身份未确认',DRIFT:'环境变化',BUSY:'已占用',PROFILE:'配置异常',CONFLICT:'版本冲突',OPERATION:'操作失败'};
const envLabels = {browser:'浏览器',platform:'系统',zone:'时区',language:'语言',screen:'屏幕',scale:'缩放倍数',ip:'公网 IP'};
let session, accounts = [], platforms = [], view = 'accounts', filter = 'all', toastTimer;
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
  for (const item of ['dashboard','history']) $('#' + item).hidden = !connected || (view === 'history' ? item !== 'history' : item !== 'dashboard');
  document.querySelectorAll('[data-view]').forEach(b => b.classList.toggle('selected', b.dataset.view === view));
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
function stack(title,desc,cls='') {
  const box = el('div','stack');
  box.append(el('strong',cls,title),el('small','',desc)); return box;
}
function render() {
  const checked = accounts.filter(r => r.status === 'verified' && !r.paused).length;
  const busy = accounts.filter(r => r.busy).length;
  $('#stats').textContent = '共 ' + accounts.length + ' 个账号，' + checked + ' 个已核对，' + busy + ' 个使用中';
  const list = $('#rows'); list.replaceChildren();
  const tabs = $('#filters'); tabs.replaceChildren();
  for (const [id, label] of [['all','全部'],...platforms.filter(p => accounts.some(r => r.platform === p.id)).map(p => [p.id,p.label])]) {
    const b = button(label,'filter',null,filter === id ? 'active' : '');
    b.dataset.filter = id; tabs.append(b);
  }
  const q = $('#query').value.toLowerCase().trim();
  const visible = accounts.filter(r => (filter === 'all' || r.platform === filter) &&
    [r.name, r.profileName, r.profileId, r.id].join(' ').toLowerCase().includes(q));
  if (!visible.length) list.append(el('div','empty',accounts.length ? '没有匹配的店铺' : '还没有店铺。请先在 Ego Lite 创建专用配置，再点右上角「绑定店铺」。'));
  for (const row of visible) {
    const item = el('div','row');
    const name = el('div','identity');
    const avatar = el('span','avatar',platformName(row.platform).slice(0,1));
    avatar.dataset.platform = row.platform;
    name.append(avatar,stack(row.name, platformName(row.platform) + ' · ' + (row.accountType === 'buyer'?'买家':'商家')));
    name.title = row.id;
    const work = pending.has(row.id);
    const status = !row.managed ? '待绑定' : row.paused ? '已暂停' : labels[row.status] || '待核对';
    const good = status === '已核对';
    const environment = row.changes.length ? '环境有变化' : row.ipPending ? 'IP 待复核' : row.baseline ? '已设基准' : '未设基准';
    const ops = el('div','ops');
    const blocked = !!row.busy || work;
    if (row.managed && !row.paused) {
      ops.append(button('核对','check',row),button('打开','open',row,'open','open'));
    }
    ops.append(button(row.managed ? '管理' : '绑定','edit',row,'outline'));
    for (const b of ops.children) b.disabled = blocked;
    item.append(name,stack(row.profileName || '未指定',row.profileId || '请选择配置'),
      stack(status,time(row.checkedAt),'badge' + (good ? ' good' : row.paused ? '' : ' warn')),
      stack(work ? '处理中…' : row.busy ? row.busy.purpose : environment,
        row.busy ? (row.busy.expires ? time(row.busy.expires)+' 到期' : '占用中') :
        row.interval && !row.paused ? '每 '+row.interval+' 分钟巡检' : '手动核对',
        row.changes.length ? 'alert' : ''),ops);
    list.append(item);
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
  } else render();
  $('#stamp').textContent = '刷新于 ' + time(Date.now());
  connection(true);
}
$('#query').oninput = render;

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
async function edit(row) {
  const profiles = await api('profiles');
  const form = el('form','editor');
  const platform = el('select'), type = el('select'), name = el('input'), profile = el('select'), interval = el('input');
  options(platform,platforms.map(p => [p.id,p.label]),row?.platform);
  const setTypes = () => options(type,platforms.find(p => p.id === platform.value).types.map(t =>
    [t,t === 'seller'?'商家':'买家']),row?.accountType);
  platform.onchange = setTypes; setTypes();
  platform.disabled = type.disabled = !!row;
  name.value = row?.name || ''; name.required = true; name.maxLength = 80; name.placeholder = '与后台显示的名称完全一致';
  profile.required = true;
  options(profile,[['', '选择专用配置',true],...profiles.map(p => {
    const suffix = p.isDefault || p.id === 'Default' ? ' · 默认配置' : p.usedBy.some(id => id !== row?.id) ? ' · 已分配' : '';
    return [p.id,p.name + ' (' + p.id + ')' + suffix,!!suffix];
  })],row?.profileId || '');
  interval.type = 'number'; interval.min = 0; interval.max = 1440; interval.value = row?.interval || 0;
  const duo = el('div','duo');
  duo.append(field('平台',platform),field('账号类型',type));
  const submit = el('button','primary', row?.managed ? '保存变更' : '确认绑定');
  form.append(duo,field('账号全名',name),field('Ego Lite 用户配置',profile),
    el('small','','每个账号独占一份配置。如无可选配置，请在 Ego Lite 中新建后重新打开此窗口。'),
    field('巡检间隔（分钟）',interval),el('small','','0 为关闭。启用后每隔 15 至 1440 分钟打开后台核对一次。'),submit);
  if (row && !row.managed) form.insertBefore(el('small','','接入后改用手动登录，并由本地服务负责登录巡检。不会复制密码或登录状态。'),submit);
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
      if (!profile.selectedOptions.length || profile.selectedOptions[0].disabled) throw Error('请先选择可用的专用配置');
      await api(row ? 'update' : 'add',{id:row?.id, version:row?.version,platform:platform.value,
        name:name.value,accountType:type.value,profileId:profile.value,interval:Number(interval.value)});
      $('#panel').close(); filter = 'all'; $('#query').value=''; await refresh(); note('绑定已保存');
    } catch (e) { note(e.message,true); } finally {submit.disabled = false;}
  };
  showModal(row ? '管理账号' : '绑定店铺',form);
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
  if (action === 'close') return $('#panel').close();
  if (b.id === 'connection' && desktop) {
    try {
      const info = await api('desktop-info');
      const extra = el('div','tools');
      extra.append(button('打开扩展目录','extension-folder'),button('生成配对码','pair-code'));
      const help = el('p','','桌面版可直接管理店铺。如需浏览器入口，可在 Ego Lite 的扩展管理页加载此目录，再输入一次性配对码。');
      const block = el('div','pair-result'); block.id = 'pair-result';
      showModal('ShelfHub Accounts ' + info.version,
        el('p','',info.local ? '关闭窗口后服务仍在运行，可从系统托盘退出。' : '正在连接已启动的命令行服务，请保留其终端。'),
        help,extra,block,button('撤销所有扩展连接','revoke',null,'outline'));
    } catch (e) { note(e.message,true); }
    return;
  }
  if (b.id === 'connection') return showModal('本机连接',el('p','','本地端口 ' + session.port + '。断开仅清除此配置的连接，不会删除账号或退出店铺。'),button('断开连接','disconnect',null,'outline'));
  if (action === 'disconnect') {
    await chrome.storage.local.remove('session'); session = null;
    $('#panel').close(); connection(false); return;
  }
  if (action === 'filter') { filter = b.dataset.filter; render(); return; }
  const row = accounts.find(a => a.id === id);
  if (action === 'environment') return environment(row);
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
        ? '已在 Ego Lite 打开，请在浏览器内操作' : '设置已保存';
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
