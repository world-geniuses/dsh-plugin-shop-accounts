#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {request} from '../lib/standalone/client.mjs';

const usage = [
  'ShelfHub Accounts · Ego Lite 账号管理',
  '  serve [--port 17831]   启动本机服务，Ctrl+C 停止',
  '  pair / revoke          生成一次性配对码 / 解除所有扩展配对',
  '  list / profiles / history / browser-status / browser-test',
  '  add --platform pdd --name 账号全名 --profile-id "Profile 2" [--type seller] [--group 分组] [--interval 0]',
  '  add --platform custom --site-name 网站名称 --site-url https://example.com/ --name 账号名称 --profile-id "Profile 2"',
  '  update ID --version 版本号 [--name 账号全名] [--group 分组] [--profile-id ID] [--interval 分钟]',
  '  open ID / login ID / check ID / inspect ID [--ip]',
  '  baseline ID / pause ID / resume ID   须带 --version 版本号',
  '  acquire ID [--minutes 15] [--ip]',
  '  renew ID [--minutes 15] / release ID   通过标准输入传占用凭证',
  '  mcp                    启动 stdio MCP，需先安装 integrations/mcp 依赖'
].join('\n');
async function main() {
  const {values,positionals:[action,id,...rest]} = parseArgs({allowPositionals:true,options:{
    port:{type:'string'},platform:{type:'string'},name:{type:'string'},type:{type:'string'},
    group:{type:'string'},'site-name':{type:'string'},'site-url':{type:'string'},
    'profile-id':{type:'string'},interval:{type:'string'},version:{type:'string'},minutes:{type:'string'},
    ip:{type:'boolean'},help:{type:'boolean',short:'h'}
  }});
  if (!action || action === 'help' || values.help) return console.log(usage);
  if (rest.length) throw Error('参数过多，请查看 --help');
  if (action === 'mcp') return import('../integrations/mcp/stdio.mjs');
  if (action === 'serve') {
    const {startService} = await import('../lib/standalone/service.mjs');
    const server = await startService({port: Number(values.port ?? 17831)});
    console.log('ShelfHub Accounts 已启动，监听 127.0.0.1:' + server.port);
    if (process.stdout.isTTY) console.log('扩展配对码（5 分钟有效）  ' + server.code().code);
    console.log('输入 pair 命令可获取新配对码。按 Ctrl+C 停止。');
    for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => server.close().catch(() => {process.exitCode=1;}));
    return;
  }
  const args = {id, profileId: values['profile-id'], accountType:values.type, platform:values.platform,
    name:values.name, ip:values.ip, version:values.version,
    group:values.group, siteName:values['site-name'], siteUrl:values['site-url']};
  for (const field of ['interval','minutes']) {
    if (values[field] != null) {
      if (!/^\d+$/.test(values[field])) throw Error('请输入整数');
      args[field] = Number(values[field]);
    }
  }
  if (['release','renew'].includes(action)) {
    if (process.stdin.isTTY) throw Error('请通过管道传入占用凭证或 acquire 输出');
    let input = '';
    for await (const chunk of process.stdin) { input += chunk; if (input.length > 4096) throw Error('凭证过长'); }
    args.token = input.trim().startsWith('{') ? JSON.parse(input).token : input.trim();
  }
  const result = await request(action,args);
  console.log(action === 'pair' ? result.code : JSON.stringify(result,null,2));
}
main().catch(e => {
  console.error(e.code === 'ERR_MODULE_NOT_FOUND' ? '缺少依赖，请执行 npm ci --prefix integrations/mcp' : e.message);
  process.exitCode = 1;
});
