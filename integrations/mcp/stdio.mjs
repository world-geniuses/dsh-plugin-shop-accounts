import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {StdioServerTransport} from '@modelcontextprotocol/sdk/server/stdio.js';
import {z} from 'zod';
import {request} from '../../lib/standalone/client.mjs';

const server = new McpServer({name:'shelfhub-accounts', version:'1.0.0'});
const id = z.string().regex(/^acc_[a-z0-9]{1,16}_[a-z0-9]{1,20}$/i);
const token = z.string().uuid();
const minutes = z.number().int().min(1).max(60).optional();
const ip = z.boolean().optional().describe('仅在用户明确允许查询公网 IP 后启用');
const tools = [
  ['list','列出店铺与占用状态。只使用用户明确选择的 ID。',{}],
  ['check','使用已绑定的专用配置复核后台可见名称。只有 verified 为核对成功。',{id}],
  ['inspect','读取当前环境和与基准的差异。',{id,ip}],
  ['open','打开指定账号后台交给用户操作，不获取任务占用。',{id}],
  ['login','打开平台登录入口交给用户操作。不要索取密码或验证码。',{id}],
  ['acquire','复核身份并独占店铺。使用返回的 profileId，在执行操作前再次核对店名，不得使用默认配置。',{id,minutes,ip}],
  ['renew','续期当前任务。到期后应停止操作。',{id,token,minutes}],
  ['release','任务结束时释放占用，凭证仅限本次任务使用。',{id,token}]
];
for (const [action, description, inputSchema] of tools) {
  server.registerTool('shop_' + action, {description, inputSchema}, async args => {
    try {
      const data = await request(action,args);
      return {content:[{type:'text',text:JSON.stringify(data)}]};
    } catch (e) {
      return {isError:true,content:[{type:'text',text:JSON.stringify({code:e.code || 'LOCAL',message:e.message})}]};
    }
  });
}
await server.connect(new StdioServerTransport());
